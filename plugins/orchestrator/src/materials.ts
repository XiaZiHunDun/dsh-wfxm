/**
 * Thread material list（docs/33 §4.4 / G3，Slice S-BA）.
 *
 * ① already writes attachment paths into the message text
 * (`[文件附件] name，本地路径：<path>`), but the prompt only carries the last 8
 * turns of 220 chars: by the third material the owner had to paste the path
 * again. This module derives a per-thread list from the history the host
 * already passes — no new table, no new port, no change to the inbound format.
 *
 * Boundary: the window is whatever history the caller provides (the host sends
 * 12 turns). Materials older than the window are not listed. A line that does
 * not parse is skipped — an invented path is worse than a missing one.
 */

export interface ThreadMaterialView {
  /** `图片` / `文件` / `视频`，与附件行的前缀一致。 */
  kind: string
  name: string
  path: string
}

/** How many materials the pack shows (docs/33 §4.4). */
export const MAX_MATERIALS = 3
export const MAX_MATERIAL_NAME = 40
export const MAX_MATERIAL_PATH = 120
/** 材料块自身的预算；超出时从最旧的一条开始丢。 */
export const MATERIALS_BUDGET = 300

/**
 * 一行附件：`[文件附件] a8-test.md（62 字节），本地路径：/p/a.md`。
 * 图片行在路径后还有「（可用 read_image 查看）」，视频行没有。
 * 语音行不带路径（内容已转写），文档解析行也不带，两者都不会命中。
 */
const MATERIAL_LINE = /^\[(图片|文件|视频)附件\]\s*([^（，\n]+?)\s*[（，][^\n]*?本地路径：\s*([^（\n]+?)\s*(?:（|$)/

/**
 * Newest first: the owner says "刚才那个文件", so the most recent material must
 * be the easiest to pick. Duplicates by path keep the newest mention.
 */
export function collectMaterials(
  turns: readonly { role: 'user' | 'assistant'; text: string }[],
  limit: number = MAX_MATERIALS,
): ThreadMaterialView[] {
  const seen = new Set<string>()
  const found: ThreadMaterialView[] = []
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn.role !== 'user') continue
    for (const line of turn.text.split('\n')) {
      const match = MATERIAL_LINE.exec(line.trim())
      if (match === null) continue
      const path = match[3].trim()
      if (path === '' || seen.has(path)) continue
      seen.add(path)
      found.push({ kind: match[1], name: match[2].trim(), path })
      if (found.length === limit) return found
    }
  }
  return found
}
