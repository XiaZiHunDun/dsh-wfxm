---
name: dialog-verify
description: 用「对话」驱动 dsh-wfxm 做真实开发与回归（无需飞书账号），并独立复核产出
whenToUse: 需要让 dsh-wfxm 真改一个仓库、验证对话链路、或复现/排查任务执行问题时
---

# dialog-verify

「对话指挥」不是点网页按钮：用 `scripts/dev-web.mjs` 起一个**本地 webdev 通道**，
把整条链跑真——① 入站 → 前台（真模型决策）→ ⑤ worker → 执行器（真 `dsh`）→ 回执 → 出站，
只有传输层换成 `POST /api/send`。2026-12-21 用它把 agent-rag 的九项记忆能力全部落成代码
（docs/16 §12.260～§12.263），本手册就是那次的经验固化。

## 1. 起环境（每条命令都先 `unset LD_LIBRARY_PATH`）

```bash
unset LD_LIBRARY_PATH
export PATH=/home/ailearn/.local/bin:/home/ailearn/.nvm/versions/node/v24.11.0/bin:$PATH
cd /home/ailearn/projects/dsh-wfxm

mkdir -p /tmp/<lab>
ln -sfn /path/to/target-repo /tmp/<lab>/workspace   # 执行器的工作目录就是它

set -a; . /home/ailearn/zero-test/config/serve.env; set +a   # 模型/密钥，全 minimax
export DSH_HOME=/home/ailearn/zero-test/dsh                  # 复用 dsh profile（模型=minimax-cn）
export DSH_WFXM_AUDIT_DB=/tmp/<lab>/ops.sqlite               # 审计/记忆账，别写生产
export DSH_WFXM_FOREGROUND=orchestrator                      # 真模型前台（默认是规则前台）
export DSH_WFXM_DEV_EXECUTOR=dsh                             # 真 dsh 执行器（默认 stub）
export DSH_WFXM_DEV_ROOT=/tmp/<lab> DSH_WFXM_DEV_PORT=8799 DSH_WFXM_DEV_RESET=1
node scripts/dev-web.mjs      # 前台跑，别用 nohup &（会话结束会被收走）
```

启动成功的标志：`dev-web ready: http://127.0.0.1:8799` 与 `[front] decision runtime warm (sdk)`。

## 2. 发一条「对话」

```bash
curl -s -m 550 -X POST http://127.0.0.1:8799/api/send \
  -H 'content-type: application/json' -d '{"text":"新任务：……"}'
curl -s http://127.0.0.1:8799/api/state     # tasks / receipts / outbox / delivered
```

- **`/api/send` 是同步的**：它等到 worker 跑完才返回，一条任务可能几分钟——`curl` 超时要给足
  （执行器默认 600s，`DSH_WFXM_EXECUTOR_TIMEOUT_MS`）。超时≠失败，先看 `/api/state`。
- 回执文案看 `outbox` 里 `topic=task.receipt` 的 **`payload.text`**（宿主已按终态组合好）；
  `payload.summary` 只是执行器自述，failed 时可能写着“已完成”。
- 想开**并行/无关**的新任务，消息里用「新任务 / 另起 / 与上一条无关」开头；否则会被当作补充并进
  当前线程的任务。要打断先发「停止 <任务号>」。

## 3. 一条好指令的模板

```
新任务：<一句话目标>。
<具体落在哪个包/文件、导出什么签名、返回值形状>。
补 <测试文件> 的 N 个用例（<列出场景>）。
只跑 <精确测试命令> 通过即可，不要 git commit、不要 git push。
```

- 一次只做**一件**能塞进单次尝试的事；大仓探索很费时，越具体越快（实测 60～110s 完成一件）。
- 明确「不要 commit」，让改动停在 worktree 里等 owner 审阅。
- 让测试命令精确到文件（`node --experimental-strip-types --test <file>`），别让它跑全仓。

## 4. 独立复核（不听回执，自己验）

```bash
cd /path/to/target-repo
node --experimental-strip-types --test packages/<pkg>/test/*.test.ts   # 测试
npx tsc -p tsconfig.json --noEmit                                     # 类型
git status --short                                                    # 改了什么
```

## 5. 收尾

1. 停服务（`kill <dev-web pid>`），`/tmp/<lab>` 保留作证据。
2. 在 `docs/16` 追加一节：方法、每轮指令与产物、独立复核数字、发现的问题。
3. 发现的 dsh-wfxm 缺陷按「现象 / 证据 / 建议」记进同一节，再决定开不开修复片。

## 6. 踩过的坑（都已修，别再踩）

| 坑 | 症状 | 现状 |
|---|---|---|
| 执行器超时硬编码 180s | 大仓探索被判超时，任务卡 `queued` | 已读 `DSH_WFXM_EXECUTOR_TIMEOUT_MS`（默认 600s） |
| harness 无常驻 worker | 超时回 `queued` 的任务永不出队 | 已加 `drainIdle`（`DSH_WFXM_DEV_IDLE_MS`） |
| 长回执被截成「完整内容见详情」 | 正文丢失 | harness 已开 spill（`DSH_WFXM_SPILL_CHARS`，默认 600 字转附件） |
| 回执贴 summary | 终态 failed 但正文写「已完成」 | 已改读 `payload.text` |
| 说「另起一件互不相关的事」被并入 | 旧任务被静默改写 | 已认「另起/单独/重开/与上一条无关」 |
| 失败原因只有 `unknown` | 无法定位 | 已带真实退出码（`unknown: exit-3`） |
| `nohup ... &` 起服务 | 下一条命令就失联 | 用会话内前台运行（工具的后台模式） |
| 单条消息超 500 字 | 回执「请压缩后重发」 | 拆短重发，或分批补充 |
| 任务内 `git push` | 沙箱无出口，push 没发生却判 `succeeded` | **别让任务 push**：任务只 `git commit`（或改文件），推送由宿主执行；回执里要求 `git rev-parse origin/main` 这类可核验证据 |
