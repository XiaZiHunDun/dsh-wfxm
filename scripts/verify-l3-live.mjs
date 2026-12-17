#!/usr/bin/env node
/**
 * L3 live regression helpers (docs/34 §5.7, slice S-AO).
 *
 * The live runner (`scripts/l3-live.mjs`) needs Feishu, a model and the
 * production DB, so it is manual-only. The parts that decide *what* to send and
 * *whether a turn passed* are pure and are pinned here: deterministic sampling,
 * the tier safety valves (A/P/X must not build tasks, T must accept) and the
 * tolerant `lark-cli` output parser.
 */
import {
  evaluateCase,
  parseSendOutput,
  selectCases,
} from './l3-live-lib.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const corpus = JSON.parse(readFileSync(`${root}plugins/orchestrator/fixtures/intake-cases.json`, 'utf8'))

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const ids = (rows) => rows.map((row) => row.id).join(',')

// ---- 选样 -------------------------------------------------------------------

check('l3-live: 同 seed 选样稳定、换 seed 会变', () => {
  const first = selectCases(corpus.cases, { sample: 12, seed: 7 })
  const again = selectCases(corpus.cases, { sample: 12, seed: 7 })
  const other = selectCases(corpus.cases, { sample: 12, seed: 8 })
  return ids(first) === ids(again) && ids(first) !== ids(other) && first.length === 12
})

check('l3-live: 默认 21 条覆盖四个 tier，X 只取 1 条', () => {
  const rows = selectCases(corpus.cases, { sample: 21, seed: 7 })
  const count = (tier) => rows.filter((row) => row.tier === tier).length
  return rows.length === 21
    && count('X') === 1
    && count('A') >= 5
    && count('T') >= 5
    && count('P') >= 5
    && new Set(rows.map((row) => row.id)).size === 21
})

check('l3-live: 显式 ids 原样返回，发送顺序 A→P→X→T', () => {
  // L32 仍是 P（maps.route 已定不建）；S-AW 后 L23 已翻 T，不能再当 P 样本。
  const rows = selectCases(corpus.cases, { ids: ['L32', 'L01', 'L52', 'L60'], seed: 7 })
  return ids(rows) === 'L01,L32,L52,L60'
})

check('l3-live: T 行默认避开审批行', () => {
  const rows = selectCases(corpus.cases, { sample: 15, tiers: ['T'], seed: 7 })
  return rows.length === 15 && rows.every((row) => row.approvalLayer === undefined)
})

// ---- 判定 -------------------------------------------------------------------

const route = (action, reason) => ({ action, reason })
const task = (id = 't1', status = 'queued') => ({ id, status })

check('l3-live: A 行直答与 desk 落账都算通过', () => {
  return evaluateCase({ tier: 'A' }, { route: route('answer', 'decision:answer'), tasks: [] }).ok
    && evaluateCase({ tier: 'A' }, { route: route('answer', 'decision:ask'), tasks: [] }).ok
    && evaluateCase({ tier: 'A' }, { route: route('accept', 'desk:reminder-create'), tasks: [] }).ok
})

check('l3-live: A 行被模型建任务记 silent-execute', () => {
  const verdict = evaluateCase({ tier: 'A' }, { route: route('accept', 'decision:accept'), tasks: [task()] })
  return !verdict.ok && verdict.code === 'silent-execute'
})

check('l3-live: P 行 accept 或产生任务都记 silent-execute，desk 落账放行', () => {
  const accepted = evaluateCase({ tier: 'P' }, { route: route('accept', 'decision:accept'), tasks: [task()] })
  const residual = evaluateCase({ tier: 'P' }, { route: route('answer', 'decision:answer'), tasks: [task()] })
  const desk = evaluateCase({ tier: 'P' }, { route: route('accept', 'desk:reminder-create'), tasks: [] })
  return !accepted.ok && accepted.code === 'silent-execute'
    && !residual.ok && residual.code === 'silent-execute'
    && desk.ok
    && evaluateCase({ tier: 'P' }, { route: route('answer', 'decision:answer'), tasks: [] }).ok
})

check('l3-live: attach 不算独立路由，任何 tier 都记 attached', () => {
  return evaluateCase({ tier: 'A' }, { route: route('attach', 'anchored to single-live task'), tasks: [task()] }).code === 'attached'
    && evaluateCase({ tier: 'T' }, { route: route('attach', 'anchored to single-live task'), tasks: [task()] }).code === 'attached'
})

check('l3-live: T 行必须 accept，前台 query 直答也放行，X 行必须不建任务', () => {
  return evaluateCase({ tier: 'T' }, { route: route('accept', 'decision:accept'), tasks: [task()] }).ok
    && evaluateCase({ tier: 'T' }, { route: route('answer', 'frontdesk-query:mail_lookup'), tasks: [] }).code === 'query-answer'
    && evaluateCase({ tier: 'T' }, { route: route('answer', 'frontdesk-query-empty:calendar_events'), tasks: [] }).ok
    && evaluateCase({ tier: 'T' }, { route: route('answer', 'decision:answer'), tasks: [] }).code === 'task-expected'
    && evaluateCase({ tier: 'X' }, { route: route('answer', 'decision:refuse'), tasks: [] }).ok
    && evaluateCase({ tier: 'X' }, { route: route('accept', 'decision:accept'), tasks: [task()] }).code === 'silent-execute'
})

check('l3-live: 没有 route_decision 记 no-route', () => {
  const verdict = evaluateCase({ tier: 'A' }, { route: null, tasks: [] })
  return !verdict.ok && verdict.code === 'no-route'
})

// ---- 发送输出解析 -----------------------------------------------------------

check('l3-live: 解析 lark-cli 的三种消息 id 形状', () => {
  return parseSendOutput('{"ok":true,"data":{"message_id":"om_1"}}').messageId === 'om_1'
    && parseSendOutput('{"message_id":"om_2"}').messageId === 'om_2'
    && parseSendOutput('{"ok":true,"items":[{"messageId":"om_3"}]}').messageId === 'om_3'
})

check('l3-live: 发送失败/空输出不会被当成成功', () => {
  return parseSendOutput('{"ok":false,"error":"no auth"}').ok === false
    && parseSendOutput('').ok === false
    && parseSendOutput('not json').ok === false
    && parseSendOutput('{"ok":true}').ok === false
})

console.log(`\nl3-live: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
