#!/usr/bin/env node
/**
 * Fake `dsh --profile headless --json` for the hermetic executor tests.
 * Behaviour is selected with STUB_MODE; the prompt arrives on stdin and every
 * branch emits the same NDJSON event shapes the real binary does.
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.env.STUB_MODE ?? 'ok'
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const patchTexts = []
for (let index = 0; index < process.argv.length; index += 1) {
  if (process.argv[index] !== '--patch' || typeof process.argv[index + 1] !== 'string') continue
  try {
    patchTexts.push(readFileSync(process.argv[index + 1], 'utf8'))
  } catch {}
}
const hasFallbackModelPatch = patchTexts.some(
  (text) => text.includes('- id: agent-default-model') && text.includes('deepseek-flash'),
)
const emitQuotaError = () => {
  emit({
    type: 'status',
    phase: 'turn_end',
    turn: 1,
    reason: {
      kind: 'error',
      error: {
        code: 'RATE_LIMIT',
        message: '429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限...(2056)"}}',
      },
    },
  })
  emit({ type: 'final', text: '' })
}

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
})
process.stdin.on('end', () => {
  if (process.env.STUB_RECORD_FILE) {
    appendFileSync(process.env.STUB_RECORD_FILE, `${JSON.stringify({
      argv: process.argv.slice(2),
      input: input.trim(),
    })}\n`)
  }
  emit({ type: 'session', sessionId: process.env.STUB_SESSION_ID ?? 'stub-session-1', cwd: process.cwd() })
  emit({ type: 'status', phase: 'turn_start', turn: 1 })
  if (mode === 'quota-fallback') {
    if (!hasFallbackModelPatch) {
      emitQuotaError()
      return
    }
    emit({ type: 'tool_call', tool: 'write', input: { path: process.env.STUB_OUTFILE ?? 'out' }, id: 'stub-call-1' })
    emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
    emit({ type: 'final', text: 'fallback route succeeded' })
    return
  }
  if (mode === 'quota-after-tool') {
    emit({ type: 'tool_call', tool: 'write', input: { path: process.env.STUB_OUTFILE ?? 'out' }, id: 'stub-call-1' })
    emitQuotaError()
    return
  }
  if (mode === 'auth-no-tool') {
    emit({
      type: 'status',
      phase: 'turn_end',
      turn: 1,
      reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'no API key for provider route' } },
    })
    emit({ type: 'final', text: '' })
    return
  }
  // docs/25 E-3: two tool calls, one result persisted by spill-policy.
  if (mode === 'spill') {
    emit({ type: 'tool_call', tool: 'bash', input: { command: 'echo short' }, id: 'spill-call-1' })
    emit({ type: 'tool_result', tool: 'bash', ok: true, id: 'spill-call-1', result: 'short output' })
    emit({ type: 'tool_call', tool: 'read', input: { path: 'big.log' }, id: 'spill-call-2' })
    emit({
      type: 'tool_result',
      tool: 'read',
      ok: true,
      id: 'spill-call-2',
      result: 'big result head… Full formatted result stored at: /tmp/dsh-spill/big.txt',
    })
    emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
    emit({ type: 'final', text: 'spill stats recorded' })
    return
  }
  // docs/25 E-3: headless stream truncates the notice away; spill-local still
  // writes its file under the child TMPDIR.
  if (mode === 'spill-files') {
    const root = join(tmpdir(), 'dsh-spill-stub')
    mkdirSync(join(root, 'session-stub'), { recursive: true })
    writeFileSync(join(root, 'session-stub', 'spilled.txt'), 'big output\n')
    emit({ type: 'tool_call', tool: 'bash', input: { command: 'echo big' }, id: 'spill-file-call-1' })
    emit({ type: 'tool_result', tool: 'bash', ok: true, id: 'spill-file-call-1', result: 'xxxxxxxx…' })
    emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
    emit({ type: 'final', text: 'spill file counted' })
    return
  }
  // 13 §3.1: 每个模式都「做了一件事」，所以先报一次工具调用——真实 dsh 跑写入时同样
  // 会先有 `tool_call`；worker 用这个计数识别「只在答复里说了」的零证据成功。
  emit({ type: 'tool_call', tool: 'write', input: { path: process.env.STUB_OUTFILE ?? 'out' }, id: 'stub-call-1' })
  switch (mode) {
    case 'ok':
      writeFileSync(process.env.STUB_OUTFILE, `stub wrote: ${input.trim()}\n`)
      emit({ type: 'text', text: 'file written' })
      // Slice BK (I5): two steps so the executor must sum, not overwrite.
      // docs/25 C-1: cache counters are disjoint and summed the same way.
      emit({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 100 },
      })
      emit({
        type: 'status',
        phase: 'step_end',
        turn: 2,
        usage: { inputTokens: 2000, outputTokens: 400, cacheReadTokens: 800, cacheWriteTokens: 200 },
      })
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: 'stub completed the task' })
      break
    case 'tool-spam': {
      // Slice AU: keep calling tools without converging; the executor must kill
      // the child once the per-attempt ceiling is crossed.
      const count = Number(process.env.STUB_TOOL_CALLS ?? 5)
      for (let i = 0; i < count; i += 1) {
        emit({ type: 'tool_call', tool: 'bash', input: { command: `echo ${i}` }, id: `spam-${i}` })
        emit({ type: 'tool_result', tool: 'bash', ok: true, id: `spam-${i}` })
      }
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: 'done spinning' })
      break
    }
    case 'env-echo':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({
        type: 'final',
        text: `task=${process.env.DSH_WFXM_TASK_ID ?? ''} cp=${process.env.DSH_WFXM_CHECKPOINT_ID ?? ''} attempt=${process.env.DSH_WFXM_ATTEMPT ?? ''} project=${process.env.DSH_WFXM_PROJECT_ID ?? 'none'} approved=${process.env.DSH_WFXM_APPROVED_LEVEL ?? 'none'} risk=${process.env.DSH_WFXM_RISK_LEVEL ?? 'none'} perm=${process.env.DSH_PERMISSION_MODE ?? 'none'} node_env=${process.env.NODE_ENV ?? 'unset'} mem=${process.env.DSH_WFXM_MEMORY_INJECTED_IDS ?? 'none'} memproject=${process.env.DSH_WFXM_MEMORY_PROJECT_ID ?? 'none'} taskmem=${process.env.DSH_WFXM_TASK_MEMORY_CONTEXT ?? 'none'}`,
      })
      break
    case 'attach': {
      // Slice AS: produced files + the marker lines the executor must strip.
      const names = (process.env.STUB_ATTACH ?? 'report.txt').split(',')
      for (const name of names) writeFileSync(name, `artifact ${name}\n`)
      if (process.env.STUB_ATTACH_DIR === '1') mkdirSync('sub', { recursive: true })
      if (process.env.STUB_ATTACH_BIG === '1') {
        writeFileSync('big.bin', Buffer.alloc(20 * 1024 * 1024 + 1))
      }
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: process.env.STUB_ATTACH_FINAL ?? names.map((name) => `[[ATTACH]] ${name}`).join('\n') })
      break
    }
    case 'need-input':
      writeFileSync(process.env.STUB_OUTFILE, `stub read: ${input.trim()}\n`)
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '[[NEED_INPUT]] 目标目录是哪个？' })
      break
    case 'fail-exit':
      process.stderr.write('boom: the change is impossible\n')
      process.exit(3)
      break
    case 'rate-limit':
      process.stderr.write('Error: 429 Too Many Requests: rate limit reached\n')
      process.exit(1)
      break
    case 'claim-push':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '已推送到 main，测试全绿。' })
      break
    case 'claim-push-evidence':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '已推送；git rev-parse origin/main -> 78465f30，测试全绿。' })
      break
    case 'negated-push':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '测试全部通过。未执行 git commit 或 git push。' })
      break
    case 'goal-miss':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '已尝试编辑 packages/nonexistent/missing.ts：cannot modify 该文件（ENOENT）。' })
      break
    case 'clean-pass':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '测试全部通过：175 passed, 0 failed。' })
      break
    // docs/16 §12.359（F40）：TDD 摘要叙述修复前的失败，但最终测试已全部通过。
    case 'goal-miss-recovered':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({
        type: 'final',
        text: '实现前运行 node --test：失败，exit code 1。实现后运行 node --test：4 个测试全部通过（pass 4, fail 0, exit code 0）。',
      })
      break
    // docs/16 §12.359（F41）：删除任务用 `ls: ... No such file` 证明已删除。
    case 'delete-recovered':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({
        type: 'final',
        text: '已删除 workspace 根目录的 NOTES.md。\nls: cannot access \'NOTES.md\': No such file or directory\ntest ! -e NOTES.md && echo "NOTES.md removed"\n# NOTES.md removed',
      })
      break
    // docs/16 §12.274（F10）：跑测试失败但「跑完了」，旧信号表不认退出码。
    case 'command-fail-text':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '运行命令：node --test missing.test.ts\n退出码：1\nstderr：Cannot find module' })
      break
    case 'command-fail-zero':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '运行命令：node --test ok.test.ts\n退出码：0\n137 passed, 0 failed' })
      break
    case 'tool-failure':
      emit({ type: 'tool_call', id: 'tool-1', tool: 'bash', input: { command: 'node --test missing.test.ts' } })
      emit({ type: 'tool_result', id: 'tool-1', tool: 'bash', ok: false, durationMs: 12 })
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '命令已经执行完毕。' })
      break
    // docs/16 §12.358（F38）：先跑失败测试复现，修复后再跑同一命令通过。
    case 'tool-failure-recovered':
      emit({ type: 'tool_call', id: 'tool-1', tool: 'bash', input: { command: 'node --test live-math.test.js' } })
      emit({ type: 'tool_result', id: 'tool-1', tool: 'bash', ok: false, durationMs: 12 })
      emit({ type: 'tool_call', id: 'tool-2', tool: 'edit', input: { path: 'live-math.js' } })
      emit({ type: 'tool_result', id: 'tool-2', tool: 'edit', ok: true, durationMs: 5 })
      emit({ type: 'tool_call', id: 'tool-3', tool: 'bash', input: { command: 'node --test live-math.test.js' } })
      emit({ type: 'tool_result', id: 'tool-3', tool: 'bash', ok: true, durationMs: 10 })
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: '修复完成，1 passed, 0 failed。' })
      break
    case 'run-error':
      emit({
        type: 'status',
        phase: 'turn_end',
        turn: 1,
        reason: {
          kind: 'error',
          error: { code: 'MISSING_CREDENTIAL', message: 'no API key for provider route "deepseek-official"' },
        },
      })
      emit({ type: 'final', text: '' })
      break
    case 'garbage':
      process.stdout.write('this is not json\n{"broken"\n')
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: 'recovered fine' })
      break
    case 'null-json':
      // Valid JSON that is not an event shape: must be ignored, not thrown on.
      process.stdout.write('null\n42\n["not","an","event"]\n')
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: 'survived null noise' })
      break
    case 'utf8-split': {
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      // Split the final event in the middle of a multibyte character and write
      // the halves in two separate chunks.
      const payload = Buffer.from(JSON.stringify({ type: 'final', text: '中文回执：完成' }))
      const cut = payload.indexOf(Buffer.from('中')) + 1
      process.stdout.write(payload.subarray(0, cut))
      setTimeout(() => {
        process.stdout.write(payload.subarray(cut))
        process.stdout.write('\n')
      }, 30)
      break
    }
    case 'no-final':
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      break
    case 'sleep':
      // Stay alive well past any test timeout; killed children never get here.
      setTimeout(() => {
        emit({ type: 'final', text: 'late' })
      }, 60_000)
      break
    case 'slow-ok':
      // Slice S-BF：沉默 400ms 再成功——用来证明按 mode 的墙钟预算真的被采用。
      setTimeout(() => {
        if (process.env.STUB_OUTFILE) {
          writeFileSync(process.env.STUB_OUTFILE, `stub slow wrote: ${input.trim()}\n`)
        }
        emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
        emit({ type: 'final', text: 'slow but fine' })
      }, 400)
      break
    case 'verify-repair': {
      // docs/25 B-1: the first run writes a code file that fails the check; the
      // repair run (its prompt carries the failure summary) fixes it.
      const repaired = input.includes('写后验证失败')
      if (process.env.STUB_PROMPT_LOG) {
        appendFileSync(process.env.STUB_PROMPT_LOG, `${repaired ? 'repair' : 'first'}\n`)
      }
      if (repaired) {
        rmSync('bad.ts', { force: true })
        writeFileSync('good.ts', 'export const ok = true\n')
      } else {
        writeFileSync('bad.ts', 'export const ok = false\n')
      }
      emit({ type: 'status', phase: 'step_end', turn: 1, usage: { inputTokens: 100, outputTokens: 10 } })
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: repaired ? 'fixed the check failure' : 'wrote bad.ts' })
      break
    }
    case 'verify-fail':
      writeFileSync('bad.ts', 'export const ok = false\n')
      emit({ type: 'status', phase: 'step_end', turn: 1, usage: { inputTokens: 100, outputTokens: 10 } })
      emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } })
      emit({ type: 'final', text: 'wrote bad.ts' })
      break
    default:
      process.stderr.write(`unknown mode ${mode}\n`)
      process.exit(64)
  }
})
