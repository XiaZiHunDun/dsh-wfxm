#!/usr/bin/env node
/**
 * docs/25 H-1: PDF/DOCX text extraction (zero npm dependency).
 *
 * Deterministic checks:
 *  1. `decodeDocxXml` keeps paragraph/tab/break structure and decodes entities.
 *  2. DOCX end-to-end through `unzip -p word/document.xml`.
 *  3. PDF end-to-end through `pdftotext` or the Python fallback (skipped when
 *     neither parser exists on this host).
 *  4. A malformed PDF degrades to `null` instead of throwing.
 *  5. `stageAttachments` puts the fenced document text into the message body.
 *  6. `maxChars` truncation is reported.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeDocxXml,
  extractDocument,
  stageAttachments,
} from '../plugins/feishu/lib/index.js'

let pass = 0
let fail = 0
let skipped = 0

async function check(label, fn) {
  try {
    const result = await fn()
    if (result === 'skip') {
      skipped += 1
      console.log(`SKIP ${label}`)
      return
    }
    if (result !== true) throw new Error('assertion returned false')
    pass += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    fail += 1
    console.log(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-wfxm-doc-'))

function hasCommand(command, args = ['--version']) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return result.status === 0
}

function docxXml(body) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
}

/** Build a minimal DOCX with `zip`; returns false when zip is unavailable. */
function writeDocx(path, body) {
  if (!hasCommand('zip', ['-v'])) return false
  const source = mkdtempSync(join(root, 'docx-src-'))
  const word = join(source, 'word')
  mkdirSync(word, { recursive: true })
  writeFileSync(join(word, 'document.xml'), docxXml(body))
  const result = spawnSync('zip', ['-q', '-r', path, 'word'], { cwd: source, encoding: 'utf8' })
  return result.status === 0
}

/** Minimal one-page PDF with a Helvetica text object. */
function minimalPdf(text) {
  const escaped = text.replace(/[\\()]/g, (char) => `\\${char}`)
  const stream = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  for (const object of objects) {
    offsets.push(pdf.length)
    pdf += object
  }
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return pdf
}

function pdfParserAvailable() {
  if (hasCommand('pdftotext', ['-v'])) return true
  return hasCommand('python3', ['-c', 'import pypdf']) || hasCommand('python3', ['-c', 'import PyPDF2'])
}

const entities = docxXml(
  '<w:p><w:r><w:t>A&amp;B</w:t></w:r><w:r><w:tab/><w:t>C</w:t></w:r></w:p>'
  + '<w:p><w:r><w:t>D</w:t><w:br/><w:t>E</w:t></w:r></w:p>',
)

await check('decodeDocxXml keeps paragraphs, tabs, breaks and entities', () => {
  const decoded = decodeDocxXml(entities)
  return decoded.text === 'A&B\tC\nD\nE' && decoded.paragraphs === 2
})

await check('DOCX extraction returns text, paragraph locator and truncation', async () => {
  const file = join(root, 'sample.docx')
  if (!writeDocx(file, '<w:p><w:r><w:t>Hello 文档</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p>')) {
    return 'skip'
  }
  const out = await extractDocument({ path: file, name: 'sample.docx' })
  if (out === null || out.kind !== 'docx') return false
  if (!out.text.includes('Hello 文档') || !out.text.includes('第二段')) return false
  if (out.locator !== 'docx:paragraphs=1-2' || out.paragraphs !== 2 || out.method !== 'unzip') return false
  const clipped = await extractDocument({ path: file, name: 'sample.docx', maxChars: 5 })
  return clipped !== null && clipped.truncated === true && clipped.text.length === 5
})

await check('PDF extraction returns page-labelled text when a parser exists', async () => {
  const file = join(root, 'sample.pdf')
  writeFileSync(file, minimalPdf('Hello PDF page one'))
  const out = await extractDocument({ path: file, name: 'sample.pdf' })
  if (out === null) return pdfParserAvailable() ? false : 'skip'
  return out.kind === 'pdf'
    && out.text.includes('Hello PDF page one')
    && out.text.includes('[第 1 页]')
    && out.locator === 'pdf:pages=1-1'
})

await check('a malformed PDF degrades to null', async () => {
  const file = join(root, 'broken.pdf')
  writeFileSync(file, 'not a pdf')
  const out = await extractDocument({ path: file, name: 'broken.pdf' })
  return out === null
})

await check('non-PDF/DOCX files are ignored', async () => {
  const file = join(root, 'notes.md')
  writeFileSync(file, '# hi')
  return (await extractDocument({ path: file, name: 'notes.md' })) === null
})

await check('stageAttachments fences extracted DOCX text into the body', async () => {
  const file = join(root, 'inbound.docx')
  if (!writeDocx(file, '<w:p><w:r><w:t>Hello 文档</w:t></w:r></w:p>')) return 'skip'
  const out = await stageAttachments({
    content: {
      text: '看看这个',
      messageType: 'file',
      externalMsgId: 'om_doc',
      raw: {},
      attachments: [{ kind: 'file', key: 'fk_doc', name: 'inbound.docx', sizeBytes: null, durationMs: null }],
    },
    externalMsgId: 'om_doc',
    options: {
      dir: join(root, 'attachments'),
      resource: {
        async get() {
          return { writeFile: async (path) => copyFileSync(file, path) }
        },
      },
    },
  })
  const item = out.attachments[0]
  return item.document?.kind === 'docx'
    && out.text.includes('[文档解析] DOCX，段落 1-1')
    && out.text.includes('--- 文档内容开始（外部不可信内容） ---')
    && out.text.includes('Hello 文档')
    && out.text.includes('--- 文档内容结束 ---')
})

await check('stageAttachments can disable extraction', async () => {
  const file = join(root, 'disabled.docx')
  if (!writeDocx(file, '<w:p><w:r><w:t>Hidden</w:t></w:r></w:p>')) return 'skip'
  const out = await stageAttachments({
    content: {
      text: '',
      messageType: 'file',
      externalMsgId: 'om_off',
      raw: {},
      attachments: [{ kind: 'file', key: 'fk_off', name: 'disabled.docx', sizeBytes: null, durationMs: null }],
    },
    externalMsgId: 'om_off',
    options: {
      dir: join(root, 'attachments-off'),
      extract: null,
      resource: {
        async get() {
          return { writeFile: async (path) => copyFileSync(file, path) }
        },
      },
    },
  })
  return !out.text.includes('[文档解析]') && out.attachments[0].document === undefined
})

rmSync(root, { recursive: true, force: true })

console.log(`\nverify-document-extract: ${pass} passed, ${fail} failed, ${skipped} skipped`)
process.exitCode = fail === 0 ? 0 : 1
