/**
 * docs/25 H-1: zero-dependency text extraction for inbound PDF / DOCX files.
 *
 * Feishu staging already downloads every attachment and appends its local path
 * to the message body. This module turns a PDF/DOCX into bounded plain text so
 * the model can answer about the document without a separate tool call.
 *
 * No npm dependency is added (the workspace lockfile is frozen):
 * - DOCX is a zip container; `unzip -p <file> word/document.xml` + tag stripping.
 * - PDF prefers `pdftotext` and falls back to Python (`pypdf` / `PyPDF2` /
 *   `pdfminer`), keeping the page break (`\f`) as a page locator.
 *
 * Extraction is best-effort: unsupported types and parser failures return
 * `null`; the caller keeps the attachment path and shows a degrade note.
 */

import { execFile } from 'node:child_process'
import { extname } from 'node:path'

/** Cap injected text so one document cannot bloat the inbound message. */
export const MAX_DOCUMENT_CHARS = 8_000
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_XML_BYTES = 16 * 1024 * 1024
const MAX_TEXT_BYTES = 8 * 1024 * 1024

export interface DocumentExtraction {
  kind: 'pdf' | 'docx'
  text: string
  /** `pdf:pages=1-N` or `docx:paragraphs=1-N`. */
  locator: string
  truncated: boolean
  method: 'pdftotext' | 'python' | 'unzip'
  pages?: number
  paragraphs?: number
}

export interface DocumentExtractInput {
  readonly path: string
  readonly name: string
  readonly maxChars?: number
  readonly timeoutMs?: number
}

export type DocumentExtractor = (input: DocumentExtractInput) => Promise<DocumentExtraction | null>

interface RunResult {
  stdout: string
  stderr: string
}

function run(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  maxBuffer: number,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, maxBuffer, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

/**
 * Turn `word/document.xml` into paragraphs. Only paragraph breaks, tabs and
 * line breaks are structural; every other tag is presentation and is dropped.
 * Exported for deterministic tests.
 */
export function decodeDocxXml(xml: string): { text: string; paragraphs: number } {
  const plainOf = (chunk: string): string => decodeEntities(
    chunk
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\r\n?/g, '\n')
  const decoded = plainOf(xml.replace(/<\/w:p>/g, '\n'))
  const lines = decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  const collapsed: string[] = []
  for (const line of lines) {
    if (line.trim() === '' && (collapsed.length === 0 || collapsed[collapsed.length - 1] === '')) continue
    collapsed.push(line)
  }
  const text = collapsed.join('\n')
  // A `w:br` is a line break inside one paragraph, so count `w:p` elements
  // with any text rather than counting output lines.
  const paragraphs = xml
    .split(/<\/w:p>/)
    .filter((chunk) => plainOf(chunk).trim() !== '')
    .length
  return { text, paragraphs }
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = Math.max(0, maxChars)
  // Do not split a surrogate pair at the boundary.
  const code = text.charCodeAt(end - 1)
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1
  return { text: text.slice(0, end), truncated: true }
}

function extensionOf(input: DocumentExtractInput): string {
  const fromName = extname(input.name).toLowerCase()
  return fromName !== '' ? fromName : extname(input.path).toLowerCase()
}

async function extractDocx(input: DocumentExtractInput, timeoutMs: number): Promise<DocumentExtraction | null> {
  let xml: string
  try {
    xml = (await run('unzip', ['-p', input.path, 'word/document.xml'], timeoutMs, MAX_XML_BYTES)).stdout
  } catch {
    return null
  }
  const decoded = decodeDocxXml(xml)
  if (decoded.text.trim() === '') return null
  const limited = truncate(decoded.text, input.maxChars ?? MAX_DOCUMENT_CHARS)
  return {
    kind: 'docx',
    text: limited.text,
    locator: `docx:paragraphs=1-${decoded.paragraphs}`,
    truncated: limited.truncated,
    method: 'unzip',
    paragraphs: decoded.paragraphs,
  }
}

const PDF_PYTHON = [
  'import sys',
  'path = sys.argv[1]',
  'text = None',
  'try:',
  '    from pypdf import PdfReader',
  '    reader = PdfReader(path)',
  '    text = "\\f".join((page.extract_text() or "") for page in reader.pages)',
  'except Exception:',
  '    try:',
  '        import PyPDF2',
  '        reader = PyPDF2.PdfReader(path)',
  '        text = "\\f".join((page.extract_text() or "") for page in reader.pages)',
  '    except Exception:',
  '        try:',
  '            from pdfminer.high_level import extract_text',
  '            text = extract_text(path)',
  '        except Exception:',
  '            sys.exit(2)',
  'sys.stdout.write(text or "")',
].join('\n')

function renderPdfPages(raw: string): { text: string; pages: number } {
  const parts = raw.replace(/\r\n?/g, '\n').split('\f')
  while (parts.length > 1 && parts[parts.length - 1]!.trim() === '') parts.pop()
  const pages = parts.length
  const text = parts
    .map((page, index) => {
      const body = page.trim()
      return body === '' ? '' : `[第 ${index + 1} 页]\n${body}`
    })
    .filter((page) => page !== '')
    .join('\n\n')
  return { text, pages }
}

async function extractPdf(input: DocumentExtractInput, timeoutMs: number): Promise<DocumentExtraction | null> {
  let raw: string | null = null
  let method: 'pdftotext' | 'python' = 'pdftotext'
  try {
    raw = (await run('pdftotext', ['-layout', input.path, '-'], timeoutMs, MAX_TEXT_BYTES)).stdout
  } catch {
    method = 'python'
    try {
      raw = (await run('python3', ['-c', PDF_PYTHON, input.path], timeoutMs, MAX_TEXT_BYTES)).stdout
    } catch {
      return null
    }
  }
  if (raw === null) return null
  const rendered = renderPdfPages(raw)
  if (rendered.text.trim() === '') return null
  const limited = truncate(rendered.text, input.maxChars ?? MAX_DOCUMENT_CHARS)
  return {
    kind: 'pdf',
    text: limited.text,
    locator: `pdf:pages=1-${rendered.pages}`,
    truncated: limited.truncated,
    method,
    pages: rendered.pages,
  }
}

/**
 * Extract bounded text from a PDF/DOCX. Returns null for other extensions,
 * empty documents, or when no parser is available. Never throws.
 */
export async function extractDocument(input: DocumentExtractInput): Promise<DocumentExtraction | null> {
  const ext = extensionOf(input)
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  try {
    if (ext === '.docx') return await extractDocx(input, timeoutMs)
    if (ext === '.pdf') return await extractPdf(input, timeoutMs)
    return null
  } catch {
    return null
  }
}
