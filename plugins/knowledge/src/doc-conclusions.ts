/**
 * docs/36 #20: extract durable conclusions from project documents.
 *
 * The document body stays in git (`project_knowledge` / repo); memory only
 * receives short conclusion lines plus a `doc:<path>#L<line>` tag. Extraction
 * is deterministic so reruns are idempotent and never call a model.
 */

import { redactText } from '@dsh-wfxm/redact'

export type DocConclusionKind = 'decision' | 'convention'

export interface DocConclusion {
  text: string
  kind: DocConclusionKind
  /** 1-based line where the conclusion appears. */
  line: number
  section: string | null
  locator: string
}

export interface ExtractDocConclusionsInput {
  path: string
  content: string
  kind?: DocConclusionKind
  limit?: number
}

export const DOC_CONCLUSION_MAX_CHARS = 180
export const DOC_CONCLUSION_DEFAULT_LIMIT = 20
export const DOC_CONCLUSION_MAX_LIMIT = 50

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/
const MARKER_RE = /^(?:>\s*)?(?:\*\*)?(结论|决定|决策|约定|Decision|Convention)\s*(?:\*\*)?\s*[:：]\s*(.+)$/i
const SECTION_KEYWORDS = /(结论|决策|决定|约定|规则|约束|规范|Decision|Convention|Rule)/i
const DECISION_KEYWORDS = /(决策|决定|Decision|ADR)/i

function cleanText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[：:，,、\-\s]+/, '')
    .trim()
}

function isUseful(text: string): boolean {
  if (text.length < 6 || text.length > DOC_CONCLUSION_MAX_CHARS) return false
  if (/^(?:TODO|TBD|待定|略)\b/i.test(text)) return false
  return true
}

export function extractDocConclusions(input: ExtractDocConclusionsInput): DocConclusion[] {
  const limit = Math.max(
    1,
    Math.min(
      DOC_CONCLUSION_MAX_LIMIT,
      Math.floor(input.limit ?? DOC_CONCLUSION_DEFAULT_LIMIT),
    ),
  )
  const lines = input.content.replace(/^\uFEFF/, '').split(/\r?\n/)
  const headings: Array<{ level: number; text: string }> = []
  const seen = new Set<string>()
  const results: DocConclusion[] = []
  let inFence = false
  let fenceMarker = ''

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const fence = line.match(/^\s*(```+|~~~+)/)
    if (fence !== null) {
      if (!inFence) {
        inFence = true
        fenceMarker = fence[1]!.slice(0, 1)
      } else if (fence[1]!.startsWith(fenceMarker)) {
        inFence = false
        fenceMarker = ''
      }
      continue
    }
    if (inFence) continue

    const heading = line.match(HEADING_RE)
    if (heading !== null) {
      const level = heading[1]!.length
      const title = cleanText(heading[2]!)
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop()
      headings.push({ level, text: title })
      const markerSource = title.replace(/^#{1,6}\s+/, '')
      const marker = markerSource.match(MARKER_RE)
      if (marker !== null) {
        pushCandidate(results, seen, {
          raw: marker[2]!,
          line: index + 1,
          section: title,
          hintKind: markerKind(marker[1]!),
          input,
          limit,
        })
      }
      if (results.length >= limit) break
      continue
    }

    const currentSection = headings.length > 0
      ? headings[headings.length - 1]!.text
      : null
    const inConclusionSection = headings.some((item) => SECTION_KEYWORDS.test(item.text))
    const marker = line.match(MARKER_RE)
    if (marker !== null) {
      pushCandidate(results, seen, {
        raw: marker[2]!,
        line: index + 1,
        section: currentSection,
        hintKind: markerKind(marker[1]!),
        input,
        limit,
      })
    } else if (inConclusionSection) {
      const bullet = line.match(BULLET_RE)
      if (bullet !== null) {
        pushCandidate(results, seen, {
          raw: bullet[1]!,
          line: index + 1,
          section: currentSection,
          input,
          limit,
        })
      }
    }
    if (results.length >= limit) break
  }
  return results
}

function markerKind(keyword: string): DocConclusionKind | undefined {
  if (/^(?:Decision|决定|决策)$/i.test(keyword)) return 'decision'
  if (/^(?:Convention|约定)$/i.test(keyword)) return 'convention'
  return undefined
}

function pushCandidate(
  results: DocConclusion[],
  seen: Set<string>,
  args: {
    raw: string
    line: number
    section: string | null
    hintKind?: DocConclusionKind
    input: ExtractDocConclusionsInput
    limit: number
  },
): void {
  if (results.length >= args.limit) return
  const text = cleanText(args.raw)
  if (!isUseful(text)) return
  const redacted = redactText(text)
  if (redacted.hits.length > 0) return
  const key = text.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  const kind = args.input.kind
    ?? args.hintKind
    ?? (DECISION_KEYWORDS.test(args.section ?? '') || DECISION_KEYWORDS.test(text)
      ? 'decision'
      : 'convention')
  results.push({
    text: redacted.value,
    kind,
    line: args.line,
    section: args.section,
    locator: `${args.input.path}:${args.line}`,
  })
}
