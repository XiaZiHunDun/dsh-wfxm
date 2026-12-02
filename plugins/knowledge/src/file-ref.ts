/**
 * docs/25 D-2: file references with stable `path:line` locators.
 *
 * A snippet is always bounded (docs/25 §7.1: ≤ 3 segments / 80 lines each), so
 * a model can ask for more instead of pulling a whole file into context. The
 * locator is what the model quotes back, and what de-duplication keys on.
 */

import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_CONTEXT_BUDGET, type ContextBudget } from './budget.js'

export interface FileSnippetInput {
  path: string
  /** 1-based first line; defaults to 1. */
  startLine?: number
  /** Requested line count; capped by the budget. */
  lines?: number
  budget?: ContextBudget
}

export interface FileSnippet {
  /** The path as the caller wrote it (used in the locator). */
  path: string
  /** Absolute path used for reading and de-duplication. */
  absolutePath: string
  startLine: number
  endLine: number
  totalLines: number
  text: string
  /** `path:startLine-endLine`, stable and clickable. */
  locator: string
  /** True when the snippet stops before the file's last line. */
  truncated: boolean
}

export const MAX_SNIPPET_FILE_BYTES = 5_000_000

export class FileRefError extends Error {
  constructor(readonly code: 'not-found' | 'not-a-file' | 'too-large' | 'binary' | 'invalid-range', message: string) {
    super(message)
    this.name = 'FileRefError'
  }
}

/** Binary heuristic: a NUL byte in the first 8 KiB. */
function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8_192)
  return sample.includes(0)
}

export function readFileSnippet(input: FileSnippetInput): FileSnippet {
  const budget = input.budget ?? DEFAULT_CONTEXT_BUDGET
  const absolutePath = resolve(input.path)
  let stat
  try {
    stat = statSync(absolutePath)
  } catch {
    throw new FileRefError('not-found', `file does not exist: ${input.path}`)
  }
  if (!stat.isFile()) throw new FileRefError('not-a-file', `not a regular file: ${input.path}`)
  if (stat.size > MAX_SNIPPET_FILE_BYTES) {
    throw new FileRefError('too-large', `file exceeds ${MAX_SNIPPET_FILE_BYTES} bytes: ${input.path}`)
  }

  const buffer = readFileSync(absolutePath)
  if (looksBinary(buffer)) throw new FileRefError('binary', `binary file is not readable as text: ${input.path}`)

  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '')
  const allLines = raw.split(/\r?\n/)
  // A trailing newline produces one empty tail element; it is not a line.
  const totalLines = raw.endsWith('\n') ? allLines.length - 1 : allLines.length

  const startLine = input.startLine ?? 1
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new FileRefError('invalid-range', 'startLine must be a positive integer')
  }
  if (startLine > Math.max(1, totalLines)) {
    throw new FileRefError('invalid-range', `startLine ${startLine} is beyond ${totalLines} line(s)`)
  }
  const requested = input.lines ?? budget.fileLines
  const count = Math.max(1, Math.min(requested, budget.fileLines))
  const endLine = Math.min(totalLines, startLine + count - 1)
  const text = allLines.slice(startLine - 1, endLine).join('\n')

  return {
    path: input.path,
    absolutePath,
    startLine,
    endLine,
    totalLines,
    text,
    locator: `${input.path}:${startLine}-${endLine}`,
    truncated: endLine < totalLines,
  }
}

/** De-duplication key: the same absolute range is never injected twice. */
export function snippetKey(snippet: Pick<FileSnippet, 'absolutePath' | 'startLine' | 'endLine'>): string {
  return `${snippet.absolutePath}:${snippet.startLine}-${snippet.endLine}`
}

/** Pick snippets until the segment / character budget is exhausted. */
export function selectSnippets(
  snippets: readonly FileSnippet[],
  budget: ContextBudget = DEFAULT_CONTEXT_BUDGET,
): FileSnippet[] {
  const picked: FileSnippet[] = []
  const seen = new Set<string>()
  let used = 0
  for (const snippet of snippets) {
    if (picked.length >= budget.fileSegments) break
    const key = snippetKey(snippet)
    if (seen.has(key)) continue
    const cost = snippet.text.length + snippet.locator.length + 2
    if (used + cost > budget.injectChars && picked.length > 0) break
    seen.add(key)
    picked.push(snippet)
    used += cost
  }
  return picked
}
