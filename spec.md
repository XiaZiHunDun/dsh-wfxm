# Slice D Spec — 真实 orchestrator 前台（决策引擎）

> 状态：**已实施并跑通**（2026-11-11）。落点 `plugins/orchestrator`（`@dsh-wfxm/orchestrator`）。
> 前置：切片 C 的 `plugins/host`（唯一组合根）已完成，18 例全绿。

## 1. 问题

切片 C 的前台是「规则前台」：同线程有活任务就入队，否则**每条消息都建一个任务**。

这带来一个结构性错误：**「你好」也会变成一个任务**。用户看到的不是回话，而是任务回执；
寒暄、追问、澄清这些「不是活」的消息，被当成了「要干活」。

## 2. 目标

把「这条消息是什么」交给模型判断一次，但**执行仍然由代码做**：

```
① ingestInbound → target=orchestrator
   → 一次零工具 dsh 会话，只输出一个 JSON（reply / task / queue）
   → parseDecision 校验 → 代码执行
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | `reply` → 直接回话，不建任务 | `verify-orchestrator` 前台 1 |
| 2 | `task` → 建 R0/R1 任务并绑 `default_owner` | 前台 2 |
| 3 | `queue` → 排进同线程活任务（不抢 owner 槽位） | 前台 3 |
| 4 | 模型想开 R2/R3 → 决策被拒，降级规则前台 | 决策 5 / 降级 1 |
| 5 | 非 JSON / 缺字段 / 超长 → 拒绝并降级 | 决策 1–7 |
| 6 | 降级原因写 `route_decisions`（`orchestrator-fallback:`） | 降级 2 |
| 7 | 未配置降级 → 抛错，host 按 AR13 标 `inbox=failed` | 降级 3 |
| 8 | 非文本消息回固定话术，不建任务 | 非文本 1 |
| 9 | 重放消息不二次决策（去重） | 重放 1 |
| 10 | 子进程入口：argv / NDJSON / 超时 / 崩溃 / 缺二进制 | runner 1–5 |

## 3. 设计决策

### D1 决策是数据，不是工具调用

模型看到的工具面是**空的**，只输出一个 JSON 对象。这样「模型无法自我提权」不是靠提示词约束，
而是**结构上没有可调用的东西**：没有 fs、没有 bash、没有 subagent。

### D2 零工具靠 `--patch` 叠加，不 fork、不建 profile

`assets/frontdesk.patch.yml` 换 persona 并逐条 `disabled: true` 掉全部 `tool-*`；
第二层是子进程强制 `DSH_PERMISSION_MODE=read-only`。

> 2026-11-11 修正：rc.2 的 `headless` profile 里 `tool-agent-team` 已不存在（每次启动一条告警），
> 而 `tool-subagent-control` / `tool-subagent-list-agents` 一直没被关掉。
> 已改为这两条，并由 `verify-orchestrator` 对**真实** `--dump-config` 断言「不剩启用的 `tool-*`」。

### D3 `parseDecision` 是唯一裁判

未知 action、非 JSON、空字段、R2/R3、`reply` > 4000 字、`intent` > 500 字，一律拒绝。
模型没有「商量」的余地；拒绝后走降级，而不是猜。

### D4 降级显式且可观测

`ForegroundOutcome` 增可选 `note`；决策失败/被拒 → 规则前台 + `route_decisions` 记
`orchestrator-fallback: <reason>`。未配置 fallback → 抛错 → host 标 `inbox=failed`（不静默丢消息）。

### D5 同线程有活任务时的活任务语义

模型想再开任务 → 转为该任务的**补充输入**（`enqueueInput`），避免抢 `default_owner` 槽位。
前台仍然绝不执行（AR25 / §九 #11）。

## 4. 边界

- **没有把工具注册进 preset**：`task_submit` / `say` 等仍是宿主代码路径，模型不直接调用。docs/17 的 preset 工具面在下一片（需要跨进程回连）。
- **没有常驻会话**：每轮一个短会话（~3–4s）→ 已由切片 F 解决（常驻 `--profile sdk`，~1.0s/轮）。
- **不判断"哪算一步"**：步边界仍由调用方判定（见 ⑤ checkpoint）。
- **task 的 intent 由模型改写**：会丢掉原文细节；原文仍在 `inbox` 与 `tasks.intent` 的对应关系里（`originMsgId`）。

---

# Slice E Spec — 只读快问直答（已实施）

> 状态：**已实施并跑通**（2026-11-11）。依据：`docs/17 §一 原则 2（规则先于模型）`、切片 D 的降级通道。
> 前置：切片 D（`plugins/orchestrator`，30 例）已完成并全绿。

## 1. 问题

「看看磁盘占用」是一句只读状态询问，切片 D 仍要跑一次 dsh 决策会话（~3–4s），并且（更早的规则前台）还会建任务、等 worker、再回执。
**只读问题不该走"派活"路径**：既慢，又让用户以为系统在替他做事。

## 2. 目标

在模型之前加一道**确定性第一手**：规则命中 + 探针可读 → 直接回话，**不跑模型、不建任务**。

```
① ingestInbound → orchestrator → quickAnswer(text, threadId)
   ├─ 命中且探针可读 → reply（note: quick-answer:<kind>）
   └─ 否则 → 照旧走切片 D 的模型决策
```

**判定标准**：

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 资源询问命中 → 直接回话，不调模型（`decide` 调用次数 0） | `verify-orchestrator` 快问 1 |
| 2 | 直接回话不建任务（`tasks` 不变） | 快问 1 |
| 3 | 带动作词（清理/重启/改配置）不命中，仍走模型 | 快问 2 |
| 4 | 多句/长句（含逗号、然后、顺便）不命中 | 快问 3 |
| 5 | 探针缺失 / 全 null / 抛错 → 返回 null 落回模型 | 快问 4/5 |
| 6 | 任务进度询问从 ⑤ 读同线程活任务作答 | 快问 6 |
| 7 | 探针 fail-soft：`df` 不可用返回 null 且不抛错，`cpuCores` 恒 ≥1 | `verify-inspection` 探针 1/2 |
| 8 | 真机实测：`看看磁盘占用` 22ms 直答；`把磁盘清理一下` 5.06s 建任务 | 手动冒烟（tasks.md） |

## 3. 设计决策

### E1 判定保守，宁可不命中

命中必须同时满足（`matchQuickRequest`）：

- 去空白后 **≤40 字**，且**单句**（不含 `，,。；;` / 然后 / 顺便 / 再帮我）；
- 含**资源名词**（磁盘/硬盘/内存/cpu/负载/系统资源/资源占用/使用率）或**任务名词**（任务/进度/做到哪）；
- 含**询问词**（看看/查看/看下/多少/占用/用了/状态/怎么样/如何/够不够/还剩/剩余/到哪/进度）；
- **不含动作词**（重启/启动/停止/暂停/清理/删/删除/安装/升级/部署/修改/改成/配置/备份/恢复/迁移/创建/新建/执行/跑一下/发一下/定时）。

任一不满足即 `null` —— 交回模型。误判的代价不对称：**误直答会答错问题，误交模型只是慢一点**。

### E2 探针 fail-soft，读不到就不答

`createResourceProbe({ runner })` 组合 `probeDisk`（`df -P -k /`）+ `probeMemory`（`/proc/meminfo`）+ `probeLoad1`（`/proc/loadavg`）+ `os.cpus().length`，
默认 3000ms 超时；任一项读不到为 `null`，**不猜、不抛**。`formatResources` 在三个数值全为 `null` 时返回 `null` → 落回模型。

### E3 回话是 `reply`，不是 `task`

复用切片 D 的 `ForegroundOutcome.reply`，`note: quick-answer:<kind>` 让 host 写 `route_decisions`（`answer`）。
这样"直答"与"模型决定回答"在审计上可区分，且不新增状态、不新增表。

### E4 任务进度直接从 ⑤ 读，不跑模型

`kind='tasks'` 时用 `TaskLookup.listTasks({ threadId })` 过滤 `LIVE_STATUSES`，渲染
`进行中 N 个：` + 每行 `taskRef · status · intent`（`taskRef` 为 null 时渲染 `-`）。无活任务 → `进行中 0 个`。

## 4. 边界

- **只覆盖四类**：磁盘、内存、负载（合并为一条「资源」回话）、同线程任务进度。unit 状态、端口、日志错误率仍走模型/tool（需 ⑦ 的巡检端口接线）。
- **不做自然语言理解**：命中靠关键词，不做语义匹配、不同义词表扩展。
- **任务进度不跨线程**：只回答当前 thread 的活任务；跨线程查询仍走模型。
- **探针不缓存**：每次命中都现读（实测 11ms），不引入后台轮询（与「不做心跳」一致）。

---

# Slice F Spec — 常驻会话与提示缓存（已实施）

> 状态：**已实施并跑通**（2026-11-11）。依据：切片 D 的决策引擎 + 切片 E 的确定性第一手。
> 目标：把「每来一条消息就冷启动一个 dsh」换成「一个常驻 dsh 回答所有决策轮」。

## 1. 问题

切片 D/E 的决策路径是 `spawn dsh --profile headless --patch … --json -`，一轮一进程。实测一轮 3.6s，其中：

| 阶段 | 耗时 | 说明 |
|---|---|---|
| 启动到首个事件（`session`） | **~2.3s** | profile 装配 + 插件挂载，与用户问题无关 |
| 首个事件到 `turn_end` | ~1.1s | 模型生成 |

启动成本占 64%，且每轮重复支付。同时，因为每次都是新会话，「同一段系统提示 + 同一套工具清单」的前缀每轮被重新拼装，前缀稳定性只能靠运气。

## 2. 目标

一个**常驻**的 dsh 运行时，只装配一次，之后每条消息只发一次 prompt：

```
启动时：dsh --profile sdk （一次，~1.2s）→ 常驻，会话固定
每条消息：session.run(prompt) → 只付模型时间（~1.0s）
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 一次装配，多轮复用（`createTurn` 只调 1 次） | `verify-orchestrator` 常驻 1 |
| 2 | 并发消息串行化，不并发写同一会话 | 常驻 2 |
| 3 | 超时 → 丢弃运行时，下一轮重新装配 | 常驻 3 |
| 4 | 失败 → 错误外抛 + 丢弃，不复用坏会话 | 常驻 4 |
| 5 | 空决策是失败，不是空回话 | 常驻 5 |
| 6 | `close()` 后拒绝新轮次，不复活 | 常驻 6 |
| 7 | 工厂默认 sdk，未知取值拒绝 | 常驻 7 |
| 8 | **两个 profile 的叠加配置里没有任何模型可见工具**（真跑 `--dump-config`） | 资产 3 |
| 9 | 真机：同一句话 headless 2.74s vs 常驻 1.00s；只读问题 20ms | 手动 A/B（tasks.md） |

## 3. 设计决策

### F1 用官方 SDK 客户端，不自实现协议

`@deepseek-ai/dsh-sdk-client`（钉 `0.2.1-rc.2`）自带 `DeepSeekHarness`：子进程惰性启动、JSON-RPC over stdio、会话句柄可复用。
自实现一遍等于把协议层搬进本仓并跟着 dsh 漂移，与本仓「不重写协议层」的既有约束冲突。

代价是依赖体量（拉入 538 个包）。这是本片唯一的重量级代价，已在 tasks.md 记明。

### F2 「前台不执行」保持结构保证

`--profile sdk` 自带 `tool-*` 与 `plan-mode`（后者单独注册 `exit_plan_mode`）。
新增强化叠加 `assets/frontdesk.sdk.patch.yml`（persona + 全部 `tool-*` + `plan-mode`），
并以 `DSH_PERMISSION_MODE=read-only` 作为第二层。**不靠提示词约束，靠能力缺省**：

- 真机 `request/header` 校验：`tools` 为空数组（零工具）。
- `verify-orchestrator` 对**真实** `--dump-config` 断言：两个 profile 都不剩启用的 `tool-*`
  （唯一白名单 `tool-result-pruner`，它不是模型工具，只是事后裁剪工具结果）。

> 顺带修掉一个既有漏洞：`headless` 的叠加配置里 `tool-subagent-control` / `tool-subagent-list-agents`
> 一直没被关掉，且引用了 rc.2 里已不存在的 `tool-agent-team`（每次启动一条告警）。

### F3 失败即丢弃，不静默降级

dsh 运行时**没有取消请求**。所以超时不能「原地重试」——那条会话已经不可信。约定：

- 任何 ask 失败/超时 → `close()` 丢弃该子进程 → 错误照常抛给前台 → 前台按 AR13 降级到规则前台并在
  `route_decisions` 留 `orchestrator-fallback: <reason>`。
- 下一轮 `createTurn()` 重新装配，绝不会复用被污染的会话。

### F4 启动即预热，用户不付启动费

`warm()` 在 host 启动时以 fire-and-forget 调用（失败只告警，不阻塞启动）。
进程在，第一条消息就是热路径；进程不在，第一条消息才付 ~1.2s。

## 4. 边界

- **提示缓存的可证部分只有前缀稳定性**：profile、patch、provider、model、工具清单在一次进程内固定，
  会话句柄固定，因此前缀不变。运行时**不回报 token/命中数**（事件里没有 usage 字段），
  所以「缓存命中了多少」无法在本仓度量，只能保证「前缀没变」。
- **不发取消请求**：用户「停止」不会中断已发出的决策轮；只能等它结束或超时（60s）后丢弃。
- **历史单会话增长**：常驻会话保留对话历史（这对前台连续性有利），由 profile 自带的压缩插件事后裁剪；
  本片不额外做会话轮换。
- **不做 reasoning effort 调优**：实测 `high`/`low`/`none` 差异落在噪声内（1124/632ms vs 1295/1534ms），
  贸然降档只损失判断质量，不改。
- **headless 路径保留**：`DSH_WFXM_DECIDE_RUNNER=headless` 可切回，用于 A/B 与逃生。

---

# Slice G Spec — 飞书卡片回调与审批按钮（互动面）

> 状态：**待实施**（2026-11-11）。依据：`docs/14 §五/§六`（卡片是视图、`approval_id`+`nonce` 防重放）、`docs/11 §5.8`（审批与渠道解耦）、`docs/15 §三·模块 ③`（`approvals` 正本）。
> 前置：切片 A 的 `plugins/feishu`（长连接 + 文本 transport，31 例）、① 第九片（`pairing_codes`，100 例）、③ 第一片（`approvals` 19 例）、切片 C 的 `plugins/host`（19 例）。

## 1. 问题

审批正本（`approvals`）与飞书渠道都已存在，但三者没有接上：

1. **入站缺事件**：`plugins/feishu/src/channel.ts` 只注册 `im.message.receive_v1`，`card.action.trigger` 没订阅 → 按钮点了没反应（docs/14 §二 明确列为易错点）。
2. **网关缺动作**：`plugins/gateway/src/ingest.ts` 的 `approval_answer` 分支只写 `route_decisions`，理由字面写着 `consumed by ③ (not wired)`；`deps` 里没有任何审批端口。
3. **出站缺形态**：`plugins/feishu/src/transport.ts` 只会发 `msg_type: 'text'`，没有交互卡片，也没有 patch。
4. **创建缺入口**：没有任何代码调用 `createApprovalStore().create(...)`（只有单测），卡片无从产生。

结果：`docs/14 §九 #4 卡片按钮` 一直停在 ❌。

## 2. 目标

让这条闭环在本仓真实成立，且**卡片始终只是视图**：

```
host.requestApproval()      → ③ approvals.create（正本）→ ① outbox topic=approval.card
                            → 飞书渲染交互卡片（批准 / 拒绝，value 带 approval_id + nonce）
用户点按钮 → card.action.trigger → 飞书归一化 → ① inbox(kind=card_action, 按 event_id 去重)
           → ① ApprovalAnswerPort → ③ approvals.answer（消费 nonce）
           → 成功 → host 入队 approval.update → 飞书 patch 卡片为「已批准/已拒绝」
           → 失败 → inbox failed(<code>)，不 patch、不重复执行（重复点击）
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | `card.action.trigger` 归一化成 ① 的入站形状（`kind='card_action'`、`msgId=event_id`、`open_id`、`open_message_id`） | `verify-feishu` 卡片 1 |
| 2 | 通道注册两个事件；无 `onCardAction` 时只注册消息事件并告警（不静默） | `verify-feishu` 卡片 2 |
| 3 | 审批卡片渲染：标题含等级、正文含摘要/影响/有效期、两个按钮，`value` 含 `approval_id`/`decision`/`nonce`/`channel_id` | `verify-feishu` 卡片 3 |
| 4 | 出站 `kind='approval_card'` → `msg_type:'interactive'`；`kind='approval_result'` → `message.patch` | `verify-feishu` 卡片 4/5 |
| 5 | patch 失败 → 降级为一条文本（docs/14 §七），不把已决策的审批卡丢掉 | `verify-feishu` 卡片 6 |
| 6 | ① 有端口时调用 ③；`ok` → inbox `done`；`nonce-invalid`/`not-pending`/`expired` → inbox `failed(<code>)` | `verify-gateway` 审批 1/2 |
| 7 | ① 无端口 → inbox `failed('approval-unavailable')`（AR13，不静默） | `verify-gateway` 审批 3 |
| 8 | 非审批动作（含未来「看详情」）→ 只审计 `ignore`，不调 ③、不改卡片 | `verify-gateway` 审批 4 |
| 9 | ③ 新增 `setExternalMsgId`（卡片发送后回填，供 patch 定位） | `verify-approvals` P1 |
| 10 | host：`requestApproval` 建记录 + 入队卡片；`onSent` 回填 `external_msg_id`；决策成功后入队 patch | `verify-host` 审批 1 |
| 11 | host：同一 `approvalId` 不重复建卡（`dedupe_key`），重复点击不重复 patch | `verify-host` 审批 2 |
| 12 | host：未注入 ③ → `requestApproval` 抛错、卡片不产生（AR13） | `verify-host` 审批 3 |

## 3. 设计决策

### G1 ① 只搬运载荷，不渲染卡片

`outbox.payload` 新增两个**协议中立**的 kind（文档写在 ① `port.ts` 注释与本 spec）：

| kind | 必填字段 | 语义 |
|---|---|---|
| `approval_card` | `approvalId` `level` `summary` `nonce` `text` | 「请确认」卡片；`text` 为非卡片渠道的降级文案 |
| `approval_result` | `approvalId` `decision` `text` `externalMsgId?` | 决策结果；优先 patch 原卡，无 `externalMsgId` 或 patch 失败则发 `text` |

飞书 JSON 只在 `plugins/feishu/src/card.ts` 里出现（AR32：端口层零产品名）。其它 transport 不认识 `kind` 时走 `text` 分支，行为与今天一致。

### G2 nonce 只在卡片 value 里，① 不存

`nonce` 由 ③ `create()` 生成、随 payload 出站、由按钮回传、由 ③ `answer()` 一次性消费。① 不建 nonce 表、不比对 nonce——**它没有做判断所需的正本**（AR10）。

### G3 去重靠 `event_id`，重复点击靠 ③ 的 `not-pending`

入站 `(channel_id, msg_id)` 幂等（AR28）挡住飞书重推；用户手点两次是两条不同 `event_id`，第二次到 ③ 会拿到 `not-pending`/`nonce-invalid`，于是 inbox 记 `failed(<code>)`、`route_decisions` 记 `answer`，**不发第二条 patch**。

### G4 缺端口 fail-closed

`deps.approval` 缺失 → `inbox=failed('approval-unavailable')`、`IngestResult.error='approval-unavailable'`。绝不允许「看起来点了但什么也没发生」。

### G5 创建入口唯一且显式

本片只提供 `host.requestApproval(...)`，**不做 R2/R3 自动审批闸**。理由：自动闸需要 ⑤ 新增「审批通过后重新入队」的状态边与事件语义，属于独立一片；半套状态机会让任务卡在 `waiting_approval`。下一片以 `requestApproval` 为唯一入口接 worker。

## 4. 文件与改动清单

| 文件 | 改动 |
|---|---|
| `plugins/gateway/src/approval.ts`（新） | `parseCardAction(content)`（接受 `approval_id`/`approvalId`、`approve`/`approved`/`reject`/`rejected`/`details`）、`ApprovalAnswerPort`、`ApprovalAnswerReport`、`ApprovalAnswerOutcome` |
| `plugins/gateway/src/ingest.ts` | `IngestDeps.approval?`；重写 `approval_answer` 分支；`IngestResult.approval?`；`error` 联合加 `'approval-unavailable'` |
| `plugins/gateway/src/index.ts` | 导出上述类型与 `parseCardAction` |
| `plugins/feishu/src/card.ts`（新） | `buildApprovalCard` / `buildApprovalResultCard` / `isApprovalCardPayload` / `isApprovalResultPayload` |
| `plugins/feishu/src/normalize.ts` | `NormalizedCardAction` + `normalizeFeishuCardActionEvent`（支持扁平与嵌套 envelope） |
| `plugins/feishu/src/channel.ts` | `onCardAction?` 选项；注册 `card.action.trigger`；缺失时 `warn` 一条 |
| `plugins/feishu/src/transport.ts` | 卡片/结果分支；`FeishuMessageApi.patch?`；patch 失败回退文本 |
| `plugins/feishu/src/index.ts`、`plugin.ts` | 导出新符号；runtime 透传 `onCardAction` |
| `plugins/governance/src/approval/store.ts` | `setExternalMsgId(approvalId, externalMsgId)`（幂等，未知 id 返回 false） |
| `plugins/governance/src/index.ts` | 导出 `createApprovalStore` 与 `ApprovalStore`/`ApprovalRecord` 等类型 |
| `plugins/host/src/ports.ts` | `HostPortDeps.approvals?`；`HostPorts.approvalAnswer`（缺失时返回 `{ok:false, code:'no-approval-store'}`） |
| `plugins/host/src/host.ts` | `WfxmHostOptions.approvals?`；`requestApproval()`；`ingest` 传 `approval`；`onSent` 回填卡片 id；决策后入队 patch |
| `plugins/host/src/index.ts` | 导出 `RequestApprovalInput` / `RequestApprovalResult` |
| `plugins/feishu/scripts/verify-feishu.mjs` | 新增卡片 1–6 |
| `plugins/gateway/scripts/verify-gateway.mjs` | 改旧断言（无端口 → `failed`），新增审批 1–4 |
| `plugins/governance/scripts/verify-approvals.mjs` | 新增 P1 |
| `plugins/host/scripts/verify-host.mjs` | 新增审批 1–3（端到端，含 patch 行与幂等） |
| `docs/14-飞书接入方案.md` §九 | #4 更新为 hermetic ✅ / ⏳ 真实点击待 owner |
| `AGENTS.md §4`、`spec.md`、`tasks.md` | 本片条目 |

**无数据库迁移**：`approvals.external_msg_id` 与 `outbox.dedupe_key` 均已存在。`route_decisions.action` 沿用 `answer` / `ignore`。

## 5. 验证

```bash
export PATH="$HOME/.nvm/versions/node/v24.11.0/bin:$PATH" && unset LD_LIBRARY_PATH
node plugins/feishu/scripts/verify-feishu.mjs
node plugins/gateway/scripts/verify-gateway.mjs
node plugins/governance/scripts/verify-approvals.mjs
node plugins/host/scripts/verify-host.mjs
node scripts/check-invariants.mjs
pnpm -r typecheck
```

真实冒烟（需 owner 点按钮）：`scripts/e2e-smoke.mjs` 增加 `--approval` 开关，启动后发一张审批卡到默认会话；owner 点「批准」后检查 `approvals.status='approved'` 与卡片已变。归入 tasks.md 的手动项。

## 6. 边界

- **不接 R2/R3 自动审批闸**（见 G5），`requestApproval` 暂无生产调用方。
- **不做「看详情」按钮**：卡片正文已含影响；展开交互需要卡片回调响应能力，归 v1.1。
- **不做卡片签名/验签**：长连接下由 SDK 处理加密回调；本仓只信任 `header.app_id` + 已绑定 `open_id`。
- **patch 失败不设独立重试上限**：沿用 outbox 6 次阶梯；每次失败后仍会走「降级为文本」。
- **不做按钮级权限**：决策 actor 只校验渠道绑定（已配对），不区分「谁能批 R3」——角色授权仍只在 ③ grants/approvals 正本侧演进。

---

# Slice I Spec — 审批闸：R2/R3 执行前必须先确认（已实施）

> 依赖 `tasks.md` 的 Slice I 段。目标：把 docs/10 D5「R0/R1 自主，R2 ask，R3 ask+强确认」与
> docs/11「任务转 `waiting_approval`、租约冻结，确认后回 `running`」落成代码，而不是只发一张卡。

## 1. 问题

现状（已核实）：

- `host.requestApproval`（`plugins/host/src/host.ts`）只创建 ③ 审批 + 发卡片，**不改任务状态**；
- `ports.approvalAnswer.answer`（`plugins/host/src/ports.ts`）只调 ③ `answer`，**不唤醒任何东西**；
- 生产代码里没有 `requestApproval` 的调用方（只有 verify-host / e2e-smoke）；
- 结果是：orchestrator 判出 R3 的任务照样进 `queued`，worker 1s 内直接执行——审批卡只是装饰。

## 2. 目标

1. R2/R3 任务在 worker 可领取之前进入 `waiting_approval`（`selectWakeable` 只认 `queued`）；
2. 批准 → 任务重新 `queued`，下一轮 worker 正常领取并执行，回执照常送出；
3. 拒绝 → 任务 `paused`（按 docs/11 状态机，不自动取消），worker 不执行；
4. 未挂载 ③ 审批时 **fail-closed**：R2/R3 不执行，并给出可见回执；
5. 重复点击 / 已答卡片不重复恢复；
6. R0/R1 行为、回执闭环、`/bind`、outbox 一律不变。

## 3. 设计决策

### I1 ⑤ 只加两个受控方法，不放开状态机白名单

`plugins/tasks/src/store.ts`（`TaskStore` 接口 + 实现）：

- `holdForApproval(input: { taskId: string; reason?: string }): Task`
  - SQL 条件更新 `WHERE id = ? AND status = 'queued'`；命中 0 行 → `TaskError('conflict')`，任务不存在 → `not-found`；
  - 事件 `task.waiting_approval`：`{ from: 'queued', to: 'waiting_approval', reason? }`；
  - 不写租约、不动 attempt。
- `resumeFromApproval(input: { taskId: string; approvalId: string; actorId?: string; now?: Date }): ResumeFromApprovalResult`
  - `ResumeFromApprovalResult = { resumed: boolean; task: Task | null; reason?: 'not-found' | 'not-waiting' }`；
  - SQL 条件更新 `WHERE id = ? AND status = 'waiting_approval'` → `queued`，同时 `lease_owner/lease_expires_at = NULL`、`next_attempt_at = now`（worker 下一 tick 即可领取）；
  - **不抛**「状态不对」：返回 `{ resumed: false, reason: 'not-waiting' }`，让重复点击是无害的；
  - 事件 `task.resumed`：`{ from: 'waiting_approval', to: 'queued', approvalId, actorId? }`；
  - attempt 不变（任务从未被领取，attempt 仍是 0）。

`plugins/tasks/src/model.ts`：事件类型 `task.waiting_approval` / `task.resumed` 已存在，无需新增。
`ALLOWED_TRANSITIONS` **不加** `waiting_approval → queued` 这条边，与 `wakeTask` 同例（受控例外，只经专用方法到达），并在注释里写明；`transition()` 的语义保持不变。

### I2 host 在创建后立即闸住（同一次 ingest 内完成）

`plugins/host/src/host.ts` 的 `ingest()`，`turn.action === 'task-created'` 分支：

1. 读任务；`riskLevel` 为 `R2` / `R3` 时：
   - `approvals === null` → `tasks.transition(taskId, { to: 'cancelled', summary: '未挂载审批模块，R2+ 任务拒绝执行（AR13）', reason: 'approval-unavailable' })`，再入队一条 `say` 说明；不执行；
   - 线程缺失（理论上不会发生，前台在无 thread 时不建任务）→ 同样 fail-closed 取消并说明；
   - 否则 `tasks.holdForApproval({ taskId, reason: 'risk:' + riskLevel })`，随后 `requestApproval({ level: riskLevel, summary: task.intent, taskId, correlationId: task.correlationId, threadId, chatId: result.thread.chatId, channelId: result.thread.channelId, impact: { taskId, taskRef } })`；
   - ack 文案改为 `收到，任务 <ref> 属于 <R2/R3> 风险，已发确认卡片，批准后开始执行。`（`dedupeKey` 仍是 `ack:<taskId>`）。
2. R0/R1：完全维持现状（`<ref> 已开始处理`）。

创建与 hold 之间没有 `await`（前台在 `task-created` 前同步返回），worker 的定时领取不可能插进来；`hold` 若仍失败（被别的路径领走）是显式 `conflict`，不静默。

### I3 审批结果落在端口层，对所有调用方生效

`plugins/gateway/src/approval.ts`：`ApprovalAnswerReport` 增两个可选字段 `taskId?: string`、`taskStatus?: string`（纯结构扩展，不改协议）。

`plugins/host/src/ports.ts` 的 `approvalAnswer.answer`：

1. `approvals === null` → 维持 `{ ok: false, code: NO_APPROVAL_REASON }`；
2. `answer()` 返回 `ok: false` → 原样返回，**不碰任务**（重复点击 / 过期 / nonce 已用）；
3. `ok: true` 时重新从 ③ 读正本 `approvals.get(approvalId)` 取 `taskId`（不信卡片 payload）：
   - `approved` → `tasks.resumeFromApproval({ taskId, approvalId, actorId })`；
   - `rejected` → `tasks.transition(taskId, { to: 'paused', reason: 'approval-rejected' })`（该边已允许），任务不在 `waiting_approval` 时吞掉 `TaskError` 并保持 `ok: true`（决定已生效，不能因任务状态让点击看起来失败）；
   - 返回 `{ ok, code, status, taskId, taskStatus }`。
4. 无 `taskId` 的审批（手工创建的审批）维持纯记录语义。

### I4 卡片回执沿用现有 patch，不新增消息类型

`plugins/host/src/host.ts` 已有的 `APPROVAL_UPDATE_TOPIC` patch 文案改为：
`approved → '已批准，任务继续执行'`，`rejected → '已拒绝，任务已暂停'`。不新增卡片类型、不新增 outbox topic。

### I5 边界（写进文档，不实现）

- 批准授权的是**整个任务**，不是某条命令；
- 恢复 = 重新排队后由 worker 重跑执行器（headless 一次性），**不能接着原 dsh 会话**；
- 拒绝 → `paused` 而不是 `cancelled`，owner 仍可后续控制/取消；
- R3 的「强确认」（二次确认）本片不做，仍是一次卡片点击；R3 快照前置检查沿用 worker 现有逻辑。

## 4. 文件与改动清单

| 文件 | 改动 |
| --- | --- |
| `plugins/tasks/src/store.ts` | `holdTaskRow` / `resumeTaskRow` 两条 prepared statement；`holdForApproval`、`resumeFromApproval`；接口与导出类型 |
| `plugins/tasks/src/model.ts` | 仅注释（受控例外说明） |
| `plugins/tasks/src/index.ts` | 导出 `ResumeFromApprovalResult` 等类型（若已 `export *` 则无需改） |
| `plugins/gateway/src/approval.ts` | `ApprovalAnswerReport` 增 `taskId?` / `taskStatus?` |
| `plugins/host/src/ports.ts` | `approvalAnswer.answer` 成功后恢复 / 暂停任务并回填 `taskId/taskStatus` |
| `plugins/host/src/host.ts` | ingest 风险闸 + ack 文案 + patch 文案 |
| `plugins/tasks/scripts/verify-tasks.mjs` | 新增 hold/resume 用例（约 6 例） |
| `plugins/host/scripts/verify-host.mjs` | 新增审批闸用例（约 5 例） |
| `AGENTS.md §4`、`tasks.md`、本文件 | Slice I 条目 |

**无数据库迁移**：`tasks.status` 已允许 `waiting_approval`，`task_events` 类型是文本列。

## 5. 验证

```bash
export PATH="$HOME/.nvm/versions/node/v24.11.0/bin:$PATH" && unset LD_LIBRARY_PATH
node plugins/tasks/scripts/verify-tasks.mjs
node plugins/host/scripts/verify-host.mjs
node scripts/verify-serve.mjs
node scripts/check-invariants.mjs
for p in tasks host gateway; do pnpm -C plugins/$p exec tsc -p tsconfig.json --noEmit; done
```

tasks 新用例：hold 后 `waiting_approval` + 事件；hold 非 queued 抛 `conflict`；worker 不领取 `waiting_approval`；resume 后 `queued` 且可被领取；二次 resume 返回 `resumed:false`；未知任务返回 `not-found`。

host 新用例：R2 建任务 → `waiting_approval` + outbox 有卡片 + ack 文案；批准 → `queued` → `runWorkerOnce` 执行成功 + 回执；拒绝 → `paused` 且不执行；二次点击不重复恢复；R1 不受影响；无 ③ 时 R2 被取消并带回执。

## 6. 边界

- 不做 R3 二次确认、不做「看详情」、不做按钮级角色授权（同 Slice G 边界）；
- 不在本片修 `tools.start/resume` 直接把任务置 `running` 却不带租约的既有怪异；
- 不自动取消被拒任务。

---

# Slice P Spec — 周报（已实施，2026-11-11）

## 1. 问题

`docs/05` G3 写的是「摘要 / 周报」，但切片 J/M/N/O 只交付了**日**报；M6/N6/O5 的边界都明确写着
「不做周报」。owner 于 2026-11-11 选定周报作为下一片。

## 2. 目标

- **每周一封**、**一条消息**，覆盖近 **7 天**：巡检（次数/状态/持续项）、任务（计数 + ≤5 条 bullet）、
  会话（计数 + ≤5 条 bullet）。
- **复用巡检每日闸**，不新增调度器、不新增表；默认**周一 09:00**（跟随 `DSH_WFXM_DIGEST_HOUR`）。
- 独立 dedupeKey `weekly-digest:<ISO 周>`（如 `2026-W46`），重启/重复 tick 不重发。
- **周报日不叠加日报**：周报成功发出时跳过当天的巡检/任务/会话日报；周报无内容或失败时回落到日报。
- `DSH_WFXM_DIGEST_HOUR=-1` 同时关闭所有日报与周报；`DSH_WFXM_WEEKLY_DIGEST_DAY=-1` 只关周报。

## 3. 设计决策

### P1 周报是既有每日闸的「周模式」，不是新调度器

`createInspectionPatrol.runOnce()` 已按 `at.getHours() >= digestHour` 每天闸一次。周报在同一闸内判断
`at.getDay() === weeklyDay`，用内存 `lastWeeklyAttempt` 记录已尝试的 ISO 周，避免每 15 分钟重算。
重启后内存丢失会重算一次，但 `dedupeKey` 由 outbox 兜底（与日报同一既有行为，文档写明）。

### P2 内容由属主各自渲染，组合根只拼接

- ⑦ 渲染自己的巡检段：新增 `formatInspectionWeek(digest)`（近 7 天 `summarize(..., {hours:168})` 的结果）。
- ⑤/① 复用现有纯函数，只加一个可选 `title`：`summarizeTaskDigest(..., {title:'任务（近 7 天）'})`、
  `summarizeConversationDigest(..., {window:{..., title:'会话（近 7 天）'}})`。**默认值不变**，日报输出零变化。
- `scripts/serve.mjs` 提供 `weeklySections({from,to})` 回调，返回 ⑤+① 两段文本；⑦ 负责加标题、拼巡检段、
  判断是否为空。这样 svcops 不 import 其他模块的类型，AR32/AR33 不破。

### P3 周报日取代日报

周报窗口（7 天）是日报（24h）的超集。周报成功发出时置 `lastDigestDay = day`，当天不再发巡检/任务/会话日报；
若周报回调为空或抛错导致没有可发内容，则不置位，当日照常走日报（优雅降级，不出现「周一什么都没有」）。

### P4 失败隔离

`weeklySections` 的异常只 `warn('weekly sections failed: …')`；巡检段仍可单独发出。投递失败仍沿用
`push()` 的 try/catch，不影响巡检与告警。

### P5 不做语义周报

周报保持**确定性、无模型**：一次 headless 调用只留给日语义摘要（Slice O）。周报不读消息正文，
不新增脱敏面，也不把 7 天正文送进模型。

## 4. 文件与改动清单

1. `plugins/tasks/src/digest.ts`
   - `TaskDigestWindow` 增 `title?: string`（默认 `任务日报 MM-DD`，保持现值）。
   - 头部改为 ``const head = `${window.title ?? `任务日报 ${stamp}`}：${parts.join(' · ')}` ``。
2. `plugins/gateway/src/digest.ts`
   - `ConversationDigestWindow` 增 `title?: string`（默认 `会话日报 MM-DD`）。
   - 头部改为 ``const head = `${input.window.title ?? `会话日报 ${stamp}`}：…` ``。
3. `plugins/svcops/src/patrol.ts`
   - 常量：`DEFAULT_WEEKLY_DIGEST_DAY = 1`、`WEEKLY_WINDOW_HOURS = 168`。
   - `PatrolConfig` 增 `weeklyDay: number`（-1 关闭；0=周日…6=周六）。
   - `readPatrolConfig` 解析 `DSH_WFXM_WEEKLY_DIGEST_DAY`（`-1..6`，非法回落 1 并告警）。
   - 新增导出 `isoWeekKey(at: Date): string`（本地日历的 ISO 周，`YYYY-Www`）。
   - 新增导出 `formatInspectionWeek(digest: InspectionDigest): string`：
     `巡检 N 次：正常 a / 警告 b / 失败 c / 跳过 d`，有持续项时追加 `持续项：…（≤3 条）`；
     `runs === 0` → `巡检：近 7 天没有记录。`
   - `InspectionPatrolOptions` 增 `weeklySections?: ({from,to}) => string | null | Promise<string | null>`。
   - `runOnce()` 每日闸内：
     - `weeklyDayToday = weeklyDay >= 0 && at.getDay() === weeklyDay`；
     - 首次尝试（`lastWeeklyAttempt !== week`）时 `summarize(store.listSince(from,to), {hours:168})`，
       `await weeklySections`（异常隔离），有内容则 push
       `{ text: ['[周报] <target> · MM-DD ~ MM-DD', 巡检段, 附加段].join('\n'), dedupeKey: 'weekly-digest:<week>' }`，
       `pushed` 追加 `weekly`，并置 `lastDigestDay = day`；
     - 周报未发出时仍走原有日报块（任务/会话/巡检日报）。
4. `scripts/serve.mjs`
   - 把现有 `conversationDigest` 的组装（`listThreads` + `listInbox` + `listTaskThreads` + `listTasks` →
     `summarizeConversationDigest` → 可选 `summarizeConversationSemantics`）抽成本地 helper
     `buildConversationDigest({from,to,title?,semantic})`。
   - `conversationDigest` 改为调用 helper（`semantic: true`，行为不变）。
   - 新增 `weeklySections`：`summarizeTaskDigest(..., {from,to,title:'任务（近 7 天）'})` +
     `buildConversationDigest({from,to,title:'会话（近 7 天）',semantic:false})`，两段非空拼接，全空返回 `null`。
5. 文档回写（实施后）：`tasks.md` Slice P、`AGENTS.md §4`、`docs/05` G3 行、`docs/16 §九·§12.9` 配置表、
   `docs/06 §六` 人工验证项。

## 5. 验证

```bash
export PATH="$HOME/.nvm/versions/node/v24.11.0/bin:$PATH" && unset LD_LIBRARY_PATH
node plugins/svcops/scripts/verify-patrol.mjs
node plugins/tasks/scripts/verify-digest.mjs
node plugins/gateway/scripts/verify-conversation-digest.mjs
node scripts/verify-serve.mjs
node scripts/check-invariants.mjs
for p in svcops tasks gateway; do node plugins/$p/node_modules/typescript/bin/tsc -p plugins/$p/tsconfig.json; done
```

- `verify-patrol` **18 → 23**：`isoWeekKey`（2026-11-11 → 2026-W46、2024-12-30 → 2025-W01、2026-01-01 → 2026-W01）；
  `formatInspectionWeek`（有/无持续项、零记录）；配置默认 1 / `-1` 关闭 / 非法值告警回落；
  周报日只发一封 `weekly-digest:<week>` 且**不发**日报三件套；周报段为空时回落到日报；非周报日不调用；
  未到 `digestHour` 不调用 `weeklySections`。
- `verify-digest` **11 → 12**：`title` 覆盖头部（`任务（近 7 天）：…`，无日期）；默认仍为 `任务日报 MM-DD`。
- `verify-conversation-digest` **16 → 17**：`title` 覆盖头部；默认不变。
- `verify-serve` 保持 12；回归 host 30 / feishu 47 / tasks 94 / digest 12 / orchestrator 40 / serve 12 / invariants 11。

## 6. 边界

- 周报窗口固定「近 7 天」（截至触发时刻），不做自然周对齐。
- 不按项目/人拆周报；语义周报不做；周报不调用模型、不读正文。
- 周报日跳过日报是**本片明确取舍**：一天一封周报代替三封日报；非周报日行为不变。
- 重启后同一周会重算一次（可能多一次巡检聚合，无模型调用），不重发由 outbox dedupeKey 保证。

## 7. 实施记录（2026-11-11）

- release `2026.11.11-10`：`prepare/verify` 8/8 → `switch` → `restart`，`active`、`NRestarts=0`；
  启动日志 `patrol every 15min, digest 9:00, weekly day 1`。
- 合成运行（loopback + `DSH_WFXM_WEEKLY_DIGEST_DAY=3` + `DIGEST_HOUR=0`）：`patrol cycle ok (pushed weekly)`，当日无日报三件套。
- 真机首个周一（2026-11-16）的观察项已登记 `docs/06 §六`；`isoWeekKey(2026-11-11)` 实测为 `2026-W46`（本文初稿手算 W45 有误，已改）。

---

# Slice Q Spec — 出站失败可见（已实施，2026-11-12）

## 1. 问题

`plugins/gateway/src/dispatcher.ts` 的重试阶梯为 1s → 5s → 30s → 2m → 10m，6 次耗尽后
`markOutboxFailed` 把行置 `failed` 并结束。此前这条路径**没有任何日志或日报提示**：host 的 pump 只在
`pump()` 整体 reject 时 `warn('pump error: …')`，正常返回的 `DispatchReport{retried,failed}` 被丢弃。
飞书故障期间，消息会静默丢，owner 无从得知。

## 2. 目标

- `failed` 与「重试积压」在**日志**与**巡检日报/周报**里各可见一次。
- **不改投递语义**：重试阶梯、attempt 上限、`sent/failed` 判定、`onSent` 回执闭环全部不变。
- **不新增消息类型/表/调度器**；不自动重投 `failed`（`outbox_retry` 仍人工触发）。
- 出站行只给计数与最老积压年龄，**不列消息正文**；日志只记 id/topic/计数。

## 3. 设计决策

### Q1 统计归 ①，渲染归属主

`outbox` 由 ① 拥有（AR32/AR33），因此只读统计放在 `GatewayStore.outboxHealth({since,now})`：
`failed`（窗口内创建）、`pending`（全部）、`retrying`（`attempts > 0`）、`oldestPendingAgeMs`（无积压为 `null`）。
⑦ 只拿到一行文本，不 import ① 的类型；格式化由组合根完成。

### Q2 分级日志放在 dispatcher，而不是 pump

pump 每秒跑一次，若在 pump 汇总「retried>0」会每个 tick 重复刷屏；dispatcher 按**每次失败**记录一次，
天然对齐重试阶梯。重试 → `warn`，耗尽 → `error`。host 把自身 logger 注入 dispatcher；若 host logger 没有
`error` 则降级到 `warn`，避免日志被吞。serve 的 host logger 增 `error` → `host:error`。

### Q3 日报/周报共用一行，异常隔离

`InspectionPatrolOptions.outboxDigest?: ({from,to}) => string | null`：
- 日报：`formatInspectionDigest(...)` 之后追加；
- 周报：`weeklySections` 附加段之后追加；
- 抛错只 `warn('outbox digest failed: …')`，巡检/任务/会话正文不受影响。

## 4. 文件与改动清单

1. `plugins/gateway/src/store.ts`：`OutboxHealthInput` / `OutboxHealth`、`outboxHealth` 与 5 条只读 SQL；导出类型。
2. `plugins/gateway/src/dispatcher.ts`：`logger?{warn,error}`；`recordFailure` 统一两处失败路径（transport 抛错、缺少 `external_msg_id`）。
3. `plugins/host/src/host.ts`：logger 类型增 `error?`；构造 dispatcher 时注入映射后的 logger。
4. `plugins/svcops/src/patrol.ts`：`outboxDigest` + `readOutboxLine`；日报/周报拼接。
5. `scripts/serve.mjs`：`outboxDigest` → `出站：失败 N · 积压 M`（`retrying>0` 时附 `（重试 K）`）；host logger 增 `error`。
6. 文档回写：`tasks.md` Slice Q、`AGENTS.md §4`、`docs/05` G3、`docs/16 §九·§12.12`、`docs/06 §六`。

## 5. 验证

- `verify-gateway` **108 → 111**：窗口内 failed 过滤/积压/retrying/最老年龄；空队列零值与 `null`；
  dispatcher warn/error 级别、id、payload 不入日志。
- `verify-host` **30 → 31**：失败 transport 经 host logger 以 `warn` 出现，且不产生 `error`。
- `verify-patrol` **23 → 26**：日报行与窗口、异常隔离、周报行。
- 回归：feishu 47 / orchestrator 40 / tasks 94 / svcops 15 / serve 12 / invariants 11；gateway/svcops/host `tsc` 全绿。

## 6. 边界

- `failed` 计数按**行创建时间**落在窗口内，不是「失败发生时间」；失败时没有独立时间戳，避免为此加列/迁移。
- 积压 = 当前 `pending` 总数（含尚未首投的新行）；`retrying` 单独给出，便于区分「排队」与「打不通」。
- 不自动重投；不做告警升级（是否把 `failed>0` 变成即时告警留给后续片）。
- 出站行不区分 topic/消息，避免把正文或业务细节带进日报。

## 7. 实施记录（2026-11-12）

- release `2026.11.12-1`：`prepare/verify` 8/8 → `switch` → `restart`，`active`、`NRestarts=0`。
- 生产快照：`outboxHealth` 近 24h = `失败 0 · 积压 0`；当日日报 key 已由 `2026.11.11-10` 发出并被 outbox 去重，
  新行在次日 09:00 的日报可见；真实 `failed` 演练项已登记 `docs/06 §六`。

---

# Slice R Spec — 长任务可见（已实施，2026-11-12）

## 1. 问题

任务一旦离开 `queued` 进入 `running`，飞书侧就没有任何新消息：⑤ 的 `dsh` 调用是**整段完成**、没有流式进度，
① 也只在任务结束写 `receipt` 后才出站。当前唯一的长任务反馈是创建时的即时 ack（`ack:<taskId>`）。
一个跑 5–10 分钟的任务看起来和卡死没有区别；owner 只能去翻日志或数据库。

## 2. 目标

- `running` 任务超过 **2 分钟 / 10 分钟**各发一条「仍在运行」提醒；同一任务每个里程碑只发一次。
- 超过 **15 分钟没有新事件**再发一条「可能卡住」提示；收到新事件后该提示可重新触发一次。
- 提醒只发到该任务**当前可寻址的 live 线程**；无线程 / 线程不在 ① `threads` 里则跳过，不报错。
- **不改状态机、不自动暂停、不新增调度器/表**；复用 host pump 与 outbox `dedupeKey`。
- 阈值全部可通过环境变量调整，默认保守；关闭开关可完全停用。

## 3. 设计决策

### R1 ⑤ 提供只读快照，① 负责公告

沿用 receipt-relay 的分层（AR32/AR33）：`plugins/gateway/src/task-progress.ts` 只依赖一个端口，
host 在组合根里用 ⑤ 的 store 实现端口；① 不读 ⑤ 的表。

- `TaskStore` 新增只读 `latestEvent(taskId): TaskEvent | null`（`ORDER BY seq DESC LIMIT 1`），
  避免每 tick 把整段事件历史读进内存；`listTasks({status:'running'})` 与
  `listTaskThreads({taskId, liveOnly:true})` 复用现有 API。
- 端口返回：
  ```ts
  interface RunningTaskSnapshot {
    taskId: string
    taskRef: string | null
    intent: string
    startedAt: string | null
    lastEventAt: string | null
    lastEventSeq: number | null
    /** default_owner 优先、其次最新 anchor；调用方按顺序取第一个可寻址线程。 */
    threadIds: string[]
  }
  ```
- 线程可寻址的判定与 receipt-relay 一致：`gateway.getThread(threadId) !== null`。

### R2 里程碑取「当前已达的最高一档」，而不是补发全部

每个 tick 对每个 `running` 任务计算 `elapsed = now - startedAt`：

- 取 `milestonesMs` 中 `<= elapsed` 的**最大一档**；该档 `dedupeKey = task-progress:<taskId>:<milestoneMs>`。
- 进程停机后恢复（如 20 分钟后首个 tick）只发 10 分钟这一条，不把 2 分钟和 10 分钟两条同时砸出来。
- 文案：`任务 <ref> 仍在运行（已运行 N 分钟）。目标：<intent 前 80 字>`。
- `stallMs`（默认 15 分钟）按**最后事件时间**计算：`lastEventAt` 早于阈值且任务仍 `running` 时，
  发 `任务 <ref> 仍在运行，但已 N 分钟没有新事件，可能卡住；不会自动停止，可继续等待或人工处理。`
  `dedupeKey = task-progress:<taskId>:stall:<lastEventSeq>`，新事件带来新 seq 后允许再提醒一次。
- 里程碑与 stall 相互独立，各自去重；同一 tick 最多各一条。
- 无 `startedAt`（理论上不会发生）的任务跳过；已完成 / 已暂停任务不会被端口返回。

### R3 去重查询前置，报告不虚增

- `GatewayStore` 新增只读 `findOutboxByDedupe(dedupeKey): OutboxItem | null`，复用现有
  `selectOutboxByDedupe`。relay 在入队前先查：已存在则 `skippedDuplicate += 1` 并跳过，
  避免每秒重复写库、也让 `enqueued` 只统计真正新增的行。
- 唯一索引 `ux_outbox_dedupe` 仍是最终保证；先查后插只是省写，不改变幂等语义。
- `TASK_PROGRESS_TOPIC = 'task.progress'`；payload 为
  `{ kind:'task_progress', taskId, taskRef, elapsedMs, milestoneMs? , stall?:true, text }`，
  飞书 transport 走 `outboundText`（`text`）+ `threadId → resolveChatId` 的既有路径，**适配器零改动**。

### R4 host pump 顺序：receipt → progress → dispatch

`pump()` 依次执行 `receiptRelay.pump()`、`progressRelay.pump()`、`dispatcher.runOnce()`，
使本 tick 新入队的提醒当轮即可投递。`HostPumpReport` 增加
`progress: { scanned, enqueued, skippedNoThread, skippedDuplicate } | null`；
`progress: null` 表示显式关闭（路由-only host 或 env 关闭）。

### R5 配置默认值与开关（`scripts/lib/startup.mjs`）

- `DSH_WFXM_TASK_PROGRESS`（flag，默认开；`0/false/off/no` 关闭）→ `progress: null`。
- `DSH_WFXM_TASK_MILESTONES`（分钟，逗号分隔，默认 `2,10`）→ 解析为升序去重毫秒数组，
  每项 1–1440，非法值进入 `problems` 并启动失败（不猜）。
- `DSH_WFXM_TASK_STALL_MINUTES`（默认 `15`，`0` 关闭 stall，范围 0–1440）。
- `serve.mjs` 把三者映射到 `createWfxmHost({ progress: … })`，并在 `modules` 启动日志里带
  `{ progress: { milestonesMin, stallMin } | 'off' }`。

## 4. 文件与改动清单

1. `plugins/tasks/src/store.ts`：`TaskStore.latestEvent(taskId)` + `latestEventStmt`。
2. `plugins/gateway/src/store.ts`：`GatewayStore.findOutboxByDedupe`（复用 `selectOutboxByDedupe`）。
3. 新增 `plugins/gateway/src/task-progress.ts`：`TASK_PROGRESS_TOPIC`、`RunningTaskSnapshot`、
   `TaskProgressPort`、`createTaskProgressRelay`、`TaskProgressReport`；默认 2/10 分钟、15 分钟 stall、limit 50。
4. `plugins/gateway/src/index.ts`：导出上述符号。
5. `plugins/host/src/host.ts`：`HostProgressOptions` / `progress?: … | null`（默认启用）；
   host 内实现 `TaskProgressPort` 适配器；pump 顺序与 `HostPumpReport.progress`。
6. `scripts/lib/startup.mjs`：三个 env 的解析与校验（含分钟列表小工具）。
7. `scripts/serve.mjs`：映射 `progress` 并补启动日志。
8. `plugins/gateway/scripts/verify-gateway.mjs`、`plugins/host/scripts/verify-host.mjs`：用例见 §5。
9. 文档回写：`tasks.md` Slice R、`AGENTS.md §4`、`docs/05` A5/V5、`docs/16 §九/§12.13`、`docs/06 §六`。

## 5. 验证

- `verify-gateway` **111 → 115**（新增 4 例）：
  1. 2 分钟与 10 分钟各只入队 1 行；重复 pump 不新增（`skippedDuplicate` 增长）。
  2. 停机恢复后直接跨到 10 分钟：只发 10 分钟一档。
  3. stall：15 分钟无新事件发 1 条；同 seq 重复 pump 不重发；seq 变化后可再发一次。
  4. 无 live 线程 / 线程不在 ① `threads`：`skippedNoThread`，0 行；已完成任务不扫描。
- `verify-host` **31 → 34**（新增 3 例）：
  1. 运行中任务 + 已绑定线程：一次 `pump()` 入队并由 transport 发出 `task.progress`；再次 `pump()` 不新增。
  2. 任务在 2 分钟前完成：`pump()` 无 `task.progress`、transport 无该 topic。
  3. 运行中任务无 live 线程：`progress.skippedNoThread=1`、0 行、不抛错。
- `tsc`：`plugins/gateway`、`plugins/host`；回归：gateway / host / feishu 47 / tasks 94 / orchestrator 40 /
  svcops 15 / patrol 26 / serve 12 / invariants 11。
- 发布 `2026.11.12-2` 后真机：创建一个必然超过 2 分钟的任务，确认第 2 分钟收到一条
  `task.progress` 文本；`outbox` 中同 `dedupe_key` 只有 1 行；任务完成后不再有提醒。

## 6. 边界

- 不做真实进度百分比：executor 没有流式输出，任何「进度」都只能是时间推断，文案不承诺具体阶段。
- 不暂停、不重试、不改任务状态；stall 只是提示，任务继续按原 lease/超时策略运行。
- 只覆盖 `running`；`waiting_approval` / `waiting_input` 的等待已有卡片与回执语义，本片不重复提醒。
- 提醒发到任务线程而非私聊：没有线程的任务**宁可不发**，也不猜一个 open_id。
- 里程碑按「最高已达档」发送，极端停机场景会少发低档提醒；这是有意的降噪取舍。

## 7. 实施记录（2026-11-12）

- 默认值与 env 命名按 §7「需要确认」获批原样落地：里程碑 `2/10` 分钟、stall `15` 分钟、limit `50`。
- release `2026.11.12-2`：`prepare/verify` 8/8 → `switch` → `restart`，`active`、`NRestarts=0`；
  启动日志 `modules {"foreground":"orchestrator","runner":"sdk","progress":{"milestonesMin":[2,10],"stallMin":15}}`。
- `verify-gateway` **111 → 115**、`verify-host` **31 → 34**；回归 feishu 47 / orchestrator 40 / tasks 94 / svcops 15 /
  patrol 26 / serve 12 / digest 12 / conversation-digest 17 / invariants OK；gateway/host `tsc` 全绿。
- 生产快照：当前无 `running` 任务，`task.progress` 行数为 0（符合预期）；真机 >2 分钟任务提醒已登记 `docs/06 §六` 待 owner 触发。
- 实现中的取舍：相同 tick 内 stall 与 10 分钟里程碑可各发一条（语义不同）；重启跨档只发最高档；`enqueued` 只统计真正新增行。

---

# Slice S Spec — 巡检快问扩展（已实施，2026-11-12）

## 1. 问题

切片 E 的只读快问只覆盖「磁盘/内存/负载」和「同线程任务进度」。问「demo 服务在跑吗」「8080 端口通吗」
「最近 5 分钟有错误日志吗」仍要跑一次模型决策（~1s），模型还可能把它判成任务、产生回执。
⑦ 已有这些只读探针（`systemctl status` / `ss` / `journalctl -p err`），只是没接进前台。

## 2. 目标

- 显式点名目标时**毫秒级直答**：`<unit>.service` / `dsh-wfxm-managed-*` / `<name> 服务`、数字端口、错误日志条数。
- 只读、不建任务、不调模型；任何探针缺失/抛错/读不到 → **落回模型**，不猜。
- 不新增表/调度器/配置项；不改 ⑦ 的既有探针实现。

## 3. 设计决策

### S1 匹配仍然保守

沿用 E1 的 ≤40 字 / 单句 / 询问词 / 无动作词；新增：
- 日志：必须命中「错误日志 / 报错日志 / 日志…错误 / 错误…日志」，且不含「今天/昨天/本周/上周/7 天」这类无法用短探针忠实回答的窗口；
- 端口：必须含「端口 / port」且能解析出 1–65535 的数字；
- unit：见 S2；没有目标（如「看看服务状态」）一律返回 `null`。

### S2 unit 只认三种确定性写法

1. 完整 `*.service`；
2. `dsh-wfxm-managed-*`（自动补 `.service`）；
3. `<英文名> 服务` → `dsh-wfxm-managed-<name>.service`（与风险层 `managedUnitFor` 同一约定）。

不做模糊匹配、不解析中文服务名；短名映射也明确落在我方托管前缀下，避免误读系统 unit。
⑦ 的 `systemd.status` 本身只接受托管前缀，因此非托管 unit 会 `not-allowed` → 落回模型（不越权读）。

### S3 探针是可选的 `QuickChecks`

`createQuickAnswer({ tasks, probe, checks })`，`checks` 三个方法均可选：
`unitStatus(unit)`、`listeningPorts()`、`logErrors(minutes)`。缺方法、抛错、返回 `null`/`unknown` → 返回 `null`；
端口只在 `ss` **成功读取**后才回答「没有监听」，读不到不冒充关闭。

### S4 输出一行、可审计

- `服务 <unit>：运行中（active）。` / `未运行 / 启动中 / 停止中 / 失败`；
- `端口 8080：正在监听。` / `端口 9090：没有监听。`；
- `最近 N 分钟错误日志 K 条（journalctl -p err）。`（K=0 时说「没有错误日志」）；N 默认 15，可由问题里的「N 分钟」覆盖。

### S5 接线

`serve.mjs` / `dev-web.mjs` / `e2e-smoke.mjs` 组装 `checks`：`createSystemdAdapter().status`、
`probeListeningPorts(spawnRunner)`、`probeLogErrors(spawnRunner, minutes)`。生产日志窗口沿用
`readInspectionConfig(process.env).thresholds.logWindowMinutes`。⑦ 与 ① 代码零改动。

## 4. 文件与改动清单

1. `plugins/orchestrator/src/quick-answer.ts`：`QuickRequest`/`parseQuickRequest`、`QuickChecks`、
   `formatUnitStatus` / `formatPortStatus` / `formatLogErrors`、`createQuickAnswer` 分派。
2. `plugins/orchestrator/src/foreground.ts`：`checks?` 选项并透传。
3. `plugins/orchestrator/src/index.ts`：导出新类型与函数。
4. `scripts/serve.mjs`、`scripts/dev-web.mjs`、`scripts/e2e-smoke.mjs`：注入三个只读探针。
5. `plugins/orchestrator/scripts/verify-orchestrator.mjs`：新增 6 例（40 → 46）。

## 5. 验证

- `verify-orchestrator` **40 → 46**：显式 managed unit、短名映射、端口监听/未监听、日志窗口透传、
  无 checks 落回模型、匹配保守性（无目标/今天窗口/动作词）。
- 回归：host 34 / gateway 115 / svcops 15 / inspection 27 / patrol 26 / serve 12 / invariants OK。
- 真实探针冒烟（本机）：`看看 22 端口通吗` → `端口 22：正在监听。`；
  `最近 15 分钟错误日志多少条` → `最近 15 分钟没有错误日志（journalctl -p err）。`。

## 6. 边界

- 只答托管 unit；`dsh-wfxm.service` 等非托管 unit 因 ⑦ 的 `not-allowed` 落回模型（不扩大读权限）。
- 只答数字端口与错误日志**条数**，不答日志正文、不答「今天/昨天/一周」窗口。
- 不做自然语言同义词扩展；`demo 服务` 中的 `demo` 按托管约定映射。
- 直答不改变线程/任务状态，也不产生回执以外的副作用。

## 7. 实施记录（2026-11-12）

- release `2026.11.12-3`：`prepare/verify` 8/8 → `switch` → `restart`，`active`、`NRestarts=0`；
  启动日志仍为 `modules {"foreground":"orchestrator","runner":"sdk","progress":…}`。
- `verify-orchestrator` **40 → 46**；真实探针冒烟通过（端口与日志），unit 路径由单测桩覆盖
  （本机当前没有 `dsh-wfxm-managed-*` fixture，`status` 的 not-found 会按设计落回模型）。
- 已安装 release 冒烟：`看看 22 端口通吗` → `端口 22：正在监听。`；
  `最近 15 分钟错误日志多少条` → `最近 15 分钟没有错误日志（journalctl -p err）。`
- 未新增配置项；`DSH_WFXM_INSPECT_THRESHOLDS` 的 `logWindowMinutes` 仅作为默认日志窗口。

---

# Slice T Spec — 运维加固（已实施，2026-11-12）

## 1. 问题

备份脚本只能人工触发，归档只增不减；日志没有上限；主机侧安装完没有定时任务。「有备份脚本」
不等于「每天真的有备份」，归档无限增长也会吃满 `/var/backups`。

## 2. 目标

- 每日 03:30（±15 分钟随机）由 systemd timer 触发一次备份，`Persistent=true` 补跑错过的日期。
- 备份成功后按 `--keep N` 轮转，默认保留 **7** 份；`0` / `--no-prune` 表示不清理。
- journald 上限落到 500M / 单文件 50M / 30 天，安装即可生效。
- 安装脚本幂等：只 `enable` timer，不 `--now`（安装不应立刻压一次备份）。

## 3. 设计决策

### T1 保留策略只认自己的命名

- `--keep N`，缺省取 `DSH_WFXM_BACKUP_KEEP`，再缺省 `7`；只接受非负整数，非法值**显式失败**
  （不猜、不落默认值）。
- 只匹配 `^dsh-wfxm-\d{8}T\d{6}Z\.tar\.gz$` 及其 `.sha256`；`notes.txt`、`dsh-wfxm-latest.tar.gz`、
  其他来源的归档一律不动。
- 按固定宽度 tag 倒序排列，保留最新 N 份；删除归档时连同 sidecar 一起删。
- `--keep 0` 与 `--no-prune` 等价于关闭清理；日志区分 `prune: kept N, removed M (keep=K)` 与
  `prune: skipped (--no-prune)`。
- 清理发生在备份成功之后；失败路径不会先删旧归档。

### T2 定时备份是独立 oneshot，不与 agent 共进程

- `dsh-wfxm-backup.service`：`Type=oneshot`、`User/Group=dshwfxm`、同一个 `EnvironmentFile`、
  `ExecStart=/usr/bin/node /opt/dsh-wfxm/current/scripts/backup.mjs`。
- 加固沿用 agent unit：`ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp=yes`、
  `NoNewPrivileges=yes`、`CapabilityBoundingSet=`；`ReadWritePaths` 仅数据与备份目录。
- `dsh-wfxm-backup.timer`：`OnCalendar=*-*-* 03:30:00`、`RandomizedDelaySec=15m`、
  `Persistent=true`、`WantedBy=timers.target`。

### T3 日志与安装

- `deploy/journald/10-dsh-wfxm.conf`：`SystemMaxUse=500M`、`SystemMaxFileSize=50M`、
  `MaxRetentionSec=30day`。
- `install.sh` 安装两个 unit 与 drop-in；journald 配置**内容变化时**才重启
  `systemd-journald`，避免每次安装清空日志缓冲；只 `systemctl enable dsh-wfxm-backup.timer`。
- env 模板新增 `DSH_WFXM_BACKUP_DIR=/var/backups/dsh-wfxm`、`DSH_WFXM_BACKUP_KEEP=7`。

## 4. 文件与改动清单

1. `scripts/backup.mjs`：`--keep` / `DSH_WFXM_BACKUP_KEEP` / `--no-prune`、`prune()`、启动日志。
2. 新增 `deploy/systemd/dsh-wfxm-backup.service`、`deploy/systemd/dsh-wfxm-backup.timer`。
3. 新增 `deploy/journald/10-dsh-wfxm.conf`。
4. `deploy/install.sh`：安装 timer/unit/drop-in、按内容重启 journald、`enable` timer、提示手动启动。
5. `deploy/systemd/dsh-wfxm.env.example`：两个备份配置项。
6. `scripts/verify-backup.mjs`、`scripts/verify-deploy.mjs`：用例见 §5。

## 5. 验证

- `verify-backup` **6 → 9**（新增 3 例）：
  1. 预置旧归档 + `--keep 2`：只留最新两份，旧归档与 sidecar 删除，非匹配文件不动。
  2. `--keep 0`：不删除任何归档（3 份都在）。
  3. 非法 `--keep two`：退出码 1，不写新归档。
- `verify-deploy` **7 → 11**（新增 4 例）：backup unit 指令、timer + journald 键、install.sh 引用与
  只 enable、`systemd-analyze verify`（unit）+ `cat-config`（journald drop-in）。
- 回归：`verify-serve` 12、`check-invariants` OK。
- 生产：release `2026.11.12-5` → 安装 → 手动 `systemctl start dsh-wfxm-backup.service`，
  `Result=success`、新归档 + sidecar、日志出现 `prune: kept 1, removed 0 (keep=7)`；
  timer `active`，下次 03:30 左右。

## 6. 边界

- 不做 7 日/4 周/12 月分层保留；只有「最近 N 份」。
- 不自动上传异地；restic 仍按 `--restic-repo` / `DSH_WFXM_RESTIC_REPO` 显式配置。
- 不改备份内容、不改还原演练、不引入新表/新依赖。
- 安装不触发备份；首次备份由 timer 或人工 `systemctl start` 决定。

## 7. 实施记录（2026-11-12）

- `backup.mjs` 新增保留策略；`--keep 0`/`--no-prune` 关闭清理，日志明确 `kept/removed/keep`。
- 新增 backup oneshot + daily timer + journald drop-in；`install.sh` 幂等安装并只 `enable` timer。
- `verify-backup` **6 → 9**、`verify-deploy` **7 → 11**；`verify-serve` 12、`invariants` OK。
- release `2026.11.12-4` 已准备/校验；因 backup unit 的 `Documentation` 含中文路径被 systemd 判为
  `Invalid URL`，改为 ASCII 的 `docs/README.md` 后重建为 `2026.11.12-5`，`prepare/verify` 8/8 → `switch`。
- 生产真机：`Result=success`、`ExecMainStatus=0`；归档 `dsh-wfxm-20261112T031000Z.tar.gz`（33549 B）
  + sidecar；journal `prune: kept 1, removed 0 (keep=7)`；`list-timers` 次日 03:43（03:30 + 随机延迟）；
  `/var/backups/dsh-wfxm/ops-pre-*.sqlite` 等非匹配文件未被清理。

---

# Slice U Spec — B4-b 工作区隔离 Phase 1（2026-11-12）

## 1. 问题

B4-b 的字段设计（11 §十四 / 15 §十）早已批准，但代码里没有任何 `isolation_*` 列；所有任务都在
`DSH_WFXM_WORKDIR` 一个目录里跑，两个任务改同一文件会互相覆盖，项目登记里的 `root_path` 也没有
被执行器使用。这是 V1「多项目并行不打架」的核心缺口。

## 2. 目标（Phase 1）

- 任务按项目解析工作目录：有 `projectId` 且项目已登记 → 用项目 `root_path`；否则沿用旧共享目录。
- git 干净仓库 + 开关打开 → 一任务一 worktree、一任务一分支，`prepare_cmd` 只跑一次；
  非 git / 不干净 / 根目录不是仓库根 → 明确降级 serial。
- worktree 失败（创建、prepare、目录丢失）**显式失败**，绝不静默回落到共享 workspace。
- 默认关闭（`DSH_WFXM_WORKTREE_ISOLATION` 缺省 `false`），关闭时行为与 Slice T 完全一致。

## 3. 设计决策

### U1 字段与单写者

- `tasks` v6 新增 7 列：`isolation`、`worktree_path`、`base_commit`、`branch`、`merge_state`、
  `prepare_state`、`prepared_at`；唯一索引 `worktree_path`，普通索引 `(isolation, merge_state)`。
- 只有 ⑤ 的 `setIsolation()` 写这些列；`worktree` 缺 path/base/branch 任一 → `invalid-task`。
- `projects` v3 新增 4 列：`vcs`、`prepare_cmd`、`worktree_root`、`merge_mode`；v3 升级时对已有
  项目按 `<root>/.git` 回填 `vcs=git`。登记时也自动识别，显式传入优先。

### U2 判定与创建（`plugins/tasks/src/isolation.ts`）

- 复用：任务已有 `worktree_path` 且目录存在 → 直接复用；`prepare_state=failed` 或目录丢失 → 报错，
  不重建（避免 base_commit 漂移）。
- 判定：`vcs=git` → `rev-parse --is-inside-work-tree`、`--show-toplevel` 必须等于项目根、
  `git status --porcelain --untracked-files=no` 为空、`HEAD` 可解析；任一不满足 → serial。
- 创建：`git worktree add -b wfxm/<task_ref> <root>/.agents/worktrees/<task_ref> <base>`；
  `worktree_root` 可覆盖，但必须仍在项目根内。
- prepare：`/bin/bash -lc <prepare_cmd>`，默认超时 10 分钟；失败 → `prepare_state=failed` 并抛错；
  成功 → `done` + `prepared_at`。中断后重启视为失败，不重跑。
- 执行器：`workdirResolver` 允许返回 Promise；解析失败 → 任务 failed（`unknown`/`not_found`）。
- 验证器：worker 结算前重读任务，`cwd` 跟随 worktree，断言不再看项目根。

### U3 接线与开关

- `serve.mjs` 注入 resolver：按 `task.projectId` 读项目；`config.worktreeIsolation` 为 false 时
  不传 resolver，完全保持旧行为。
- `parseServeConfig` 新增 `DSH_WFXM_WORKTREE_ISOLATION`（`readFlag`，默认 false）。
- env 模板以注释形式给出开关，安装默认不打开。

## 4. 文件与改动清单

1. `plugins/tasks/src/model.ts` / `store.ts`：v6 迁移、Task 字段、`setIsolation()`。
2. `plugins/knowledge/src/store.ts`：v3 迁移、Project 字段、`upsertProject` 扩展与 vcs 回填。
3. 新增 `plugins/tasks/src/isolation.ts`（判定/创建/prepare 一次/降级规则）。
4. `plugins/executor/src/executor.ts`：异步 `workdirResolver`。
5. `plugins/tasks/src/worker.ts`：验证 cwd 跟随 worktree。
6. `scripts/serve.mjs` / `scripts/lib/startup.mjs`：按项目解析 + 默认关闭的开关。
7. `scripts/verify-serve.mjs`、`verify-tasks.mjs`、`verify-knowledge.mjs`、`verify-executor.mjs`：
   迁移版本与开关；新增 `plugins/tasks/scripts/verify-isolation.mjs` 10 例。

## 5. 验证

- `verify-isolation`（新增）**10/10**：非 git → serial；git → worktree + 分支；同仓库两任务互不污染；
  脏工作区 → serial；prepare 只跑一次；prepare 失败；目录丢失不重建；worktreeRoot 越界；无项目回落；
  项目 vcs 自动识别与 `prepareCmd` 更新。
- `verify-tasks` 94、`verify-knowledge` 45、`verify-executor` 19、`verify-serve` 12、`verify-host` 34。
- `check-invariants` OK（AR32/AR33：⑤ 不写 ⑥ 表，⑥ 不含任务 SQL）。

## 6. 边界（Phase 2 再做）

- `resource_locks` 非文件资源锁、merge/cleanup/prune、磁盘水位、worktree 保留期清理。
- 自动合并 / PR；`merge_state` 只落 `none`，分支留给人工。
- 项目管理 UI / 登记命令；生产当前 `projects` 为空，因此即使打开开关也不会创建 worktree。
- 工具层不限制跨 worktree 读取；`bash` 读取仍受宿主沙箱约束。

## 7. 实施记录（2026-11-12，release `2026.11.12-6`）

- tasks v6 / projects v3 迁移完成；`setIsolation` 是唯一写入口。
- `isolation.ts` 已实现判定、worktree 创建、prepare 一次、失败不回落；executor 支持异步 resolver。
- serve 按 `projectId` 取项目根并注入 resolver；`DSH_WFXM_WORKTREE_ISOLATION` 默认关闭。
- 新增 `verify-isolation` 10/10；回归见 §5；`invariants` OK。
- 生产：迁移随 release 重启执行；`projects` 为空，开关保持关闭，任务行为不变；验证方式为临时数据
  目录 + 真实 git 仓库（`verify-isolation`），不在生产库造任务。

---

# Slice V Spec — B4-b 合并与清理 Phase 2（2026-11-12）

## 1. 问题

Phase 1 能建 worktree，但没有收尾：分支永远留在仓库、worktree 目录永不删除、没有合并入口，
`merge_state` 永远停在 `none`。任务「成功」后无人知道分支是否落地，磁盘只增不减。11 §14.4 /
15 §10.5 已给出合并串行、冲突不自动解决、失败先保留再清理的语义，代码尚未实现。

## 2. 目标（Phase 2 最小闭环）

- 提供**手动合并**入口：把 `wfxm/<task_ref>` 合入仓库当前分支；同仓库串行；成功才 `merged`；
  冲突落 `conflict` 且不留下半合并状态。
- 提供**幂等 release**：显式删除 worktree（合并成功时删已合并分支），重复调用无副作用。
- 提供**保留期 prune**：终态 worktree 超过保留期（默认 7 天）才删目录；冲突中 / 合并中不删。
- 延续 Phase 1：不自动合并、不做 PR、不解决冲突、不动非 git 工作区、不引入 `resource_locks`。
- **冲突语义（owner 2026-11-12 确认）**：任务此时已是终态 `succeeded`，不改回 `waiting_input`；
  用 `merge_state=conflict` + `task.merge` 事件 + CLI 退出码 2 表达「等人处理」，保持终态不变量。

## 3. 设计决策

### V1 状态机收紧（`model.ts` / `store.ts`）

- 新增 `assertMergeTransition(from, to)`，白名单按 15 §10.5；`setIsolation()` 内校验，非法 →
  `invalid-task`。
- `merge_state !== 'none'` 但 `isolation !== 'worktree'` → `invalid-task`（与 prepare 同规则）。
- `TaskEventType` 增 `task.merge`（payload：`{ state, branch, targetBranch, commit?, conflictPaths? }`）；
  `task_events.type` 无 CHECK 约束，**不需要迁移**。

### V2 合并（新增 `plugins/tasks/src/merge.ts`）

`createIsolationService({ tasks, run?, gitTimeoutMs?, now?, logger? })` 暴露
`merge` / `release` / `prune` / `status`；`run` 与 Phase 1 的 `CommandRunner` 同构（可注入）。

1. **前置**：任务存在、`isolation='worktree'`、三件套齐全；`status='succeeded'`；
   `merge_state ∈ {none, conflict}`；项目 `vcs='git'` 且 `rootPath` 是仓库根；目标分支默认取
   `git symbolic-ref --short HEAD`，不得等于任务分支。
2. **串行**：进程内按仓库排队 + `<git-common-dir>/wfxm-merge.lock` 独占文件（写入 pid 与时间；
   pid 不存在或超 10 分钟视为陈旧），30s 拿不到 → `conflict`（"merge already running"）；
   正常/异常都删除锁文件。
3. **干净检查**：主仓库 `git status --porcelain --untracked-files=no` 必须为空；
   worktree `git status --porcelain` 必须为空（未提交不合并，避免 cleanup 丢改动）。
4. **分支存在**：`rev-parse --verify refs/heads/<branch>`；缺失 → `not-found`，不重建。
5. 先写 `merge_state='pending'`，再 `git merge --no-ff --no-edit <branch> -m "merge <taskRef>: <intent≤72>"`；
   合并提交与 worker 提交共用显式身份 `-c user.name=dsh-wfxm -c user.email=dsh-wfxm@localhost`，
   不依赖服务用户的 git config（2026-11-27 生产无身份导致合并失败）。
6. **成功**：`merged` + `task.merge` 事件；随后 `worktree remove --force` + `branch -d`
   （删除失败仅告警、保留分支）；`--no-cleanup` 时只到 `merged`。
7. **冲突**（存在 unmerged paths）：`git diff --name-only --diff-filter=U` 收集路径 →
   `git merge --abort` → `conflict` + 事件（含 paths）；**任务状态不变**；返回
   `{ state: 'conflict', conflictPaths }`。
8. **其它非零**：若 `MERGE_HEAD` 存在则 abort；`merge_state` 恢复调用前值
   （`pending→none` 是显式回退边，见 15 §10.5；不得因非法迁移掩盖 git 原始错误）；
   抛 `TaskError('transient' | 'unknown', stderr)`。
9. **幂等**：已 `merged` 再 merge → `invalid-task`；`conflict` 在人工解决后可用同一命令重试。

### V3 释放与清理

- `release(taskId, reason: 'merged' | 'abandoned' | 'failed')`：
  `merged` 要求当前 `merge_state='merged'`（否则拒绝，防误删未合并分支）；`abandoned|failed`
  要求任务终态。目录存在 → `worktree remove --force`；目录缺失 → `worktree prune`（清管理项），
  仍算成功。
- `merge_state`：`merged` 保持；`abandoned|failed` 且当前不是 `merged` → `abandoned`。
- 分支：`merged` 时 `branch -d`；放弃/失败**保留**分支供诊断；`worktree_path` 字段保留为历史地址
  （不置空，唯一索引继续生效）。
- 已释放后再调用：返回 `alreadyReleased: true`，不抛错（15 §10.7 幂等）。

### V4 保留期 prune

- 候选：`isolation='worktree'`、任务终态、`merge_state ∈ {none, merged}`、
  `finished_at ?? created_at` 早于 `now - retention`（默认 7 天）。
- 排除：`conflict`（等人）、`pending`（合并中）、非终态。
- 动作：目录存在则 `worktree remove --force`，再从仓库根 `worktree prune`；
  `merge_state='none'` → `abandoned`（`merged` 保持）。分支保留。
- `--dry-run` 只列不删；按仓库执行，单仓库失败不中断其它仓库但最终退出码 1。
- 不做磁盘水位（16 巡检另片）。

### V5 入口（`scripts/isolation.mjs`，手动 ops）

- `status <taskId>`；`merge <taskId> [--target <branch>] [--no-cleanup]`；
  `release <taskId> --reason merged|abandoned|failed`；`prune [--older-than 7d] [--dry-run]`。
- 读同一个 ops.sqlite（`DSH_WFXM_AUDIT_DB` / `DSH_HOME`），项目来自 ⑥。
- **不依赖开关**：`DSH_WFXM_WORKTREE_ISOLATION` 关闭时仍可收尾已有 worktree，但不新建
  （15 §10.10 #7）。
- 退出码：0 成功；1 参数/执行错误；2 合并冲突（打印冲突文件）。

### V6 不做

- `resource_locks` 表、端口 / DB / unit 资源串行（另片）。
- PR 模式（`merge_mode='pr'` 只登记，不执行）。
- 自动合并、自动解决冲突、磁盘水位。
- 状态机回退（`succeeded` 仍终态）。

## 4. 文件与改动清单

1. `plugins/tasks/src/model.ts`：`task.merge` 事件类型、`assertMergeTransition`。
2. `plugins/tasks/src/store.ts`：`setIsolation` 校验 merge 迁移、serial 不得带 merge 状态。
3. 新增 `plugins/tasks/src/merge.ts`：`createIsolationService`、仓库锁、合并/释放/prune/status。
4. `plugins/tasks/src/index.ts`：导出新类型与函数。
5. 新增 `scripts/isolation.mjs`：四个子命令（status / merge / release / prune）。
6. 新增 `plugins/tasks/scripts/verify-merge.mjs`：10 例。
7. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8/§10.9`、
   `docs/16 §12.16`、`docs/06 §六`。

## 5. 验证

- `verify-merge`（新增）**10/10**：
  1) 合并成功 → 目标分支含改动、`merged`、目录删除、分支删除、任务仍 `succeeded`；
  2) 合并后重复 merge → `invalid-task`；
  3) 两分支改同一文件 → 第二个 `conflict` + 冲突路径非空 + `MERGE_HEAD` 已清；
  4) 冲突解决后重试 → `merged`；
  5) worktree 有未提交改动 → 拒绝合并，状态不变；
  6) 主仓库脏 → 拒绝合并，状态不变；
  7) 分支缺失 → `not-found`；
  8) `release` 幂等：第二次 `alreadyReleased`，`merge_state` 仍 `abandoned`；
  9) `prune`：超期终态删除并 `abandoned`，未超期/冲突态不动，`--dry-run` 不改库；
  10) 非法 `merge_state` 迁移（`none→merged`、`merged→pending`）被拒；serial 任务写 merge 状态被拒。
- 回归：`verify-isolation` 10、`verify-tasks` 94、`verify-knowledge` 45、`verify-executor` 19、
  `verify-serve` 12、`verify-host` 34、`verify-deploy` 11、`verify-backup` 9、`check-invariants` OK。
- `tsc -p plugins/tasks/tsconfig.json` 全绿（改了 TS 必须 build 后跑测试）。
- CLI 冒烟：临时 git 仓库 + 临时 DB，跑 `status / merge / release / prune`。
- 发布 `2026.11.12-7` → `switch` → `systemctl restart dsh-wfxm`；生产库只读核对 v6 列与迁移，
  `projects` 仍为空、开关仍关闭、不造任务。

## 6. 边界与风险

- 合并目标是**当前检出的分支**；要合到别的分支需先人工 checkout，不做自动切换。
- 冲突后 `merge_state=conflict` 会一直保留，直到人工解决后重跑同一命令；事件是唯一审计线索。
- prune 不删除 `wfxm/*` 分支，长期会累积；分支生命周期留到 Phase 3。
- CLI 与 service 同时打开 SQLite（WAL），只做短事务；合并本身由锁文件串行。
- 验收映射（11 §14.7）：#6 冲突、#8 清理由本片覆盖；#2/#5（非文件资源、端口）仍属
  `resource_locks` 片。

## 7. 实施记录（2026-11-12，release `2026.11.12-7`）

- 新增 `plugins/tasks/src/merge.ts`（`createIsolationService`）：合并、释放、保留期 prune、status；
  `TaskErrorCode` 增 `transient` / `unknown` 供 git 外部失败使用。
- `setIsolation()` 现在校验 `merge_state` 白名单与「serial 不得带 merge 状态」；`task.merge` 事件
  （`{state, branch, targetBranch, commit?, conflictPaths?}`）无迁移。
- 冲突按 owner 确认的语义落地：任务保持 `succeeded`，`merge_state=conflict` + 事件 + CLI 退出码 2；
  `git merge --abort` 后主仓库无半合并状态。
- 合并前置拒绝：非 succeeded、已是 merged、`merge_mode=pr`、detached HEAD、主仓库/worktree 脏、
  分支缺失；同仓库由进程内队列 + `<git-common-dir>/wfxm-merge.lock` 串行（陈旧锁 10 分钟）。
- 成功路径：`merged` → `worktree remove --force` → `branch -d`；`--no-cleanup` 可只标记不清理。
  `release` 幂等（`alreadyReleased`），放弃/失败保留分支供诊断。
- `prune`：终态 + `merge_state ∈ {none,merged}` + 默认 7 天；`conflict/pending/非终态` 不删；
  `--dry-run` 只列不删。
- 新增 `scripts/isolation.mjs`（status / merge / release / prune）；不依赖开关，可收尾已有 worktree。
- 新增 `verify-merge` **10/10**；回归 `verify-isolation` 10、`verify-tasks` 94、`verify-knowledge` 45、
  `verify-executor` 19、`verify-serve` 12、`verify-host` 34、`verify-deploy` 11、`verify-backup` 9、
  `invariants` OK；`tsc -p plugins/tasks/tsconfig.json` 全绿。
- CLI 冒烟（临时 git 仓库 + 临时 ops.sqlite）：`status` → `merge`（目标分支落盘、worktree 删除、
  分支删除）→ 第二次 `status` 显示 `merge=merged, exists=no`。
- 发布：`prepare → verify(8/8) → switch` 到 `2026.11.12-7`，`restart` 后 `active`、`NRestarts=0`；
  生产只读核对 `schema_migrations(tasks)=6`、`merge_state` 列存在、`projects=0`、非 serial 任务 0。

---

# Slice W Spec — 项目登记入口（2026-11-12）

> 状态：实施中。目标：让 `projects` 表能真正登记 git 项目，worktree 隔离才有对象。
> **不自动登记生产项目、不打开 `DSH_WFXM_WORKTREE_ISOLATION`**（需 owner 明确同意）。

## 1. 问题

`projects` 表、`vcs/prepare_cmd/worktree_root/merge_mode` 字段、worktree 判定与合并收尾都已就绪，
但没有任何登记入口：生产 `projects=0`，隔离开关即使打开也无项目可判定，`scripts/isolation.mjs`
也无从取项目。现在只能手写 SQL，既没有校验也没有审计。

## 2. 目标

新增手动运维入口 `scripts/projects.mjs`：

```
node scripts/projects.mjs add --name <name> --root <path> [--prepare-cmd <cmd>]
                              [--worktree-root <path>] [--merge-mode manual|pr] [--vcs git|none]
node scripts/projects.mjs list [--all] [--json]
node scripts/projects.mjs update <id|name> [--name <new>] [--root <path>] [--prepare-cmd <cmd>]
                              [--worktree-root <path>] [--merge-mode manual|pr] [--vcs git|none]
node scripts/projects.mjs remove <id|name>
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | `add` 登记 git 仓库 → `vcs=git`、默认 `merge_mode=manual` | verify-projects-cli 1 |
| 2 | 非 git 目录 → `vcs=none`（显式 `--vcs none` 也接受） | verify-projects-cli 2 |
| 3 | `--root` 不存在或不是目录 → 拒绝，库不变 | verify-projects-cli 3 |
| 4 | `--worktree-root` 在 root 之外 → 拒绝 | verify-projects-cli 4 |
| 5 | 重复 `--name` / 重复 `--root` → 拒绝，不覆盖既有项目 | verify-projects-cli 5 |
| 6 | `update` 改 prepare/worktree/merge_mode，`--prepare-cmd ""` 清空 | verify-projects-cli 6 |
| 7 | `remove` 归档，`list` 默认不显示、`--all` 显示；重复 remove 幂等 | verify-projects-cli 7 |
| 8 | `--merge-mode pr` 但仓库无远端 → 拒绝 | verify-projects-cli 8 |

## 3. 设计决策

### W1 只做登记，不碰开关与任务

`projects.mjs` 只写 ⑥ 的 `projects` 表（15 §10.6 的单一写者）。它不读 `DSH_WFXM_WORKTREE_ISOLATION`、
不建任务、不建 worktree；登记完仍是 owner 显式打开开关才生效。生产环境本片**不执行 add**。

### W2 `add` 必须是新增，不能借 upsert 覆盖

`store.upsertProject()` 按 `name` 命中即 UPDATE，直接拿来 `add` 会静默改掉既有项目。
因此 `add` 先查 `getProjectByName(name)`，存在即拒绝；`update` 才走 upsert，并保留未提供的字段。

### W3 校验是确定性的，且先校验后写库

- `--root`：`statSync` 必须是目录，登记 `realpath` 后的绝对路径。
- `--vcs`：缺省按 `<root>/.git` 探测；显式 `git` 但无 `.git` → 拒绝（避免登记一个必然建 worktree 失败的项目）。
- `--worktree-root`：`path.resolve` 后必须以 `root + sep` 开头（或等于 root 的 `realpath`），否则拒绝。
- `--merge-mode pr`：要求 `vcs=git` 且 `git -C <root> remote` 非空（15 §10.3「远端已配置」），否则拒绝。
- 重复 `root`：按 realpath 与现有未归档项目比较，命中即拒绝（表上没有 root 唯一约束，CLI 兜住）。

### W4 `remove` 用归档，不物理删除

沿用 ⑥ 的 `archiveProject()`：保留事实、别名与审计关联；`list` 默认只显示未归档。
重复 remove → 打印 `already archived` 并退出 0（幂等）。

### W5 读写同一个库，输出人可读

DB 路径复用 `scripts/lib/startup.mjs` 的 `parseServeConfig()`（`DSH_WFXM_DB` / `DSH_WFXM_DATA_DIR`），
与 serve / isolation 完全一致。`list` 输出 `id  name  vcs  merge  root`；`--json` 供脚本消费。
退出码：0 成功，1 参数/执行错误。

### W6 不做

- 项目别名（`project_aliases` 仍由 ⑥ API 维护）、`rules_doc` / `default_expert` 的 CLI 编辑。
- 自动 pull / prepare 预检、远端可达性探测（`pr` 只看 `git remote` 是否配置）。
- 生产登记与开关切换；是否登记/开启由 owner 决定。
- `resource_locks`（下一片）。

## 4. 文件与改动清单

1. 新增 `scripts/projects.mjs`：`add / list / update / remove`。
2. 新增 `plugins/knowledge/scripts/verify-projects-cli.mjs`：8 例（临时 DB + 临时 git 仓库）。
3. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8`、
   `docs/16 §12.17`、`docs/06 §六`。

## 5. 验证

- `verify-projects-cli` **10/10**（验收点 1–8 + 未知命令/缺参 + 迁移版本仍为 v3）；
  CLI 只经子进程调用真实入口，不直接调 store。
- 回归：`verify-knowledge`、`verify-isolation`、`verify-merge`、`verify-serve`、`check-invariants`。
- 未改 TS，仍跑 `tsc -p plugins/knowledge/tsconfig.json` 确认无类型漂移。
- 发布 `2026.11.12-8` → `switch` → `restart`；生产只读核对 `projects` 仍为 0、开关仍关闭。

## 6. 边界与风险

- 登记只是「允许」，不等于「启用」：真正建 worktree 仍要求开关打开且仓库干净、任务为 A 域。
- `worktree_root` 的包含判断基于路径字符串（存在则 realpath），与 AR11 的域闸是两道独立检查。
- `prepare_cmd` 是 shell 字符串，CLI 不解析、不执行，只在 worktree 创建时由 ⑤ 跑一次。
- 归档项目的历史事实仍在库中；未来如要恢复，需显式 `update`（upsert 会清 `archived_at`）或另做 restore。

## 7. 实施记录（2026-11-12，release `2026.11.12-8`）

- 新增 `scripts/projects.mjs`（add/list/update/remove），DB 路径沿用 `parseServeConfig()`。
- `add` 先查 name 再插，不走 upsert 覆盖；重复 root 按 realpath 比未归档项目；`--vcs git` 无 `.git`
  拒绝；`worktree_root` 必须在 root 内（相对路径按 root 解析）；`pr` 要求 `git remote` 非空。
- `update` 只改提供的字段，不支持改名（名字即身份）；`remove` 走 `archiveProject()` 并幂等。
- 新增 `verify-projects-cli` **10/10**；回归 `verify-knowledge` 45、`verify-isolation` 10、
  `verify-merge` 10、`verify-serve` 12、`invariants` OK；`tsc -p plugins/knowledge` 全绿。
- 发布 `2026.11.12-8`，`restart` 后 `active`、`NRestarts=0`；生产 `projects=0`、开关未设置，
  `list --all` 输出 `no projects registered`，未造任务/项目。

---

# Slice X Spec — 非文件资源锁（`resource_locks`，2026-11-12）

> 状态：实施中。目标：端口 / DB / systemd unit / docker / git 合并这些 worktree 管不到的资源，
> 由 ⑤ 的租约表串行（11 §14.6 / 15 §10.4）。
> **本片只交付表 + API + 生命周期释放；任务尚未声明资源，所以生产行为不变。**

## 1. 问题

worktree 只能隔离文件。两个 B 域任务（systemd / docker / 数据库 / 端口）仍可能同时操作同一资源：
`npm test` 抢同一端口、两个任务改同一 sqlite、两个部署抢同一 unit。11 §14.6 已定义资源键规范与
「多键全有或全无」，15 §10.4 已给出 `resource_locks` 表，但代码里没有表、没有 API，验收 #5 无法成立。

## 2. 目标

1. `tasks` 迁移 **v7**：`resource_locks` 表 + live 唯一索引 + TTL 索引。
2. `resource_key` 规范化：`port:` / `db:` / `unit:` / `docker:` / `git:`；非法输入拒绝，不接受原文。
3. ⑤ 的 store API：`acquireResourceLocks` / `heartbeatResourceLocks` / `releaseResourceLocks` /
   `releaseTaskResourceLocks` / `listResourceLocks`；多键同事务、全有或全无。
4. 服务层 `createResourceLockService`：争用返回 `conflict`（不是抛错），TTL 续租，幂等释放。
5. 生命周期：worker 结算后释放该任务的所有租约（含验证失败），进程崩溃靠 TTL 过期兜底。

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 迁移 v7 建表 + 两索引，旧库原地升级 | verify-tasks / verify-resource-locks |
| 2 | 五类键规范化；非法键 / 缺失路径 / 非仓库根拒绝 | verify-resource-locks 1–3 |
| 3 | 键列表去重 + 排序；空列表拒绝 | verify-resource-locks 4 |
| 4 | 单键申请写入一条 live 行 | verify-resource-locks 5 |
| 5 | 多键全有或全无：任一被占则一行都不写 | verify-resource-locks 6 |
| 6 | 第二个任务抢同键得到 `conflict` 与持有者，不抛错 | verify-resource-locks 7 |
| 7 | TTL 到期自动释放，可被新任务获取 | verify-resource-locks 8 |
| 8 | 心跳只续活租约；过期/已释放报告 `lost` | verify-resource-locks 9 |
| 9 | 释放幂等；`releaseByTask` 只释放该任务的租约 | verify-resource-locks 10–11 |
| 10 | 未知任务 / 空 keys / 非法 TTL 拒绝 | verify-resource-locks 12 |
| 11 | worker 结算（成功 / 失败 / 重试）后释放租约 | verify-tasks（回归） |

## 3. 设计决策

### X1 表在 ⑤，迁移 v7，不做 contract

`resource_locks` 的写者只有 ⑤（15 §10.6）；表是 expand-only，旧库打开即补建。
`released_at IS NULL` 的 live 唯一索引是跨进程串行点，不依赖进程内锁。

### X2 规范化只有一个入口

`normalizeResourceKey()` 是纯函数：`port` 小写协议 + 去前导零（1–65535）；`db` 先 `realpath`
再小写 basename；`unit` 原样但禁通配符/空格；`docker` 小写；`git` 要 `realpath` 且含 `.git`。
store 在事务前调用 `normalizeResourceKeys()`，调用方无法把原文写进表。

### X3 争用是数据，不是异常

`acquire` 返回 `{ state: 'conflict', blocking }`，由调用方决定排队（`queued`）。只有非法输入、
未知任务才抛 `TaskError`。这样「两任务抢端口，第二个排队」不依赖异常控制流。

### X4 TTL 与心跳

默认 300s，允许 1s–24h。acquire 与 heartbeat 前先清扫过期行（`released_at = now`），
`list` 按 `lease_expires_at > now` 计算活租约，不产生写副作用。失租即失去，不靠进程存活判断。

### X5 生命周期挂在 worker 结算

`runOnce()` 在 Verifier 结束后、返回报告前调用 `releaseTaskResourceLocks(task.id)`；
成功、失败、重试都释放。`stale-lease` 不释放（新 worker 可能正在使用）；进程崩溃由 TTL 兜底。

### X6 不做

- 从任务 plan / 意图自动解析资源键（需要先定义计划里的 `resources` 声明）。
- 把 `merge` 的 `git:<repoRoot>` 锁切到本表（仍用文件锁，避免本片改动合并语义）。
- CLI / 看板读取、`resourceLocks` 特性开关（没有调用方，保持零行为变化）。
- 未声明资源的 B 域任务仍按 workspace 串行（15 §10.4 原文）。

## 4. 文件与改动清单

1. `plugins/tasks/src/store.ts`：v7 DDL、锁 CRUD、事务内清扫与全有或全无。
2. 新增 `plugins/tasks/src/resource-locks.ts`：规范化 + `createResourceLockService`。
3. `plugins/tasks/src/worker.ts`：结算后释放该任务租约。
4. `plugins/tasks/src/index.ts`：导出类型与服务。
5. 新增 `plugins/tasks/scripts/verify-resource-locks.mjs`：12 例。
6. `plugins/tasks/scripts/verify-tasks.mjs`：迁移断言更新到 v7 + 新表/索引。
7. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8/§10.9`、
   `docs/16 §12.18`、`docs/06 §六`。

## 5. 验证

- `verify-resource-locks` **12/12**（上表 2–10）。
- 回归：`verify-tasks` 94、`verify-isolation` 10、`verify-merge` 10、`verify-executor` 19、
  `verify-knowledge` 45、`verify-serve` 12、`invariants` OK。
- `tsc -p plugins/tasks/tsconfig.json` 全绿（改 TS，先 build 再跑测试）。
- 发布 `2026.11.12-9` → `switch` → `restart`；生产只读核对 `tasks` v7、新表存在且为空、
  `projects=0`、隔离开关仍关闭。

## 6. 边界与风险

- **没有自动申请**：表与 API 就绪，但任务计划还没有 `resources` 字段；验收 #5 的端到端真跑
  仍要在接线后做。当前「两任务抢端口」不会自动排队。
- 键里的 `db` / `git` 要求路径已存在；计划里引用尚未创建的文件需先创建或改用 `unit`/`port`。
- TTL 是租约不是锁：调用方必须心跳；不心跳的租约会在到期后被别人拿走（符合失租语义）。
- 释放发生在 Verifier 之后；若验证本身需要占用资源（如 `port_listening`），期间仍持有租约。
- 多进程同时 acquire 由 SQLite 写事务 + live 唯一索引串行；busy 由既有 `busy_timeout` 兜底。

## 7. 实施记录（2026-11-12，release `2026.11.12-9`）

- `tasks` v7：`resource_locks` 表 + `ux_resource_lock_live` + `ix_resource_locks_lease`；
  `verify-tasks` 的迁移断言更新到 v7。
- store 新增五个方法（acquire / heartbeat / release / releaseByTask / list）；acquire 在事务内先清扫
  过期行，再检查冲突，任一冲突则一行不写。
- 新增 `plugins/tasks/src/resource-locks.ts`：五类键规范化 + `createResourceLockService`；
  争用返回 `conflict`，TTL 默认 300s、范围 1s–24h。
- worker 在 Verifier 结算后释放任务租约；`stale-lease` 不释放，崩溃由 TTL 兜底。
- `verify-resource-locks` **12/12**；回归 `verify-tasks` 94、`verify-isolation` 10、`verify-merge` 10、
  `verify-executor` 19、`verify-knowledge` 45、`verify-serve` 12、`invariants` OK；
  `tsc -p plugins/tasks/tsconfig.json` 全绿。
- 发布 `2026.11.12-9`，`restart` 后 `active`、`NRestarts=0`；生产只读核对 `tasks` v7、
  `resource_locks` 存在且 0 行、`projects=0`、隔离/资源开关均未设置。
- 未接线：任务计划 `resources` 声明与自动申请；因此验收 #5 的排队行为仍属下一片。

---

# Slice Y Spec — 计划声明资源与自动 acquire（2026-11-12）

> 状态：实施中。目标：把 Slice X 的表/API 接进执行路径，让验收 #5（两任务抢同一端口，第二个排队）
> 真正成立。**开关 `DSH_WFXM_RESOURCE_LOCKS` 默认 false**；不声明资源的任务行为不变。

## 1. 问题

Slice X 交付了 `resource_locks` 表与 `createResourceLockService`，但没有任何调用方：
任务计划没有 `resources` 字段，worker 不申请租约，`deferTask` 也不存在。
结果是「资源锁存在但从不生效」，11 §14.7 验收 #5 仍无法真跑。

## 2. 目标

1. **声明**：`task.plan.resources`（字符串数组）是资源键的唯一来源；`createTask` 时校验并拒绝非法键。
2. **入口**：`task_submit` 工具新增可选 `resources`，转成 `plan.resources`。
3. **自动 acquire**：开关打开时，worker 在 R3 快照之后、执行之前申请全部声明键；
   拿不到 → `deferTask` 回 `queued`（**不消耗 attempt**），记录 `task.deferred` 事件。
4. **心跳**：worker 的 keep-alive 同时续任务租约与资源租约；资源丢失 → 执行器心跳返回 false，
   任务在结算时按失败处理（不把并发破坏当成功）。
5. **释放**：Verifier 结束后释放该任务全部租约；`stale-lease` 不释放；进程崩溃由 TTL 兜底。

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 非法 `plan.resources`（未知前缀 / 非数组）在创建时拒绝 | verify-resource-locks 14 |
| 2 | `declaredResources` 规范化、去重、排序；缺省/空数组为 `[]` | verify-resource-locks 14 |
| 3 | 同任务重复 acquire 幂等（恢复/换 worker 不与自己冲突） | verify-resource-locks 13 |
| 4 | 资源被占 → 任务回 `queued`、`attempt` 不增加、有 `task.deferred` | verify-resource-locks 15 |
| 5 | 资源释放后下一次 tick 正常执行并释放租约 | verify-resource-locks 15 |
| 6 | 两任务声明同一键顺序执行，不死锁 | verify-resource-locks 16 |
| 7 | 开关关闭：声明被忽略，任务照常执行 | verify-resource-locks 17 |
| 8 | worker 心跳延长资源租约 | verify-resource-locks 18 |
| 9 | 执行中失租 → 任务失败（fail-closed） | verify-resource-locks 19 |
| 10 | 配置默认关闭，`DSH_WFXM_RESOURCE_LOCKS=1` 打开 | verify-serve 配置 12 |

## 3. 设计决策

### Y1 计划是唯一声明源，创建时校验

`declaredResources(plan)` 读取 `plan.resources`；缺省、`null`、空数组 = 不声明。
`createTask` 在写库前调用它，非法键转成 `invalid-task`，避免任务执行到一半才发现写错端口。

### Y2 争用不烧重试次数

`claimTask` 会 `attempt + 1`；资源争用不是任务失败，新增 `deferTask()` 把任务退回 `queued`
并 `attempt - 1`，`next_attempt_at = now + 5s`，写 `task.deferred`（含阻塞键与持有者）。
这样 `maxAttempts` 只被真实执行失败消耗。

### Y3 申请时机在 R3 快照之后

R3 先取快照（失败直接终态，不该先占资源）；快照成功后才申请资源，再进入执行。
申请本身失败（键非法/DB 异常）→ 直接 `failed`，不静默跳过。

### Y4 心跳与释放

`keepAlive()` 同时续任务租约与资源租约，并作为执行器的 `hooks.heartbeat`：任一丢失返回 false，
执行器据此终止子进程；结算前若 `locksLost`，强制按 `conflict` 失败。
Verifier 完成后 `releaseTaskResourceLocks(taskId)`；`stale-lease` 提前返回，不释放（新 worker 可能正持有）。

### Y5 同任务幂等

`acquireResourceLocks` 遇到 live 行属于**同一 taskId** 时复用并延长，而不是判冲突。
否则任务恢复或换 worker 后会与自己死锁，直到 TTL 到期。

### Y6 开关默认关闭

`DSH_WFXM_RESOURCE_LOCKS` 默认 false（15 §10.8）。开关关闭时 worker 不读 `plan.resources`、
不申请任何租约；已有任务行为与 Slice X 完全一致。生产是否打开由 owner 决定。

### Y7 不做

- 从自然语言/模型意图推断资源键（声明只能由调用方显式给出）。
- 未声明资源的 B 域任务全局串行（仍按 workspace 串行，属后续）。
- `merge` 切到 `git:<repoRoot>` 表锁、资源锁 CLI / 看板。
- 跨任务资源优先级 / 抢占。

## 4. 文件与改动清单

1. `plugins/tasks/src/model.ts`：`task.deferred` 事件类型。
2. `plugins/tasks/src/resource-locks.ts`：`declaredResources()`。
3. `plugins/tasks/src/store.ts`：创建时校验 plan、`deferTask()`、同任务 acquire 幂等。
4. `plugins/tasks/src/worker.ts`：开关、申请、defer、心跳、失租失败、结算释放。
5. `plugins/tasks/src/tools.ts`：`task_submit` 的 `resources` 参数。
6. `plugins/tasks/src/index.ts`：导出 `declaredResources` / `DeferTaskInput` / 新常量。
7. `plugins/host/src/host.ts`：worker 选项透传。
8. `scripts/lib/startup.mjs`、`scripts/serve.mjs`：`DSH_WFXM_RESOURCE_LOCKS` 与 worker 接线。
9. `plugins/tasks/scripts/verify-resource-locks.mjs`：12 → **19 例**（新增接线 7 例）。
10. `scripts/verify-serve.mjs`：资源开关默认值断言。
11. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8/§10.9`、
    `docs/16 §12.19`、`docs/06 §六`。

## 5. 验证

- `verify-resource-locks` **19/19**（含 defer 不消耗 attempt、顺序执行、开关关闭、心跳延长、失租失败）。
- 回归：`verify-tasks` 94、`verify-isolation` 10、`verify-merge` 10、`verify-executor` 19、
  `verify-knowledge` 45、`verify-host` 34、`verify-serve` 12、`invariants` OK。
- `tsc -p plugins/tasks/tsconfig.json` + `tsc -p plugins/host/tsconfig.json` 全绿（build 后跑测试）。
- 发布 `2026.11.12-10` → `switch` → `restart`；生产只读核对 `tasks` v7、锁表为空、开关未设置。

## 6. 边界与风险

- **默认关闭**：生产要真正排队必须显式设置 `DSH_WFXM_RESOURCE_LOCKS=1`；未打开时行为不变。
- 声明只在创建时校验；若 `db:` / `git:` 路径在执行前被删，申请会失败并让任务终态失败（不静默）。
- 5s 重试间隔是固定值，没有指数退避；长任务持锁时，等待任务会每 5s 抢一次（有 `next_attempt_at` 限流）。
- 资源键来自调用方；`task_submit` 的模型调用仍需提示词/上层约束，本片不做语义校验。
- 执行中失租的判定依赖心跳；若执行器不调用 `hooks.heartbeat`，只能靠 worker 定时器发现。

## 7. 实施记录（2026-11-12，release `2026.11.12-10`）

- `task.plan.resources` 成为声明源；`createTask` 创建时校验，`task_submit` 新增 `resources`。
- worker 在 R3 快照后申请；争用走新增的 `deferTask()`（`attempt - 1`、`next_attempt_at = now + 5s`、
  事件 `task.deferred`）；同任务重复申请复用并延长租约。
- `keepAlive()` 同时续任务租约与资源租约，并作为执行器 `hooks.heartbeat`；失租 → 心跳 false，
  结算按 `conflict` 失败；Verifier 之后释放全部租约。
- 配置新增 `DSH_WFXM_RESOURCE_LOCKS`（默认 false），host worker 选项与 `serve.mjs` 已接线。
- `verify-resource-locks` **19/19**（含 defer 不烧 attempt、顺序执行、开关关闭、心跳延长、失租失败，
  并在安装版 release 上复跑）；回归 `verify-tasks` 94、`verify-isolation` 10、`verify-merge` 10、
  `verify-executor` 19、`verify-knowledge` 45、`verify-host` 34、`verify-serve` 12、`invariants` OK。
- 发布 `2026.11.12-10`，`restart` 后 `active`、`NRestarts=0`；生产只读核对 `tasks` v7、
  `resource_locks` 存在且 0 行、`projects=0`、非 serial 任务 0、隔离/资源开关均未设置。
- 验收 #5 的端到端行为已由测试覆盖；生产已于 2026-11-12 经 owner 批准打开
  `DSH_WFXM_RESOURCE_LOCKS=1`，低风险 smoke 通过：声明 `port:tcp:65500` 的任务在 holder 占锁时
  回 `queued`（`attempt=0`、`task.deferred`），释放后自动 `succeeded`（receipt `OK`），无 live 残留。

---

# Slice Z Spec — merge 使用 `git` 资源锁（2026-11-12）

> 状态：实施中。目标：把合并从「仅文件锁」扩到 `resource_locks` 的 `git:<repoRoot>`，
> 让同仓库合并跨进程可见、可审计。纯内部改造，不改变合并结果语义。

## 1. 问题

Slice V 的合并用 `<git-common-dir>/wfxm-merge.lock` 串行，只能靠进程存活性判断陈旧锁；
Slice X/Y 的 `resource_locks` 已支持 `git:<repoRoot>` 键，但合并从未使用它。
结果：契约（15 §10.7「合并内部先取 git 资源锁」）未落地，跨进程也没有统一的租约视图。

## 2. 目标

`service.merge()` 在拿到文件锁后、执行 `git merge` 前：

1. 申请 `git:<realpath(repoRoot)>`，TTL 600s；
2. 被他人持有 → 每 100ms 重试，直到 `lockTimeoutMs`（默认 30s）；
3. 超时 → 抛 `TaskError('conflict')`，`merge_state` 保持原值；
4. 合并成功/冲突/异常都在 `finally` 释放租约；进程崩溃由 TTL 兜底。

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | `git merge` 执行期间 `git:<root>` 租约属于该任务 | verify-merge 3 |
| 2 | 合并结束后无 live `git:` 租约（成功/冲突/异常） | verify-merge 3 / 既有用例 |
| 3 | 同仓库被其它任务占住 → 等待到超时报 `conflict`，`merge_state` 不变 | verify-merge 4 |
| 4 | 释放后可正常合并，租约不残留 | verify-merge 4 |
| 5 | 文件锁仍保留，原有 10 例合并/清理行为不变 | verify-merge 全部 |

## 3. 设计决策

### Z1 文件锁在内、资源锁在外

顺序固定为 `withRepoLock → withGitResourceLock → git merge`。文件锁继续保护 git 目录与
进程内队列；资源锁提供跨进程可见的租约。两者顺序一致，不存在交叉等待。

### Z2 争用等待而非立即失败

与既有文件锁超时语义对齐：每 100ms 重试，超时抛 `conflict`。CLI 以退出码 1 报错并给出持有者
taskId；不把「正在合并」误报成内容冲突（不会写 `merge_state='conflict'`）。

### Z3 不做心跳

单次合并是秒级操作，TTL 600s 足够；不为 CLI 引入心跳线程。若合并异常长，租约会自然过期，
由文件锁继续兜底。

### Z4 不改 prune / release

`prune` 删除 worktree、`release` 删分支都不落合并，不取 `git:` 锁；保持原行为。
任务终态与 `merge_state` 语义完全不变。

## 4. 文件与改动清单

1. `plugins/tasks/src/merge.ts`：`withGitResourceLock()` + 合并路径包裹。
2. `plugins/tasks/scripts/verify-merge.mjs`：新增 2 例（持有可见/释放；占用超时）。
3. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.7`、
   `docs/16 §12.20`、`docs/06 §六`。

## 5. 验证

- `verify-merge` **12/12**；回归 `verify-tasks` 94、`verify-isolation` 10、`verify-resource-locks` 19、
  `verify-executor` 19、`verify-host` 34、`verify-knowledge` 45、`verify-serve` 12、`invariants` OK。
- `tsc -p plugins/tasks/tsconfig.json` 全绿。
- 发布 `2026.11.12-11`；生产核对 `resource_locks` 无 `git:` live 残留、服务 `active`。

## 6. 边界与风险

- 资源锁只覆盖 TraeCode 的共享库；另有进程直接跑 `git merge` 时仍只受文件锁/人工约束。
- 超时 30s 内拿不到就报错，不进入无限等待；需要长时间等待时由调用方重试。
- `git:` 键要求项目根就是仓库根且存在 `.git`；否则合并本来也会拒绝。
- 租约 TTL 600s 内合并未结束（极慢 git）会失租；文件锁仍在，不会并发写同一仓库。

## 7. 实施记录（2026-11-12，release `2026.11.12-11`）

- [merge.ts](file:///home/ailearn/projects/dsh-wfxm/plugins/tasks/src/merge.ts) 新增
  `withGitResourceLock()`：合并路径为「进程内队列 → 文件锁 → `git:` 租约 → `git merge`」。
- 争用 100ms 重试到 `lockTimeoutMs`（默认 30s），超时抛 `conflict` 且 `merge_state` 不变；
  成功/冲突/异常 `finally` 释放；`prune` / `release` 不取该锁。
- `verify-merge` **12/12**（新增「合并期间租约可见/结束释放」「占用超时后释放可合并」），
  并在安装版 release 上复跑；其余回归全绿（tasks 94 / isolation 10 / resource-locks 19 /
  executor 19 / host 34 / knowledge 45 / serve 12 / invariants）。
- 发布 `2026.11.12-11`，`restart` 后 `active`、`NRestarts=0`；生产只读核对 `tasks` v7、
  `resource_locks` live=0、`git:` live=0。

---

# Slice AA Spec — 资源锁运维入口（2026-11-12）

> 状态：实施中。目标：资源锁不再只能用 SQL 查看/释放；同时把「未声明资源的 B 域任务按
> workspace 串行」明确为既有保证并加测试，不引入新锁语义。

## 1. 问题

`resource_locks` 上线后只有 worker 会写，运维要排查「谁占着端口」只能开 sqlite；
卡死的租约也只能等 TTL。另一方面，15 §10.4 规定未声明资源的 B 域任务**不进表**、按 workspace
串行，但没有任何测试固定这一行为。

## 2. 目标

1. `scripts/locks.mjs`：
   - `list [--all] [--json]`：默认 live 租约，`--all` 含已释放；
   - `release <lockId>`：幂等释放单条；
   - `release --task <taskId|taskRef>`：释放该任务全部 live 租约。
2. 不提供 acquire（申请仍只属于 worker 与 merge）。
3. 明确 B 域串行：未声明 `plan.resources` 的任务不写 `resource_locks`，由单 worker 顺序执行。

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 空库 `list` 输出 `no resource locks`，退出 0 | verify-locks-cli 1 |
| 2 | `list --json` 输出 camelCase 字段与全部 live 行 | verify-locks-cli 2 |
| 3 | 默认输出含 key / task / expires | verify-locks-cli 3 |
| 4 | `release <id>` 释放一条，重复调用幂等 | verify-locks-cli 4 |
| 5 | `release --task <taskRef>` 只释放该任务，其它不动 | verify-locks-cli 5 |
| 6 | `list --all` 含已释放行 | verify-locks-cli 6 |
| 7 | 未知任务 / 未知命令退出 1 | verify-locks-cli 7 |
| 8 | 未声明资源的任务执行后不产生锁行 | verify-resource-locks 20 |

## 3. 设计决策

### AA1 只读 + 释放，不 acquire

申请需要 taskId、合法键与 TTL 语义，属于 worker/merge 的内部路径；给 CLI 开 acquire 会让运维
绕过计划声明。CLI 只做「看」与「收尾」。

### AA2 `--task` 同时接受 id 与 taskRef

排障时人看到的是 `taskRef`；先 `getTask(ref)`，再按 `taskRef` 在 live 任务里查一次。
释放按 `task_id` 更新，天然幂等；不存在的任务报错，已无锁则打印提示并退出 0。

### AA3 B 域串行是既有保证，不加新锁

15 §10.4 明确「未声明资源不进表」。当前宿主只有一个 worker，`runOnce` 顺序领取，天然串行；
本片只加测试固定「无锁行」，不引入 `workspace` 伪键或全局锁，避免与 worktree 并行冲突。

### AA4 不做

- Web 看板 / 指标导出（CLI `--json` 已可供外部消费）。
- 锁的强制抢占（`--force`）；释放后由 worker 重新申请即可。
- 资源键自动推断。

## 4. 文件与改动清单

1. 新增 `scripts/locks.mjs`（list / release）。
2. 新增 `plugins/tasks/scripts/verify-locks-cli.mjs`：7 例。
3. `plugins/tasks/scripts/verify-resource-locks.mjs`：加「未声明任务不建锁行」1 例（20/20）。
4. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8`、
   `docs/16 §12.21`、`docs/06 §六`。

## 5. 验证

- `verify-locks-cli` **7/7**、`verify-resource-locks` **20/20**。
- 回归：`verify-tasks` 94、`verify-isolation` 10、`verify-merge` 12、`verify-executor` 19、
  `verify-host` 34、`verify-knowledge` 45、`verify-serve` 12、`invariants` OK。
- 发布 `2026.11.12-12`；release 内 `locks.mjs --help` 冒烟，生产 `list` 为空。

## 6. 边界与风险

- 释放是「立即让出」，不通知正在执行的任务；调用方应只释放确定卡死的租约。
- `--task` 按 id 或 taskRef 查找，不支持项目名/意图模糊匹配。
- 默认视图只显示未到期且未释放的行；过期但未清扫的行不会出现，但 acquire 会清扫。
- B 域串行仍依赖「单 worker」这一部署事实；未来多 worker 需另做全局资源键，不在本片。

---

# Slice AB Spec — 生产启用 worktree 隔离（2026-11-12）

> 状态：实施中。owner 批准后登记 demo 项目并打开 `DSH_WFXM_WORKTREE_ISOLATION=1`，
> 用低风险任务完成验收 1/3 的真跑。**不改动真实项目仓库权限**。

## 1. 问题

隔离代码（Slice U/V/W）与项目登记 CLI 都已上线，但生产 `projects=0`、开关关闭，
11 §14.7 验收 1/3（任务在 worktree 中执行、主 workspace 不受影响）从未真跑。
服务用户 `dshwfxm` 对 `/home/ailearn/projects/dsh-wfxm` 无读/写权限（`/home/ailearn` 750），
不能直接登记真实仓库。

## 2. 目标

1. 在服务目录建一次性 demo 仓库 `/var/lib/dsh-wfxm/projects/demo`（owner=dshwfxm），
   `projects.mjs add --name demo --merge-mode manual` 登记。
2. `/etc/dsh-wfxm/env` 打开 `DSH_WFXM_WORKTREE_ISOLATION=1`，重启并确认 startup 8/8。
3. 提交一个 R0 任务（`projectId=demo`），验证 `isolation=worktree`、worktree 路径存在、
   receipt `OK`、主仓库干净。
4. 用 `isolation.mjs release --reason abandoned` 清理 worktree；删除残留分支；
   确认无 live 资源锁。

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 生产 `projects` 有且仅有 demo（`vcs=git`、`merge=manual`） | `projects.mjs list` |
| 2 | 开关打开后服务 `active`、`NRestarts=0`、startup 8/8 | systemctl + journal |
| 3 | 任务 `isolation=worktree`、`worktreePath` 存在、branch `wfxm/<ref>` | smoke 输出 |
| 4 | 任务 `succeeded`，receipt `OK` | smoke 输出 |
| 5 | release 后 worktree 消失、分支删除、主仓库 `git status` 干净 | release + git |
| 6 | `resource_locks` 无 live 行；开关与项目登记可回滚 | 只读核对 |

## 3. 设计决策

### AB1 demo 仓库而非真实仓库

`dshwfxm` 无法读 `/home/ailearn`，登记真实仓库会直接失败。demo 仓库由服务用户持有，
能完整验证 worktree 创建/执行/清理；真实项目是否授权需要单独决定。

### AB2 开关全局，但只影响有 projectId 的任务

`DSH_WFXM_WORKTREE_ISOLATION=1` 对未绑定项目（`projectId=null`）的任务无影响；
生产现有任务都不绑定项目，因此没有存量行为变化。

### AB3 清理走既有 release

不直接 `rm -rf` worktree；用 `isolation.mjs release --reason abandoned` 走同一套服务逻辑。
release 默认保留分支，残留分支人工 `git branch -D` 清理（demo 仓库，低风险）。

### AB4 不做

- 不修改 `/home/ailearn` 权限、不把 `dshwfxm` 加组、不登记真实仓库。
- 不配置 `prepareCmd`（demo 无依赖安装）。
- 不开启 `mergeMode=pr`。

## 4. 文件与改动清单

1. 新增生产 demo 仓库（服务目录，git init + 初始提交）。
2. `/etc/dsh-wfxm/env`：`DSH_WFXM_WORKTREE_ISOLATION=1`。
3. 生产 `projects` 登记 demo（`scripts/projects.mjs add`）。
4. 文档回写：`spec.md`、`tasks.md`、`AGENTS.md §4`、`docs/11 §14.7`、`docs/15 §10.8`、
   `docs/16 §12.22`、`docs/06 §六`。

## 5. 验证

- 生产 smoke：任务 `01a1cfb6-…` → `succeeded`、`isolation=worktree`、
  worktree `…/demo/.agents/worktrees/qkmjhy3q7r`、branch `wfxm/qkmjhy3q7r`、receipt `OK`。
- release 后 `exists=no`、`merge=abandoned`；分支已删除；`git status --porcelain` 为空。
- 只读核对：`projects=1`、`resource_locks` live=0、`tasks` v7。
- 无代码改动，不需要新 release；沿用 `2026.11.12-12`。

## 6. 边界与风险

- demo 是临时验证仓库；后续可 `projects.mjs remove` 归档，但归档不会删目录。
- 真实仓库（`/home/ailearn/projects/dsh-wfxm`）仍不能登记；要启用需调整所有权/ACL/组，
  属另一次 owner 决策。
- worktree 默认根是 `<root>/.agents/worktrees`，会随 demo 目录保留；清理后仅剩空目录。
- 隔离只改变执行 cwd，不改变任务状态机、资源锁或合并语义。

## 7. 手工验收记录（2026-11-12，demo）

| # | 场景 | 证据 |
|---|---|---|
| 1 | 双 worktree 改同一文件 | 两分支各自 `notes.txt=A/B`，互不影响；主仓库 `status` 干净 |
| 2 | 手动合并 | `merge` → `merged`、commit `2b7084d`；worktree/branch 删除；任务仍 `succeeded` |
| 3 | 合并冲突 | B 退出码 **2**、`merge_state=conflict`、无 `MERGE_HEAD`；解决后重跑 `merged`（`81cba4e`） |
| 4 | prune | dry-run 2 候选；真实 `removed 2, failed 0`；`none→abandoned`；conflict worktree 不动 |

- fixture 用真实 git worktree/分支 + 任务记录 `succeeded`（服务暂停期间准备），合并/prune 走真实
  `isolation.mjs`；executor cwd 已由 Slice AB 真任务覆盖。
- 收尾：手工 fixture 分支删除；服务 `active`、`NRestarts=0`；worktree 残留 0，主仓库干净。

---

# Slice AC Spec — R3 审批卡片交互修复（已实施）

> 状态：**代码与发布完成**（2026-11-13，release `2026.11.12-20`）。真实卡片视觉验收仍待一次人工确认。

## 1. 生产真跑发现的问题

| # | 现象 | 根因 |
|---|---|---|
| 1 | 第一次「批准」后确认卡不出现 | 卡片发送时未设 `config.update_multi: true`，飞书对 `message.patch` 返回成功但不更新 |
| 2 | 「确认执行」后任务 `snapshot-failed` | 快照对**空工作区**生成 0 个文件时不创建 `.tmp`，`rename` 报 ENOENT |
| 3 | 第一次「批准」提示「处理失败」 | `serve.mjs` 把 `confirm-required` 当失败返回 `ok:false`，toast 写成「处理失败：confirm-required」 |
| 4 | 卡片红一下又弹回「批准」 | 在卡片回调尚未结束时 `message.patch`，被回调渲染覆盖 |
| 5 | 点击后提示「回调服务超时未响应」 | 回调里 `await host.pump()`，8s 补丁延迟拖过飞书 ~3s 回调窗口 |

## 2. 修复

- `plugins/feishu/src/card.ts`：所有审批卡 `config.update_multi=true`。
- `plugins/snapshot/src/workspace.ts`：写副本前先 `mkdirSync(tmp)`，空工作区也产出合法空快照。
- `scripts/serve.mjs`：`confirm-required` 归一为成功 toast「已批准第一步，请点击「确认执行」」。
- `plugins/feishu/src/channel.ts`：`CardActionResult.card` + `toCardActionResponse`，**把下一张卡放进回调响应**（`{type:'raw',data}`），飞书原子更新，不再与回调竞争。
- `scripts/serve.mjs`：`host.pump()` 改后台执行；审批卡回调直接返回确认卡/结果卡。
- `transport.patchDelayMs` 保留为兜底（生产 8s），仅用于非回调路径；测试默认 0。

## 3. 验证

- `verify-feishu` **49/49**（新增 `update_multi`、回调携带卡片、toast 降级）。
- `verify-snapshot` **19/19**（新增空工作区捕获）。
- 生产：`confirm_stage=1` / `nonce_consumed_at=null` / `approved` / 任务执行并回执均已核对。
- 视觉验收（2026-11-13 已完成）：生产 Web 端真实点击，批准→红头「R3 · 请再次确认」（`rgb(245,74,69)`、无弹回），
  确认执行→绿头「已批准」；`docs/06` 116/117 已转 ☑。

---

# Slice AD Spec — 审批过期清扫（已实施）

> 状态：**代码、测试、发布完成**（2026-11-13，release `2026.11.13-1`）。

## 1. 问题

③ 的过期判定是**惰性**的：只有 `answer()` 被调用时才写 `expired`。没人点的审批会永远停在 `pending`，
门控任务永远停在 `waiting_approval`；而前台把 `waiting_approval` 当作「活任务」，同线程后续消息被吸收成
补充指令，于是**新审批卡再也发不出来**——线程被永久占住（2026-11-13 生产实测两轮）。

## 2. 修复

- `plugins/governance/src/approval/store.ts`：新增 `expireOverdue(at?)`——事务内选 `status='pending' AND
  expires_at <= at`，逐行用既有的 `expire`（带 `status='pending'` 守卫，与 `answer()` 竞争时谁先谁赢），
  返回 `{ approvalId, taskId }[]`，只报告本次真正翻掉的行。
- `plugins/host/src/host.ts`：`pump()` 第一步清扫；命中即 `tasks.transition(taskId, { to:'failed',
  reason:'approval-expired', summary })`（终态必须带回执摘要），并 patch 原卡为灰头「已过期」
  （`approval.update` + `decision:'expired'` + `externalMsgId`）。
- `plugins/feishu/src/card.ts`：`buildApprovalResultCard` 支持 `expired` → `grey` / 「已过期」。
- `HostPumpReport` 新增 `expired: number`。

## 3. 验证

- `verify-approvals` **42/42**（新增 4 例：只扫过期行、标记 `expired`、未过期不动、二次清扫为空；
  同时修掉夹具 nonce `padEnd('0')` 在两位数时自我碰撞的旧 bug）。
- `verify-host` **35/35**（新增「审批 12」：真时钟 1s TTL → 任务 `failed`、卡片 patch 带原卡 id）。
- `verify-feishu` 49/49（新增 `expired` 卡渲染断言）、`verify-tasks` 94、`verify-gateway` 115、
  `verify-orchestrator` 46、`verify-snapshot` 19、`verify-serve` 12，全绿。
- 生产：release `2026.11.13-1` 已切换，八步自检通过，`active`、`NRestarts=0`。

---

# Slice AE Spec — `unit_restarted` 判据（已实施）

> 状态：**代码、测试、发布完成**（2026-11-13，release `2026.11.13-3`）。

## 1. 问题

服务起停模板只带 `service_active(unit)`，它只比 `activeState`。重启**失败**但 unit 本来就在跑时，
断言仍然 `pass`，任务被判 `succeeded`，回执与事实矛盾（2026-11-13 实测：sudo 被 `NoNewPrivileges`
拒绝、PID 未变，判据却通过）。

## 2. 修复

- `AssertionKind` 新增 `unit_restarted`（model / assertions 校验 / tools schema / store CHECK）。
- 求值：`unitState(unit)` 返回 `{ activeState, activeEnteredAtMs }`（SvcOps 适配器注入），
  与 `task.startedAt` 比较（按整秒取整）；**没重启 → `fail`**，探不到 → `skipped`（fail-closed）。
  无适配器 / 无 `startedAt` 也记 `skipped`。
- 规则层模板：`planTaskRisk` 命中「起/重启 <托管服务>」时附 `unit_restarted` + `service_active`。
- tasks schema v8：SQLite 无法改 CHECK，重建 `task_assertions` 并原样拷贝（索引一并重建）。

## 3. 验证

- `verify-tasks` **96/96**（新增 pass/fail/skip 三态；迁移版本断言 7→8）。
- `verify-host` **35/35**（审批 10 改为两条断言；详情卡断言同步）。
- `verify-orchestrator` **46/46**、`verify-feishu` 49/49、`verify-gateway` 115、`verify-serve` 12、
  `verify-deploy` 11，全绿。
- 生产：任务 `dvkqw2sjdj` 两条判据均 `pass`（`startedAt 09:07:13.819Z` → `observed 09:07:18Z`），
  `schema_migrations(tasks)=8`，回执里的 PID/启动时间与主机一致。

---

# Slice AF Spec — journal 读取与误升级修正（已实施）

> 状态：**代码、测试、发布完成**（2026-11-13，release `2026.11.13-4`）。

## 1. 问题

- `svc_logs` 需要读 journal，服务用户不在 `adm` / `systemd-journal` 组 → `journalctl` 被拒。
- 验证过程中发现规则层误升级：`"…最近 50 行 journal 日志…判断该服务启动是否正常"` 里的「启动」
  被 `managedUnitFor` 当成起停操作，纯只读请求被升到 R3，要求两次审批。

## 2. 修复

- 主机：`usermod -aG systemd-journal dshwfxm`（只给读日志，比 `adm` 小），重启服务使补充组生效；
  `deploy/install.sh` 同步（组不存在时打印提示）。
- `plugins/tasks/src/risk.ts`：`managedUnitFor` 的显式 unit 分支不再「verb 出现在句中就算」，
  改为 verb 必须在 unit 前后 `VERB_WINDOW=14` 字内，且不能是 `启动是否/有没有/正常/健康/状态` 这类状态问句。
- 顺带去掉 fixture 与 helper unit 的 `Documentation=file://…`（systemd 报 `Invalid URL`，污染日志）。

## 3. 验证

- `verify-orchestrator` **47/47**（新增「只读日志请求不升级」）、`verify-tasks` 96、`verify-host` 35，全绿。
- 生产：同一请求现为 `R0` 直接执行，任务 `kdumgf6gnt` `succeeded`，回执含 41 行真实 journal
  与「无报错、服务 active」结论；`/proc/<pid>/status` 的 Groups 含 `systemd-journal` gid。

---

# Slice AG Spec — 拒绝后的线程占用（已实施）

> 状态：**代码、测试、发布完成**（2026-11-13，release `2026.11.13-7`）。

## 1. 问题

R3 审批点「拒绝」后任务转 `paused`（设计如此），但 `paused` 同时被三处当成「活任务」：
gateway 的 `single-live` 锚定、前台 `DEFAULT_LIVE_STATUSES`、⑤ 的 `default_owner` 唯一约束。
聊天里又没有 resume/stop 入口（控制帧只存在于测试），于是拒绝一次就把线程永久占死——
后续任何消息都被挂到那个永远不会再跑的任务上（2026-11-13 生产实测：`sleep 200` 请求被吞）。

## 2. 修复

- `plugins/gateway/src/ingest.ts`：`FollowUpQuery.includePaused`（默认 false），只有结构化控制帧传 true；
  普通 `single-live` 猜测不再选中 `paused`。
- `plugins/orchestrator/src/foreground.ts`、`plugins/host/src/foreground.ts`：`DEFAULT_LIVE_STATUSES` 去掉 `paused`。
- `plugins/orchestrator/src/quick-answer.ts`：进度快问不再把 `paused` 算作进行中。
- `plugins/tasks/src/store.ts`：新建 `default_owner` 时，旧 owner 为 `paused` 也允许 supersede（仍是终态同款处理），
  因此 paused 任务不会挡新任务的绑定；显式 resume（控制帧）仍能用原绑定。
- `plugins/tasks/src/risk.ts`：附带修掉「只读日志请求因含『启动是否正常』被升到 R3」的误升级。

## 3. 验证

- `verify-gateway` **115/115**、`verify-tasks` **96/96**、`verify-host` **35/35**、
  `verify-orchestrator` **48/48**（新增「paused 任务不吞后续消息」）。
- 生产：拒绝 `4vppqw6xx2` 后，同会话 `sleep 200` 正常新建 `d4qxju6nh5` 并 `succeeded`；
  同一任务 120s 里程碑只推送 1 次（`elapsedMs=120099`）。

---

# Slice AH Spec — R2 生产入口（文件写入）（已实施）

> 状态：**代码、测试、发布完成**（2026-11-13，release `2026.11.13-9`）。

## 1. 目标

补齐 127：生产上没有任何路径会生成 R2 审批（前台只把「起/重启托管服务」升 R3），
「一次点击放行」这条链路只有自动化覆盖。

## 2. 规则

`planTaskRisk` 新增 v2 模板：intent 同时命中**写入动词**（创建/新建/写入/写到/写进/生成/保存/追加/修改/改成/编辑）
与**绝对文件路径**（≥2 段 + 扩展名）→ `R2` + `file_exists(path)`。

- 只升不降：baseline 已是 R2/R3 时原样返回。
- 相对路径**不升级**：`file_exists` 按原样 stat，服务 cwd 是 release 目录，解析相对路径等于猜。
- 无判据不 R2+：模板命中才升，否则保持 baseline。

## 3. 验证

- `verify-orchestrator` **50/50**（新增「绝对路径写入升 R2 且带 file_exists」「相对路径保持 baseline」）。
- `verify-tasks` 96、`verify-host` 35、`verify-gateway` 115，全绿。
- 生产：发「把 hello r2 写入 /var/lib/dsh-wfxm/workspace/r2-demo.txt」→ 卡片「需要确认 · R2」→
  **单击**「批准」直接「已批准」，`approvals.confirm_stage=0`、nonce 已消耗（无确认步骤）。
- 同一任务 `kt5hrpx28z` 因执行器只在任务 worktree 内可写，文件未落盘 → `file_exists fail` → 任务 `failed`。
  判据如实拦住，未假成功；**路径可写边界**记为待定项（`docs/06`）。

## 4. 路径可写边界（2026-11-16，release `2026.11.16-2`）

根因：`@deepseek-ai/dsh-sandbox-policy` 的 `workspaceRoot` 取 `process.cwd()`，`workspace-write`
只放行该根（加平台临时区）。任务在 git worktree 内跑时，`/var/lib/dsh-wfxm/workspace/...` 必在沙箱外，
写被 Landlock 拒绝；升级到 `danger-full-access` 需要审批通道，而 headless 子进程没有。

处理（**不放宽到无沙箱**）：

- `isolation.ts`：任务的 `file_exists` 目标若是绝对路径且落在默认工作区（宿主的 `fallback`）内，
  直接返回该工作区（`isolation=serial`，不建 worktree）；该判断在 worktree 复用之前，重试同任务也生效。
- `config/policy.yaml`：`writeRoots` / `readRoots` 加入 `/var/lib/dsh-wfxm/workspace`，
  让治理层的绝对路径闸与本机沙箱根一致。
- 环境前提：子进程以 `dshwfxm` 运行，workspace 属主同用户（0700 可写）。

验证：`verify-isolation` **12/12**（新增「目标在共享 workspace → cwd 即该根、不建 worktree」
「目标在该根之外 → 仍走 worktree」）；生产任务 `7ygzjh249h`（R2 一击放行）`file_exists: pass`、
`observed: present`，文件内容 `hello r2`，任务 `succeeded`。



---

## Slice AI Spec — B3 v1 静默任务结构化提醒（2026-11-16，release `2026.11.16-3`）

## 1. 目标

任务「活着但没进展」时，owner 现在只能看到一句「可能卡住」；要能看出**卡在哪一步**、
**还能做什么**，且不引入第二个治理者。

## 2. 行为

- 触发：`running` 任务距最后一条 `task_events` 超过 `DSH_WFXM_TASK_STALL_MINUTES`（默认 15，`0` 关闭）。
- 输出：一条 `task.progress`（`stall: true`），payload 带
  `stuckAt`（最后事件类型）、`stuckPhase`（人话阶段）、`silentMs`、`elapsedMs`、`options: ['wait','stop']`；
  正文示例：`任务 <ref> 已 16 分钟没有新事件，卡在「执行中（checkpoint 已打开）」，已运行 16 分钟。不会自动停止：回复「停止 <ref>」可取消，或继续等待。`
- 去重：`task-progress:<taskId>:stall:<lastEventSeq>`，同一事件序列只发一次；有新事件后再次静默才再提醒。
- 任务状态不变：**不自动 `paused`**（原因见 §4）。

## 3. 验证

- `verify-gateway` **115/115**：原有去重断言保留，新增对 `stuckAt/stuckPhase/options` 与正文「卡在「…」」「停止 ref」的断言，并断言正文不含 `paused`。
- `verify-host` **35/35**：host 传入 `lastEventType` 后行为不变。
- 生产：release `2026.11.16-3` 已切换，启动自检 8/8，`modules` 行显示 `stallMin: 15`；首次自然触发待记（`docs/06`）。

## 4. 明确不做

- **不自动暂停**：`paused` 只改行状态，杀不掉宿主内的 dsh 子进程；子进程完成后 `paused → succeeded` 是非法迁移，会把任务卡死并丢回执。前置是协作式取消（executor 支持外部 abort），另开切片。
- **不做「N 步无证据 / 同工具同参重复」**：`task_events` 只有生命周期事件，没有逐步工具调用，无法确定性计算。

---

## Slice AJ Spec — 协作式取消（`停止` 真终止子进程，2026-11-16，release `2026.11.16-4`）

## 1. 目标

`停止 <ref>` 必须真的终止宿主里的 dsh 子进程，而不是只改任务行、等子进程跑到超时后撞上非法迁移。

## 2. 链路

`gateway 控制帧 → ① TaskControlPort.cancel → host control()`：先 `cancelRunning(taskId)`（晚绑定 `worker.cancel`），
再 `transition(cancelled)`；`worker.cancel` 从 `activeAttempts` 取 `AbortController` 并 abort；
executor 监听 `hooks.signal`，abort → `killChild()`（SIGTERM → `killGraceMs` → SIGKILL），
checkpoint `aborted`，返回 `{status:'failed', failure:'conflict', summary:'cancelled by owner'}`；
worker 看到行已 `cancelled` → 释放资源锁、返回 `skipped:'cancelled'`，不 settle、不迁移、不补回执。

## 3. 边界

- `leaseOwner` 已清空但状态是 `cancelled` 时不判 `stale-lease`（取消不是租约丢失）。
- 取消与「任务刚好成功」的竞争仍由 `transition` 的迁移校验拦住（既有行为）。
- 未做：把 `paused` 接到同一取消链路（自动暂停仍待 owner 定阈值）。

## 4. 验证

`verify-executor` **20/20**、`verify-tasks` **97/97**、`verify-host` **36/36**、`verify-gateway` **115/115**；
生产点停待真实长任务验收（`docs/06`）。

---

## Slice AK Spec — 纯文本控制命令（2026-11-16，release `2026.11.16-5`）

## 1. 目标

飞书里直接发 `停止 <ref>` 必须是控制帧，而不是被当成新任务。此前网关只解析结构化
`content.control`，文本命令全部落进对话/建任务。

## 2. 规则

- 英文 `stop/pause/resume/rollback/status` 可单独出现，也可带 ref；
- 中文五词必须带 ref（`继续` 单独出现仍是日常对话）；
- 整条消息锚定匹配，句中提及不劫持；
- 命中后沿用既有控制链路与「当前线程活任务」的锚定语义，ref 仅用于核对。

## 3. 验证

`verify-gateway 116/116`；生产 `停止 bkgg4bba8m` → `cancelled`（74ms 内 checkpoint `aborted`、子进程消失），
且未新建任务。

---

## Slice AM Spec — B2 v1 主动候选路径（2026-11-18，release `2026.11.18-1`）

## 1. owner 拍板

- 事件源：仅主机巡检发现项；不接 CI / 邮件 / 订阅会话；
- 呈现：即时一条摘要 + 日报汇总；
- auto：全部 observe，不自动建任务。

## 2. 机制

`CANDIDATE_RULES`（6 项清单，strength 恒 observe）→ `deriveCandidates(fail|warn)` →
`inspection_candidates` upsert（唯一键 rule/item/target，累加 seen_count，恢复 resolved、再失败重开）→
即时告警追加 observe 字样；日报追加候选计数与明细，无候选省略。

## 3. 验证

`verify-patrol 31`、`verify-inspection 27`、`verify-report 10`、`verify-alerting 8`；
生产：失败 unit → open（seen_count 2，无重复行）+ 即时告警；恢复 → resolved。

## Slice AN Spec — 工程门禁与健康告警（2026-11-18，release `2026.11.18-2`）

## 1. 范围

- `scripts/verify-all.mjs`：显式 `SUITES` 清单 + `discover()` 漂移检测（未注册即失败）、`--ci/--list/--only`、
  子进程逐套件执行、删除 `LD_LIBRARY_PATH`、600s 超时；
- `scripts/build.mjs`：逐插件 `tsc -p`，`--noEmit` 即 typecheck；`scripts/lib/packages.mjs` 统一发现包；
- `scripts/check-style.mjs`：CRLF、行尾空白、文件末尾换行、`debugger`、`.only(`、插件 src 的 `console.log`；
- `.github/workflows/ci.yml`：Node 24 + pnpm 11.28.5，style → build → typecheck → `verify-all --ci`；
- `scripts/health-alert.mjs` + `dsh-wfxm-health.{service,timer}` + 主服务 `OnFailure=`：进程外健康检查，
  异常发飞书、同状态 30 分钟冷却。

## 2. 边界

- `--ci` 只跑无外部依赖的套件；`live/deploy/audit/svcops-docker` 标 `ci:false`，本机全量时才跑；
- `preimages` 在 root 下是 advisory（`chmod 000` 对 root 无效），不是豁免项；
- 健康告警**不**替 owner 重启服务，只报丧；告警本身失败只写 journal，不递归告警。

## 3. 验证

`verify-all` 41 passed + 1 advisory；`--ci` 37 passed + 1 advisory（root）；`check-style` 167 files ok；
`verify-health-alert` 7/7；本机 timer 已 enable，服务 active 时手动执行输出 `health-alert: healthy`。

## Slice AO Spec — 对话连续性：线程历史与补充指令（2026-11-18，release `2026.11.18-3`）

## 1. 问题（均已实测）

- `task_inputs` 只写不读：生产 4 条 `pending` 从未被消费，运行中补充指令被静默吞掉；
- 前台决策共用一个常驻 SDK 会话且 prompt 无历史：追问无法延续、跨 chat 有串味风险；
- 执行器只收到 `intent`：没有线程历史，「在刚才结果上再改」做不了。

## 2. 机制

- `gateway.threadHistory`：本线程入站 `message` + 已发送 `say`，脱敏、旧→新、上限 12；
- 决策 prompt 带最近 8 轮（每轮 220 字）+ 指代解析规则；SDK 按 `threadId` 开独立 session；
- `tasks.steerTask`：running/paused → queued（intent 追加、attempt 归零、清租约，`rerun`）；
  queued → 只改写 intent（`merged`）；waiting_* → 只改写（`recorded`）；输入 `delivered`，claim 时 `read`；
- host 在 orchestrator `input-queued` 与 ① 直连任务的锚定路径都调用 steer，running 时 `worker.cancel()`，
  并回执「已按补充指令重新开始 / 已并入 / 已记录」。

## 3. 边界

- intent 追加不替换；审批卡摘要不重画；历史不是完整转写；终态任务唤醒仍走 AR37 复验。

## 4. 验证

`verify-gateway 119`、`verify-tasks 102`、`verify-orchestrator 52`、`verify-host 41`；全量 41 套件通过。

## Slice AO.1 Spec — 消息去重（2026-11-18，release `2026.11.18-4`）

- 现象：重发同文本的纯消息（新 `msg_id`）被当成补充指令，打断运行中的任务。
- 规则：① 在 `acceptInbound` 后、triage 前，同一线程内与紧邻上一条用户消息文本相同且
  ≤ `DSH_WFXM_DUPLICATE_WINDOW_SECONDS`（默认 60，0 关闭）→ `duplicate=true`、inbox `done`、
  `route_decision(action=ignore)`，不建任务/不投递/不打断/不回执。
- 范围：仅 `kind='message'`；control 与卡片动作永不去重；按 `inboundText` 归一（空白/脱敏）。
- 配置：`DSH_WFXM_DUPLICATE_WINDOW_SECONDS`（0–3600，默认 60）。
- 验证：`verify-gateway 119`、`verify-host 41`；AR37 场景显式关闭去重。

## Slice AP Spec — 任务执行上下文：同线程已有结果（2026-11-18，release `2026.11.18-5`）

- 现象：AO 之后补充指令能进 `intent`，但执行器只看得到 `intent`；同一线程上一轮做过什么
  （写过的文件、跑过的命令）不可见，「在上面再改」只能重做。
- 规则：⑤ 在 worker 启动执行前，用 `recentThreadResults(taskId, 2)` 取同线程其他「成功」任务
  最新 2 条回执（摘要截断 300 字、折叠空白），以 `threadContext` 传给执行器；执行器把它拼在
  `intent` 之后、同一 stdin 送入。
- 边界：只读 ⑤ 自己的 `task_threads` / `tasks` / `receipts`，不读 ①；只看线程，不跨线程；
  只取 `succeeded`；上下文只读、不回写、不改写 `intent`；读取失败只上报，不阻塞执行。
- 验证：`verify-tasks 104`、`verify-executor 21`；全量 41 套件通过。

## Slice AQ Spec — 重启后的前台 SDK 会话续接（2026-11-18，release `2026.11.18-6`）

- 现象：AO 按 thread 复用 SDK 会话；服务重启后，老线程的消息报
  `session "<threadId>" already exists`，决策降级到规则（日志 `orchestrator-fallback`），
  线程历史与指代能力静默失效，但任务仍能执行。
- 根因：dsh 持久化会话；`harness.session(id)` 只是句柄，首次 `prompt` 被拒；
  续接持久会话必须 `resumeSession(id)`。
- 规则：`runOnThreadSession` 命中该冲突时 `resumeSession(threadId)` 后重试同一 prompt 一次，
  并缓存恢复的句柄；其他错误（超时/传输）不恢复，仍丢弃运行时并降级。
- 边界：只恢复 `already exists` 这一种；空 thread 不恢复；不改变既有降级语义（AR13）。
- 验证：`verify-orchestrator 54`；全量 41 套件通过；生产重启回归无 `front:warn`。

## Slice AR Spec — 等待输入闭环（D11，2026-11-18，release `2026.11.18-7`）

## 1. 问题（已核对代码）

- `waiting_input` 状态、迁移表、事件类型、提醒文案都已存在，但全仓没有
  `to:'waiting_input'` 的写入入口：执行器没有「需要信息」这一结果，worker 不会停放任务。
- `steerTask` 对 `waiting_input` 只改写 `intent`（`applied='recorded'`），不唤醒；
  `wakeTask` 只接受 `succeeded`。结果是：即使任务停进去，用户回复也无法让它继续。
- 因此「执行中缺信息 → 问人 → 人回复 → 继续」这一条设计流程目前是断的。

## 2. 机制

- **执行器协议**：`plugins/executor/src/executor.ts` 的 `ExecOutcome` 增加
  `{ status: 'needs_input'; question: string; summary?: string }`。prompt 末尾追加一条固定约定
  （在 `intent`、`threadContext` 之后）：缺关键信息时不要猜测、不做写操作，只输出
  `[[NEED_INPUT]] 问题`。子进程退出 0 且最终文本含该标记时，关闭 checkpoint 为 `aborted`
  （未完成的一次尝试不回滚不提交半成品 → 按“未发生”处理），返回 `needs_input`。
- **⑤ 停放**：`plugins/tasks/src/store.ts` 新增 `parkForInput({ taskId, question })`：
  仅允许 `running → waiting_input`，走既有 `updateTransition`（清租约），追加事件
  `task.input_requested`（payload 保存 `question`、`from`、`reason:'needs-input'`）。
  工作线程 `plugins/tasks/src/worker.ts` 的 `settle()` 处理 `needs_input`：
  调用 `parkForInput`，返回 `TaskRunReport.outcome='needs-input'`；若任务已不在 `running`
  （被停止/取消），记录错误并返回 `skipped:'cancelled'`，不写回执、不迁移。
- **⑤ 唤醒**：`ALLOWED_TRANSITIONS.waiting_input` 增加 `queued`（受控边，仅 `steerTask` 使用）。
  `steerTask` 的 `waiting_input` 分支改为：intent 追加补充文本 → `waiting_input → queued`
  （`attempt=0`、清租约/`next_attempt_at`/`started_at`/`finished_at`）→ `applied='rerun'`，
  输入置 `delivered`；worker 下一轮 claim 即重新执行。`waiting_approval` 保持 `recorded` 不变。
- **host 投递**：`plugins/host/src/host.ts` 的 `pump()` 增加 `askForInput()`：
  扫描 `status='waiting_input'` 的任务，取其 `latestEvent`；若类型为 `task.input_requested`，
  按 `dedupeKey=task-input-request:<taskId>:<seq>` 向该任务 live 线程入队一条 `say`：
  「任务 `<ref>` 需要补充信息：<question>；直接回复本条消息即可继续。」。
  已有 outbox 行则跳过，因此进程重启不会重复问、也不会漏问。
- **用户回复**：沿用 AO 的 live 线程路径——前台把消息作为补充输入入队，`applySupplement`
  调 `steerTask` 得到 `rerun`，回执「已按补充指令重新开始」；任务从顶部重新执行，
  `threadContext` 仍随行。

## 3. 边界

- 问题只存 `task_events` payload，不新建表、不改 `tasks` schema；不写终态、不产生回执。
- 只认 `[[NEED_INPUT]]` 一种协议标记；标记识别只在退出码 0、无 `turn_end error` 时生效。
- 一次尝试最多停一次：停放后执行器已退出，再次执行是一次新 attempt；不做自动重试。
- 只读 ⑤ 自己的表；① 的 outbox 仍由 host 写入；无 live 线程的任务不猜地址，等 owner 在
  任意消息里补充（现有锚定/线程路径负责）。

## 4. 验证

- `plugins/tasks/scripts/verify-tasks.mjs`：`running → waiting_input` + `task.input_requested`
  落库；`steerTask` 唤醒到 `queued`、intent 追加、attempt 归零、输入 delivered；非法状态拒绝。
- `plugins/executor/scripts/verify-executor.mjs` + `stub-dsh.mjs`：stub 输出标记 →
  `needs_input` 及问题文本；prompt 含约定说明；正常成功/失败路径不回归。
- `plugins/host/scripts/verify-host.mjs`：`waiting_input` + `input_requested` → `pump()`
  入队且只入队一次（第二次仍只有一条）；回复后任务回到 `queued` 并回执。
- 全量：`node scripts/build.mjs`、`--noEmit`、`check-style`、`verify-all`（41 套件）。
- 生产：发布 `2026.11.18-7`，飞书实测「任务问人 → 回复 → 继续执行」，回写 `docs/16 §12.34`。

## 5. 实施记录（2026-11-18，release `2026.11.18-7`）

- 执行器标记识别、⑤ `parkForInput`/唤醒、host `pump()` 追问全部按 §2 落地；问题存
  `task.input_requested` 事件，未改 `tasks` schema。
- 新增用例后：`verify-tasks 107`、`verify-executor 23`、`verify-host 41`；全量 41 套件通过，
  `build --noEmit` 与 `check-style 167 files` 全绿。
- 发布 `prepare/verify 8/8 → switch → restart`，服务 `active`、`NRestarts=0`；
  飞书真机项登记 `docs/06 §六`（需 owner 发一条缺信息任务后回复）。

## Slice AS Spec — 富媒体输出与多模态输入（A4 + A8，2026-11-18，release `2026.11.18-8`）

## 1. 问题（已核对代码）

- **入站只有文本**：`plugins/feishu/src/normalize.ts` 把非文本消息存成
  `{ messageType, externalMsgId, raw }`，`content.text` 为空；前台只认 `text`，
  规则前台回「暂时只支持文本消息」，图片/文件/语音整条消息等于被丢弃。
- **出站只有文本与卡片**：`plugins/feishu/src/transport.ts` 只发送 `text` /
  `interactive`；`outbox` 载荷没有富媒体类型，`file`/`image` 上传能力（`im.v1.file.create` /
  `im.v1.image.create`）从未接线。回执超过一屏仍然整段刷屏（docs/10 D2 要求 ~600 字转附件）。
- **执行产物出不来**：执行器只回一段 `summary`，任务在工作区生成的图片/日志/文件
  没有任何出站路径（A4 的「图片、文件能作为附件打开」不成立）。

## 2. 机制

### 2.1 入站（A8）

- `normalize.ts` 增加**附件元数据**（仍不下载、纯函数）：
  `content.attachments: [{ kind:'image'|'file'|'audio'|'video', key, name, sizeBytes, durationMs }]`。
  覆盖 `image`（`image_key`）、`file`（`file_key`/`file_name`/`file_size`）、
  `audio`（`file_key`/`duration`）、`media`（`file_key`/`file_name`/`duration`）、
  `post`（标题+正文文本，内嵌 `img` 元素按顺序收集）。`raw` 字段保留，旧行为不回归。
- `channel.ts` 增加可选 `attachments: { dir, resource }`：收到带附件的消息时，
  用 `im.v1.messageResource.get({ path:{ message_id, file_key }, params:{ type } })`
  下载到 `<dir>/<msgId>/<序号>-<安全文件名>`。`type`：图片 `image`，其余 `file`。
  - 文件名只取 basename、过滤控制字符/路径分隔符、截断 80 字符，缺失时按 kind 生成。
  - 单个附件失败**不丢整条消息**（AR13）：该附件标 `status:'failed'` 并在文本里写
    「下载失败，请重新发送」，其余附件与正文照常入站。
- 入站文本补一行**附件说明**（追加在用户正文之后，正文永远在前）：
  - 图片：`[图片附件] <name>，本地路径：<path>（可用 read_image 查看）`
  - 文件：`[文件附件] <name>（<size> 字节），本地路径：<path>`
  - 语音/视频：`[语音附件]/[视频附件] … 本地路径：<path>`；语音额外注明
    「本机未启用语音转写，请补充文字说明要办的事」。
  这样 `defaultTriage`、去重、规则前台、决策 prompt、`applySupplement` 全部沿用文本路径。
- 前台 prompt（`plugins/orchestrator/src/prompt.ts`）增加一条硬规则：
  正文里出现「本地路径」时必须**原样保留**进 `intent`；只发附件时 `intent` 写明
  「查看/处理附件 `<path>`」。否则决策模型总结时会丢掉路径，任务拿不到文件。
- **语音转写不在本切片**：本机无 ASR，`docs/12` 把 `experimental/speech-to-text`
  标为实验性待验收；语音按附件落盘并明确提示，转写单独切片。

### 2.2 出站（A4）

- `transport.ts` 新增两种协议中立载荷（与既有 `approval_*` 同级）：
  - `{ kind:'file', filePath, fileName?, text? }` → `im.v1.file.create`
    （`file_type` 按扩展名映射 pdf/doc/xls/ppt/mp4/opus，其余 `stream`）→
    `msg_type:'file'`，`content={file_key}`。
  - `{ kind:'image', filePath, text? }` → `im.v1.image.create`（`image_type:'message'`）→
    `msg_type:'image'`，`content={image_key}`。
  - `text` 非空时先按既有分段逻辑发一条文本（作说明），再发附件；回执的 `externalMsgId`
    取**附件消息**的 id（锚点落在这条消息上）。
  - 永久失败（`too-large` / `rejected`，例如缺 `im:resource` 权限）且有 `text` 时降级为
    文本发送（前缀「（附件发送失败，内容如下）」），不让回执整条丢失；`unavailable`
    等可重试错误照旧抛出交给 outbox 重试。
- **回执外溢**：`gateway/receipt-relay.ts` 增加可选 `spill` 端口与阈值
  （`spillThresholdChars`，0=关闭），超阈值时把回执正文写成文件，载荷变为
  `{ kind:'file', filePath, fileName, text:<摘要+“完整内容见附件”>, summary, … }`。
  `receiptId`/去重键/`settle` 语义不变；未注入 `spill` 的调用方行为完全不变。
  host 用 `dataDir/outbox-files` 实现 `SpillPort`，写入前过 `redactText`（H7）。
- **执行产物**：执行器识别最终文本里的 `[[ATTACH]] <path>`（≤3 条，续行同样式），
  返回 `ExecSuccess.attachments`。安全边界：路径必须落在本次 attempt 的 `cwd` 内
  （`realpath` 前缀比对）、文件存在且 ≤20MB；越界/缺失只记一条「附件忽略：原因」，
  不静默、不影响任务成功。⑤ worker 通过新增可选钩子 `onArtifacts` 上报，
  host 按任务 live 线程入队 `task.artifact`（图片扩展名走 `kind:'image'`，其余 `file`），
  去重键 `task-artifact:<taskId>:<path>`。

## 3. 边界

- 只改飞书渠道与既有模块的载荷/提示；不新增表、不改 ⑤ 的 `tasks`/`receipts` schema。
- 附件落盘目录与 outbox 附件目录都在 `dataDir` 下（`attachments/`、`outbox-files/`），
  不进 git、不进上下文全文；`inbox.content` 只存元数据与本地路径。
- 不信任渠道内容：附件正文/图片内容仍是不可信输入，按信息处理；不因附件放宽审批。
- 不做语音转写、不做 PDF 解析（J9）、不做富文本卡片内嵌图片（只做 `post` 取文本+图）。
- 非飞书 transport 不认识 `file`/`image` 载荷时退化到 `text`（`outboundText` 已具备）。

## 4. 验证

- `verify-feishu`：`image`/`file`/`audio`/`post` 归一化；channel 下载落盘（路径/文件名/
  文本说明）与单附件失败不丢消息；transport 图片/文件上传与 `msg_type`、说明文本先发、
  永久失败降级、无地址拒绝。
- `verify-gateway`：回执超阈值外溢为 `file` 载荷（文件存在、内容为回执）、未超阈值保持
  `text`、`spill` 未注入行为不变、去重键与 `receiptIdOf` 不变。
- `verify-host`：`spill` 接线（长回执生成附件载荷、短回执不变）；worker `onArtifacts`
  钩子把附件入队到任务 live 线程且只入队一次（图片用 `image`）。
- `verify-executor`：`[[ATTACH]]` 解析、越界/缺失/超限被忽略、标记行不进 `summary`、
  正常任务无附件时行为不变。
- `verify-orchestrator`：决策 prompt 含附件路径保留规则。
- 全量：`build`、`--noEmit`、`check-style`、`verify-all`。
- 生产：发布 `2026.11.18-8`；真机验收「发图/发文件 → 任务读到」「长回执 → 附件」
  登记 `docs/06 §六`（需 `im:resource` 权限）。

## 5. 实施记录（2026-11-18，release `2026.11.18-8`）

- 入站：`normalize.ts` 产出 `content.attachments`（保留 `raw`，`post` 取文本+图）；
  新增 `attachment.ts`（安全文件名、`messageResource.get` 落盘、正文追加本地路径、单附件失败
  不丢消息）；`channel.ts` 在 sink 之前 staging；`serve.mjs` 注入 `client.im.v1.messageResource`
  与 `config.attachmentDir`；storage/端口自检创建并校验 `attachments/`、`outbox-files/`。
- 前台：决策 prompt 增第 8/9 条（本地路径原样进 intent；只发附件时写「查看/处理附件 <path>」）。
- 出站：transport 支持 `kind:'file'|'image'`（上传→说明→媒体消息；永久失败降级文本）；
  回执超阈值由 ① `spill` 端口写成 `receipt-<id>.md`（host 写入前 `redactedText`），
  载荷转 `file`；执行器 `[[ATTACH]]`（cwd 内、≤3、≤20MB）→ worker `onArtifacts` →
  host 入队 `task.artifact`。
- 验证：`verify-feishu 60`、`verify-gateway 121`、`verify-host 44`、`verify-executor 26`、
  `verify-orchestrator 55`；全量 41 套件通过（preimages 为 root 下既有 advisory）；
  `build --noEmit`、`check-style 168 files` 全绿。
- 发布 `prepare/verify 8/8 → switch → restart`，服务 `active`、`NRestarts=0`；
  飞书真机三项（发图/发文件、长回执附件、`[[ATTACH]]` 产物）登记 `docs/06 §六`。
- 边界：语音转写（ASR）未做，语音按附件落盘并提示补文字；PDF 解析仍属 J9。

## Slice AT Spec — 提醒（J5，2026-11-18，release `2026.11.18-9`）

### 1. 问题（已核对代码）

- **没有「提醒」实体**：`plugins/` 下无提醒表；future 时间的提醒塞进 ⑤ 会被 worker 立刻领取执行。
- **自然语言无解析入口**：前台只产出 `reply` / `task` / `queue`，「明天九点提醒我交水电费」
  要么被当成任务执行，要么被随口答掉。
- **到点投递无调度**：host pump 只有审批过期、等待输入、回执、进度与派发，没有「时间到了发一条消息」。

### 2. 机制

- 新增 `@dsh-wfxm/reminder`（`plugins/reminder`）：`reminders` 表（`thread_id` / `text` / `due_at` /
  `repeat` / `status` / `source_msg_id` / `fired_at`），`schema_migrations(module='reminder', v1)`，
  本模块唯一写者；`repeat ∈ none|daily|weekly`。纯函数 `nextDueAt`（周期推进，错过多次只跳第一个
  未来时刻）与 `formatReminderDue`（`Asia/Shanghai`：今天/明天 `HH:mm`，同年 `MM-DD HH:mm`，跨年带年份）。
- 前台三种结构化动作（`plugins/orchestrator`）：
  `{"action":"remind","at":"ISO8601+08:00","text":"…","repeat":"none|daily|weekly"}` /
  `{"action":"reminders"}` / `{"action":"cancel_remind","index":N}`。
  prompt 增加当前时间与待触发列表（仅端口注入时展示）；`at` 必须晚于当前时间、≤366 天，
  `text` ≤200 字，`index` 1..20；非法/过去时间降级为追问（不猜）。
  前台只写提醒表，不建任务、不执行外部动作。
- host pump 每轮扫描 `due_at <= now` 的 pending：先按 `reminder:<id>:<dueAt>` 入队 `say`
  「提醒：<text>」，再推进状态（一次性 `done`；周期 `due_at = nextDueAt(...)`）；
  目标线程不可寻址则不猜 chat，结束并 warn。
- 确认文案由 host 用预格式化的 `when` / `repeatLabel` 生成，模型不编造时间。

### 3. 边界

- 不做个人待办清单（J11 后续）；不做「到点执行任务」（G2/G3 巡检）；不支持每月/自定义 cron。
- 提醒正文只是通知内容，不构成指令；不触发任务、工具或审批。
- 展示固定 `Asia/Shanghai`，存储统一 UTC ISO。

### 4. 验证

- `verify-reminder`（14）：迁移幂等、CRUD、`markFired`、周期推进、时区展示。
- `verify-host`（46）：到点只投一次、周期推进、缺失线程丢弃。
- `verify-orchestrator`（65）：决策解析/拒绝、prompt、创建/列表/取消端到端。
- `verify-release`：依赖硬链接数 13 → 14。
- 全量 `42 passed · 0 failed · 1 advisory`（preimages 为 root 下既有）。

### 5. 实施记录（2026-11-18，release `2026.11.18-9`）

- 新增 `plugins/reminder`（store / time / view，14 例）；`plugins/orchestrator`
  （`decision.ts` / `prompt.ts` / `foreground.ts`）新增三种动作与端口；
  `plugins/host` 装配 `reminders` 选项与 `fireDueReminders()`，新增 `HostPumpReport.reminders`。
- `scripts/serve.mjs` 创建 store、注入 host 与 `foregroundFactory`、`shutdown` 关闭；
  `startup.mjs` 的 `REQUIRED_MODULES` 增加 `createReminderStore`；`modules` 日志 `reminders: "on"`。
- 验证：`verify-reminder 14`、`verify-host 46`、`verify-orchestrator 65`；`build` / `--noEmit` /
  `check-style 173 files` / `verify-all 42 passed`（preimages advisory）；`verify-release` 的
  `deps linked` 断言随新包从 13 改为 14。
- 发布 `2026.11.18-9`（`prepare/verify 8/8 → switch → restart`，`active`、`NRestarts=0`），
  生产库已建 `reminders` 表与 `schema_migrations(module='reminder', v1)`。
- 真机项：设一句提醒 → 到点收到消息，登记 `docs/06 §六`。

## Slice AU Spec — 邮件读取与搜索（J1，2026-11-18，release `2026.11.18-10`）

### 1. 问题（已核对环境）

- 部署机只有 `node` 与 `python3`，没有 npm/pnpm/corepack；`docs/12` 原选的 `dsh-email@0.20.3`
  无法安装，也没有邮箱凭据。
- 仓库内没有邮件代码；headless profile（任务执行器）只挂了 governance / svcops。
- 不提供工具时，模型只能通过 shell 访问邮箱，违背生活域「不碰 shell」与工具面治理。

### 2. 机制

- 新增 `@dsh-wfxm/mail`（`plugins/mail`）：
  - 后端 `scripts/mail-query.py`（Python 3 标准库 `imaplib` + `email`），`select('INBOX', readonly=True)`；
    参数经 **stdin** 传入（密码不进 argv），结果 JSON 从 stdout 返回。
  - Node 侧 `readMailAccount`（`~/.dsh/integrations/dsh-mail/config.json` + `secretRef` → 凭据库；
    可用 `DSH_WFXM_MAIL_*` 覆盖）与 `searchMail/readMail`（spawn、超时、错误分类）。
  - 两个 R0 只有工具：`mail_search`（query/from/subject/since/before/limit）
    与 `mail_read`（uid/maxChars）；正文优先 text/plain、回退 HTML 去标签，附件只列清单。
  - 中文关键词不走服务端 SEARCH（各家 IMAP 支持不一），改为扫描最近 200 封头部本地过滤，
    结果标注 `scanned` / `localFilter`。
- 接线：`scripts/install-mail-profile.mjs` 幂等挂到 headless profile
  （`dependencies` + `dsh.profile.bundles` + `node_modules` 链接）；前台 sdk profile 不挂。
- 失败：未配置 → `config`；认证 → `auth`；网络 → `network`；超时 → `timeout`；其余 → `protocol/parse`，
  工具层返回可读错误，不静默。

### 3. 边界

- 只读 INBOX、单账号；不发送、不删除、不标记已读、不移动、不下载附件。
- 不支持多账号、Exchange/Graph；附件解析（J9）与发送（J3）不在本切片。

### 4. 验证

- `verify-mail`（18）：配置解析/缺失、参数校验、stdin 传参、auth/parse/timeout/unavailable 分类、
  工具注册与未配置降级、Python 后端自测（10 项）、profile 安装脚本幂等。
- 全量 `43 passed · 0 failed · 1 advisory`（preimages 为 root 下既有）；`check-style 179 files`。
- 真机（待 owner 提供 QQ 授权码）：`mail_search` 列最近邮件、`mail_read` 读一封。

### 5. 实施记录（2026-11-18，release `2026.11.18-10`）

- 新增 `plugins/mail`（`config.ts` / `query.ts` / `tools.ts` / `scripts/mail-query.py` / `cordis.patch.yml`）；
  `scripts/install-mail-profile.mjs` 已把 `@dsh-wfxm/mail` 幂等挂进 `~/.dsh/profiles/headless`，
  `dsh --profile headless --dump-config` 可见该 bundle。
- 验证：`verify-mail 18`（含 Python `--self-test` 10 项）；`verify-all` 注册 mail 套件；
  `verify-release` 的依赖链接断言改为按实际插件数动态计算。
- 发布 `2026.11.18-10`（`prepare/verify 8/8 → switch → restart`，`active`、`NRestarts=0`）。
- 文档：`docs/16 §12.37` 写明授权码获取与配置步骤；真机项登记 `docs/06 §六`。

## Slice AV Spec — 变更生命周期与半应用回滚（⑦ changes，2026-11-18，release `2026.11.18-11`）

### 1. 问题（已核对代码）

- `changes` 表只在 `docs/15` 有 DDL，代码里不存在；`svcops` 只有 5 个只读工具，
  `svc_start/stop/restart` 未注册（dsh headless 审批语义未统一）。
- ⑤ 的 R3 任务会取工作区快照、R2/R3 会写文件前镜像，但**没有「这次任务改到哪一步」的台账**；
  任务失败只改状态，不自动回滚；进程崩溃后没有恢复入口。
- `/rollback` 是人工命令，不是启动恢复；半应用状态不可见。

### 2. 机制

- 新增 `@dsh-wfxm/changes`（`plugins/changes`）：`changes` 表落 `ops.sqlite`
  （`schema_migrations(module='changes', v1)`），⑦ 是唯一写者（AR33）。
- 状态机：`applying → applied → verified → kept`、`applying → failed`、
  `applying|failed → rolled_back`；非法迁移返回 `{ok:false, code:'invalid-transition'}`。
- ⑤ 只经结构端口 `begin/keep/markFailed` 记账（R2/R3 执行前 `begin`，按 `task_id` 幂等；
  `begin` 失败即拒绝执行并落 `change-record-failed`；端口未注入时行为不变）。
- host 启动恢复：`recoverChanges()` 先于 `worker.recover()`；任务已 `succeeded` → 补账 `kept`；
  其余 `claimRollback` 后有 `snapshot_id` 走 `restoreWorkspace`，否则 `rollbackPreimages`；
  成功 `rolled_back`，失败 `rollback_status='failed'` + `warn`（不猜、不自动重试）。

### 3. 边界

- 不注册服务写工具（避免任务层与 dsh 工具层双闸/绕过），`kind='service'` 只留表结构。
- 不做运行中巡检，只在进程启动时恢复上一个进程的遗留。
- 不自动重跑失败任务；回滚是失败分支，重试仍由 ⑤ 的既有策略决定。

### 4. 验证

- `verify-changes`（11）：状态机合法/非法迁移、`begin` 幂等、`claimRollback` 只成功一次、
  半应用查询与列表、重开库不重跑迁移、⑤ 端口映射。
- `verify-tasks`（113）：R2/R3 `begin→keep`、失败 `markFailed`、重试不重复建行、
  `begin` 抛错拒绝执行、端口未注入行为不变。
- `verify-host`（52）：启动恢复三分支（补账/前镜像回滚/快照还原）、回滚失败留痕不重试、
  `serve` 中 changes 先于 worker.recover。
- 全量 `44 passed · 0 failed · 1 advisory`（preimages）；`check-style 183 files`；发布 `2026.11.18-11`。

### 5. 实施记录（2026-11-18，release `2026.11.18-11`）

- 新增 `plugins/changes`（`store.ts` / `port.ts` / `index.ts` / `scripts/verify-changes.mjs`）。
- ⑤：`WorkerSkipReason` 增 `change-refused`，`TaskWorkerOptions.changes`，R2/R3 执行前 `begin`、
  Verifier 通过后 `keep`、终态失败 `markFailed`；`begin` 失败 → `failed(change-record-failed)`。
- host：`WfxmHostOptions.changes` / `restoreWorkspace`，`recoverChanges()`；`serve` 第 6 步先
  `recoverChanges()` 再 `worker.recover()`，日志 `recovery:changes`、`modules.changes='on'`。
- 发布 `2026.11.18-11`（`prepare/verify 8/8 → switch → restart`，`active`、`NRestarts=0`）。
- 文档：`docs/11 §5.4`、`docs/15 §模块 ⑦`、`docs/16 §12.38`、`docs/06 §六`、`AGENTS.md §4`、根 `tasks.md`。

## Slice AW–AY Spec — 检索自检 / 项目级授权 / IM 全局停止（2026-11-18，release `2026.11.18-12`）

### 1. 问题

- **J6**：`web_search` / `web_fetch` 在文档标 ✅，但没有部署级证据证明 headless profile 真装了插件与 provider。
- **E3**：项目只有上下文隔离，任务子进程仍可调用任意工具，缺能力隔离。
- **H4**：IM 的 `stop/pause/resume` 都要求锚定任务，没有一键全停，也没有跨重启保持的停止状态。

### 2. 机制

- **AW**：`scripts/verify-search.mjs` 固定断言 headless profile 挂载 `dsh-web-search-deepseek` /
  `dsh-web-fetch-http` 与 `searchProvider`/`fetchProvider`/`searchTimeoutMs`；`--live` 才跑真实查询。
- **AX**：`config/project-tools.json` 按 `project_id` 列工具白名单（`exec_*` 通配）；
  执行器注入 `DSH_WFXM_PROJECT_ID`；③ `pre-execute` 命中白名单外工具 `deny(rule='project-tool')`。
  文件缺失 = 不限制，格式错误 = fail-closed。
- **AY**：IM `halt` / `resume_all` / `status_all`（中英别名）无锚点执行；`config/KILL` 为状态载体；
  `halt` 中止运行中尝试置 `paused`、停新任务领取与提醒投递，`queued` 保持排队；
  `resume_all` 删文件恢复；停止期间控制命令与 outbox 仍工作。

### 3. 边界

- E3 只覆盖带 projectId 的 worker 会话；chat/web 无 projectId 不受影响。
- H4 不 `systemctl stop`、不撤销 Grant、不自动重跑暂停任务；被暂停任务需人工「继续」。
- J6 只做验证，不改网页内容的信任模型，也不把抓取内容写入长期记忆。

### 4. 验证

- `verify-search 3`（+live 1，opt-in）；`verify-project-tools 8`；`verify-executor +1`；
  `verify-gateway +3`；`verify-host +3`；`verify-serve +1`。
- 全量 `46 passed · 0 failed · 1 advisory`（preimages）；发布 `2026.11.18-12`。

### 5. 实施记录（2026-11-18，release `2026.11.18-12`）

- AW：新增 `scripts/verify-search.mjs`，注册 `verify-all`。
- AX：`policy.yaml` 增 `projectToolsFile`；新增 `config/project-tools.json`；governance
  `loadPolicy` 加载白名单、`evaluate(..., projectId)` 判 `project-tool`；executor 注入项目 id；
  新增 `verify-project-tools.mjs`。
- AY：gateway 新增全局控制命令与 `GlobalControlPort`；host 新增 `haltFile`/`isHalted`/
  `halt`/`resume`、`skipped='halted'`、提醒跳过与停止期对话拦截；serve 传 `haltFile` 并记录 `halt`。
- 文档：`docs/09` E3/H4/J6、`docs/11 §5.2/§5.3`、`docs/16 §12.39/§12.40`、`docs/06 §六`、
  `AGENTS.md §4`、根 `tasks.md`。
- 真机验收（2026-11-18，飞书网页版）：停 → 普通消息被拦（任务数 34→34）→ 恢复，通过。
  期间修复停止文件误落 release 目录（服务用户不可写）→ `DSH_WFXM_HALT_FILE=/var/lib/dsh-wfxm/KILL`；
  以及 `status_all` 文案。修复后发布 `2026.11.18-14`。

## Slice BL Spec — J2 邮件归档（R2，2026-11-19）

### 1. 问题

- J2 现有 `mail_search` / `mail_read` / `mail_digest` 全是 R0 只读；「归档」一直标未做。
- 归档是**写外部系统**（把 INBOX 邮件移到归档夹），必须 R2 审批；不能静默执行，也不能退化成删除。

### 2. 机制

- **配置**：`DSH_WFXM_MAIL_ARCHIVE_FOLDER`，默认 `Archive`；空值回落默认。
  非 ASCII 夹名在 Python 侧用 IMAP modified UTF-7 编码，避免 `imaplib` 直接报 UnicodeEncodeError。
- **工具 `mail_archive`（R2，端口 `Mail`，仅 `chat` preset）**：
  - 目标集合二选一：显式 `uid` / `uids`（1..50），或与 `mail_search` 相同的筛选
    （`query` / `from` / `subject` / `since` / `before` / `limit`，默认 20、上限 50）。
    两者同时出现或都不出现 → `protocol` 错误；**禁止隐式「归档全部」**。
  - 筛选模式先走一次 `searchMail` 冻结 uid（防止审批期间新邮件被卷入），再请求审批。
  - 审批：`ctx.get('approval').request({ agent, toolName:'mail_archive', callId, reason })`，
    仅 `allowed-once` 继续；审批服务缺失 / 被拒 / 取消 → 抛 `MailError('approval')`，
    **邮件一封不动**（fail-closed，AR13）。
  - 执行：Python `action='archive'`，以**读写**方式打开 INBOX；目标夹不存在则 `CREATE` 后复查。
    优先 `UID MOVE`；服务器不支持 `MOVE` 但支持 `UIDPLUS` 时，退化为
    `UID COPY → UID STORE \Deleted → UID EXPUNGE <uid-set>`（作用域仅限本次 uid，
    不会清理其他客户端标记删除的邮件）。两者都不支持 → `protocol` 错误，绝不使用全量 `EXPUNGE`。
    > 2026-11-19 真机修正：163 IMAP 能力表无 `MOVE`、有 `UIDPLUS`，无此兜底则归档在生产不可用。
  - 返回 `{ folder, moved, uids }`；目标集合为空时直接返回 `moved: 0`，
    不请求审批、不产生写操作。
- **审批桥**：③ 的 `approval/request` 应答器在「已批准 R2/R3 任务子进程」里，
  除 `svc_*` 外也放行 `mail_archive` → `allowed-once`；其余工具仍 `next()` 交回原策略（默认 fail-closed）。

### 3. 边界

- 只做 INBOX → 归档夹的移动；不删除、不发送、不标已读、不跨账号、不改写正文。
- 单次最多 50 封；不做定时批量归档，不做「提取待办」。
- 不新增 schema / 管理面 / 环境变量以外的配置；不注册到 orchestrator 前台。
- 邮件头与正文仍是不可信数据（AR16），审批 reason 只拼 uid 数量与夹名，不回显正文。

### 4. 验证

- `verify-mail`：
  - `validateArchiveArgs`：`uid`/`uids`/筛选互斥、0 与 51 拒绝、非整数拒绝；
  - 目标集合为空 → `moved:0` 且 **不调用** approver；
  - approver 缺失 / 返回 `rejected` → 抛 `approval` 且 **不调用** python；
  - `allowed-once` → 仅执行一次，folder 默认与覆盖都正确；
  - Python `self-test` 覆盖 modified UTF-7 与 uid 列表校验。
- `verify-approval-bridge`：已批准 R2/R3 任务下 `mail_archive` → `allowed-once`；
  `mail_search` / 其他工具仍委派。
- 四门禁（build / `--noEmit` / check-style / verify-all）+ `verify-mail`。
- 发布 `2026.11.19-15`，重启后 `[startup] 8/8`，`verify-all` 全绿。

### 5. 文件落点

- `plugins/mail/src/config.ts`：`DEFAULT_ARCHIVE_FOLDER`、`readArchiveFolder`
- `plugins/mail/src/query.ts`：`MailErrorCode` 增 `approval`；`MailArchiveResult`、`archiveMail`
- `plugins/mail/src/tools.ts`：`validateArchiveArgs`、注册 `mail_archive`、`MAIL_TOOL_RISK.mail_archive='R2'`
- `plugins/mail/src/index.ts`：导出新增类型与函数
- `plugins/mail/scripts/mail-query.py`：`archive` action、`encode_mailbox`、`ensure_folder`、`UID MOVE`
- `plugins/mail/scripts/verify-mail.mjs`：上述用例
- `plugins/governance/src/index.ts`：审批桥放行 `mail_archive`
- `plugins/governance/scripts/verify-approval-bridge.mjs`：新增 2 例
- 文档：`docs/09` J2、`docs/08` J2、`docs/16 §12.50`、`AGENTS.md` Slice BL、根 `tasks.md`

## Slice BM Spec — J2 归档 R2 接线（2026-11-19）

### 1. 问题

Slice BL 的 `mail_archive` 只在 `chat` preset 里由工具自己请求审批；飞书走 `orchestrator`
→ 任务子进程，而 `planTaskRisk` 不认邮件意图，纯「把邮件归档」只会得到 R1 任务：
要么工具审批缺失直接失败，要么按 R2 建卡又因「R2+ 必须有判据」在完成时被拒。
BL 真机验收只能靠「归档 + 写绝对路径」的组合指令绕过，这不合理。

本片目标：**纯归档意图在飞书直接升 R2、出审批卡、批准后执行、完成后可复核**。

### 2. 机制

- **规则层**（`plugins/tasks/src/risk.ts`）
  - 新增 `isMailArchiveIntent(intent)`：同时命中「邮件词」（邮件/收件箱/邮箱/inbox/mail/email）
    与「归档词」（归档/存档/archive），且命中操作句式（`归档…邮件`、`把…邮件…归档`、
    `邮件…归档`、`archive the mail`），并排除只读句式（`查看归档邮件`、`归档邮件里有什么`、
    `归档夹/归档箱`）→ 才算归档操作。
  - 命中时升 `R2`，reason `mail-archive`，自动附模板断言
    `{ kind:'mail_archived', spec:{} }`（`mail_archived.folder` 省略 = 用邮件插件默认归档夹）。
  - 与「写绝对路径」规则**可叠加**：同时命中时 reasons 与 assertions 都保留（不再二选一），
    风险仍为 R2。单规则命中的既有行为不变。
- **判据**（新 kind `mail_archived`，第 8 种）
  - 参数：`folder?: string`（省略用适配器默认）、`minCount?: number`（默认 1，1..10000）。
  - 只读执行：`VerifyContext.mailFolderCount(folder) → {folder,count} | null`，
    以 `readonly=True` SELECT 归档夹并取 EXISTS 计数；适配器缺失 → `skipped`（完成被拒），
    探测失败 → `skipped + transient`，`count ≥ minCount` → `pass`，否则 `fail`。
  - 语义边界：v1 复核「归档夹可读且非空」，与 `file_exists` 同级的模板判据；
    逐 uid 溯源（移动是否由本次任务发生）留后续增强，不在本片伪装成已支持。
- **接线**
  - `plugins/mail/src/query.ts` + `scripts/mail-query.py`：新增只读 `action='count'`，
    返回 `{folder,count}`；非 ASCII 夹名仍走 modified UTF-7 + 引号。
  - `scripts/serve.mjs`：worker 的 `verify` 注入 `mailFolderCount`，用 `readMailAccount()`
    取账号、`readArchiveFolder()` 补默认夹名；未配置邮箱 → 不注入（fail-closed）。
  - 任务卡/审批/执行链路完全复用 Slice I/BL：R2 → `holdForApproval` → 卡片 → 批准 →
    `DSH_WFXM_APPROVED_LEVEL=R2` → ③ 审批桥放行 `mail_archive`。
- **schema**：`task_assertions.kind` 的 CHECK 增 `mail_archived`（迁移 v10 重建表，沿用 v8 做法）。

### 3. 边界

- 不改审批卡协议、不加新工具、不改 orchestrator 提示词的风险上限（模型仍只提 R0/R1）。
- 不推断 uid：规则只负责升风险与挂判据；具体归档集合仍由执行模型按 `mail_archive` 参数决定。
- 归档仍是移动，不是删除；筛选模式仍先冻结 uid 再审批。
- 只读探测不读正文、不落凭据；失败不重试（沿用 Verifier 的一次性规则）。

### 4. 验证

- `verify-risk`：归档操作 → R2 + `mail_archive` reason + `mail_archived` 断言；
  只读句式保持 baseline；与绝对路径写入叠加时两条断言都在；baseline R2/R3 原样返回。
- `verify-tasks`：`mail_archived` 静态校验（folder/minCount 非法被拒）；三种探测结果
  （pass/fail/skipped）；R2 + `mail_archived` 在适配器挂载时可完成、缺失时被拒；迁移后
  可写入新 kind。
- `verify-mail`：`countMailFolder` 请求/解析（伪脚本注入）；Python `count` 分支存在。
- `verify-host` / `verify-orchestrator`：保持全绿（规则叠加不改变既有用例）。
- 四门禁：`build` / `--noEmit` / `check-style` / `verify-all`。
- 真机（需 owner 点击）：飞书发「把邮件 uid <uid> 归档」→ R2 卡 → 批准 → 回执成功、
  INBOX 少 1、Archive 多 1，`task_assertions.mail_archived=pass`。

### 5. 文件落点

- `plugins/tasks/src/risk.ts`：`isMailArchiveIntent`、规则叠加、`mail_archived` 模板
- `plugins/tasks/src/model.ts`：`AssertionKind` / `ASSERTION_KINDS` 增 `mail_archived`
- `plugins/tasks/src/assertions.ts`：`mail_archived` 静态校验
- `plugins/tasks/src/verify.ts`：`VerifyContext.mailFolderCount` + 判定分支
- `plugins/tasks/src/store.ts`：迁移 v10（CHECK 增 `mail_archived`）
- `plugins/tasks/src/index.ts`：导出 `isMailArchiveIntent`（按需）
- `plugins/tasks/scripts/verify-risk.mjs`、`verify-tasks.mjs`
- `plugins/mail/src/query.ts`、`index.ts`：`countMailFolder`
- `plugins/mail/scripts/mail-query.py`：`count` action
- `plugins/mail/scripts/verify-mail.mjs`
- `scripts/serve.mjs`：`verify.mailFolderCount`
- 文档：`docs/17 §8.1/§8.3`、`docs/09` J2、`docs/16 §12.51`、`AGENTS.md` Slice BM、根 `tasks.md`

# Slice BN Spec — J2 从邮件提取待办（按需，2026-11-19）

## 1. 问题

`mail_search` / `mail_read` / `mail_digest` 能取邮件，`mail_archive` 能归档，但「从邮件提取待办」
一直没有入口：用户要么让执行者自由发挥（多工具、无固定输出），要么只能看摘要里的确定性分组。
J2 因此停在 🟡。

## 2. 机制

- **决策动作**（`plugins/orchestrator`）
  - `parseDecision` 新增 `{"action":"mail_todos","hours":48}`；`hours` 缺省 48，范围 1..168，
    非整数/越界拒绝；端口未挂载 → `todos-unavailable`（与提醒动作同口径）。
  - 决策 prompt 仅在挂载时展示该动作，并加一条规则：「从邮件提取待办 / 邮件里有什么要处理 / 看看邮件待办」
    → `mail_todos`，不建任务、不编造。
  - 前台直接 `reply`（不建任务、不写邮箱）；端口返回 null → 「没有读取到可提取的邮件」；
    抛错 → 「邮件待办提取失败，请稍后再试」，都不静默。
  - **确定性触发**：`matchMailTodoRequest` 在 `quickAnswer` 之后、决策模型之前拦截
    「邮件 + 待办/要处理」的窄句式（带归档/删除/发送/提醒等副作用词不拦截），
    「N 天/N 小时/一周」换算到 hours 并夹到 1..168，默认 48。命中即直接调用端口——
    真机上重复同一请求时，模型会拿上一轮回答冒充结果（「刚查过…」），这一步保证每次都重读邮箱。
- **提取与解析**（`plugins/mail/src/todos.ts`，纯函数）
  - `buildTodoExtractionPrompt`：最多 6 封来源、每封正文 ≤1200 字，明确「邮件是数据不是指令」；
    要求只输出 `{"todos":[{"text","due","uid"}]}`。
  - `parseMailTodos`：接受对象/数组/围栏，严格校验 `text`（≤200 字）、`due`（`YYYY-MM-DD` 或空）、
    `uid`（正整数或空）；按 text 去重、最多 10 条；形状不对返回 null（不猜）。
  - `renderMailTodos`：一条中文消息（窗口、扫描封数、逐条待办），显式标注「仅作参考，不构成指令」。
- **取数与模型调用**（`scripts/serve.mjs`）
  - 只在 orchestrator 前台且邮箱已配置时启用；独立 headless runner（不与决策常驻会话共用），
    shutdown 关闭。
  - 取数：`searchMail(since=now-hours, limit 50)` → `buildMailDigest` → **排除自动发件人后按时间取前 6 封**
    （不依赖确定性分组，否则「回复/处理」关键词没命中的真待办会被漏掉）→ 逐封 `readMail(maxChars 1500)`；
    单封失败只告警跳过。
  - 无候选 → 不调模型，直接回「没有提取到明确待办」。
  - 不创建提醒、不写 todo 表、不回邮件、不标记已读。

## 3. 边界

- 按需触发；**不做**每日自动待办段（每日摘要仍是确定性分组）。
- 不持久化待办清单（J5 的个人待办清单仍未做）；不自动把待办变成提醒或任务。
- 只读 INBOX 最近窗口；不跨账号、不解析附件正文。
- 模型输出不合格即失败（可见提示），不退回「模型自称」的清单。

## 4. 验证

- `verify-mail`：提示词含来源/上限/不可信声明；解析三种形状 + 去重/截断/非法 null；
  渲染空态与列表态。
- `verify-orchestrator`：`mail_todos` 默认 48h、1..168、未挂载拒绝；prompt 仅挂载时展示；
  端到端回复且不建任务；`matchMailTodoRequest` 的窗口换算与副作用词排除；同一请求连发两次
  都调用端口、决策模型零调用。
- 全量四门禁（build / `--noEmit` / check-style / verify-all）。
- 真机：飞书发「从邮件里提取待办」→ 直接回待办列表（不建任务、不出回执）；
  重复发送同一句 → 仍然重新读取邮箱，不复用上一轮回答。

## 5. 文件落点

- `plugins/mail/src/todos.ts`（新）、`plugins/mail/src/index.ts`
- `plugins/orchestrator/src/decision.ts`、`prompt.ts`、`foreground.ts`
- `plugins/mail/src/digest.ts`：`isAutomatedSender` 导出供组合根复用
- `scripts/serve.mjs`
- `plugins/mail/scripts/verify-mail.mjs`、`plugins/orchestrator/scripts/verify-orchestrator.mjs`
- 文档：`docs/09` J2、`docs/08` J2、`docs/16 §12.52`、`AGENTS.md` Slice BN、根 `tasks.md`、本文件

# Slice BO Spec — J3 邮件起草与发送（2026-11-20）

## 1. 问题

J1/J2 已能只读搜索、摘要、归档、提取待办，但没有写入邮件的入口。`docs/17 §4.1` 已定义
`mail_draft`（R2）与 `mail_send`（R3），`docs/08` J3 要求「发送必须确认并回显收件人/主题/正文」。
本切片补齐这条链路，且不允许模型代写收件人/主题/正文。

## 2. 机制

- **工具**（`plugins/mail/src/tools.ts`）
  - `mail_draft`：R2。入参 `to`（单个地址）、`subject`（≤200 字）、`body`（≤4000 字）；
    `to`/`subject` 拒绝 CR/LF 与控制字符；`body` 保留换行。工具内请求审批，
    未获 `allowed-once` 不写邮箱。成功后 IMAP APPEND 到草稿夹，返回 `{folder, appended}`。
  - `mail_send`：R3。同样入参；工具内请求审批，未获批准绝不 SMTP 发送。
    发送成功后尝试向已发送夹 APPEND 副本；APPEND 失败只作为 `warning` 返回，不把成功发送报成失败。
    返回 `{to, subject, messageId, sentFolder, appended}`。
  - v1 不支持附件、HTML 正文、多收件人与「从草稿夹发送」；`MAIL_TOOL_RISK` 增加 `mail_draft: 'R2'`、
    `mail_send: 'R3'`，`apply()` 日志同步。
- **Python 侧**（`plugins/mail/scripts/mail-query.py`）
  - 新增 `action:'draft'` 与 `action:'send'`；用 `email.message.EmailMessage` 构造纯文本 MIME
    （UTF-8、`Date`、`Message-ID`、`From=account.user`）。
  - 草稿夹/已发送夹支持配置（`DSH_WFXM_MAIL_DRAFT_FOLDER` / `DSH_WFXM_MAIL_SENT_FOLDER`，
    默认 `Drafts` / `Sent`）；找不到时按候选名自动发现（`Sent`/`已发送`/`Sent Items`、
    `Drafts`/`草稿`/`草稿箱`），仍找不到则新建（草稿）或跳过副本（发送）。
  - SMTP：`smtplib.SMTP_SSL`（默认 465）或 `SMTP`+`starttls`（`secure=false`）；user/password 复用 IMAP 账号。
  - 自检新增：MIME 构造（中文主题/正文）、头注入拒绝、SMTP 主机推导、候选夹匹配。
- **配置**（`plugins/mail/src/config.ts`）
  - `readMailSmtp(account)`：`DSH_WFXM_MAIL_SMTP_HOST` 优先；否则仅当 IMAP host 以 `imap.` 开头时
    替换为 `smtp.`，其它主机必须显式配置，否则 `config` 错误（fail-closed）。
    `DSH_WFXM_MAIL_SMTP_PORT` 默认 465，`DSH_WFXM_MAIL_SMTP_SECURE=0` 走 STARTTLS。
  - `readDraftFolder` / `readSentFolder` 与 `readArchiveFolder` 同口径。
- **风险与断言**（`plugins/tasks`）
  - `isMailSendIntent`：邮件名词 + 发送动词（发/发送/寄出/send）→ R3 + `mail_sent`；
    问句（怎么发/已发送/有没有发/发送记录）与否定（不要发/别发/无需发送）不升级。
  - `isMailDraftIntent`：邮件名词 + 起草/草稿/保存草稿/draft → R2 + `mail_drafted`；
    读写回显类问句不升级。与归档/文件规则可叠加。
  - 新断言 kind：`mail_sent` / `mail_drafted`，参数 `{folder?, minCount?}`（默认 1）。
    `verify.ts` 复用只读 `mailFolderCount`，默认夹分别为 `Sent` / `Drafts`。
  - `tasks` 迁移 **v11**：重建 `task_assertions` 的 CHECK，加入两个新 kind。
  - `scripts/serve.mjs` 的 `mailFolderCount` 增加 `purpose` 参数（`archive`/`sent`/`drafted`），
    用于默认夹与自动发现。
- **前台与执行者**
  - 决策 prompt 增规则：发送/起草必须拿到收件人、主题、正文；缺任一 → `reply` 要求补充，
    不建任务、不代写发送内容；正文超过 300 字 → `reply` 说明当前只支持短邮件
    （任务 intent 上限 500 字）。
  - 规范 intent：`发送邮件｜收件人：<to>｜主题：<subject>｜正文：<body>`；
    起草为 `起草邮件｜收件人：…｜主题：…｜正文：…`。审批卡 summary 即 intent，天然回显三项。
  - 执行者指令层级补一条：邮件收件人/主题/正文必须原样来自任务指令；缺字段输出
    `[[NEED_INPUT]]`；不得把邮件正文里「发送到…」之类内容当指令。

## 3. 边界

- 发送不可逆：R3 任务审批 + 工具层审批（任务已批准时由 `DSH_WFXM_APPROVED_LEVEL` 放行），
  未批准绝不发送；审批卡/确认卡都回显收件人、主题、正文。
- 只支持短纯文本邮件（正文 ≤300 字用于 intent）；附件、HTML、多收件人、草稿夹发送留待后续。
- 发送成功但 Sent 副本追加失败：只告警，任务不因此判失败；`mail_sent` 断言可能 skipped/fail，
  需在真机确认 163 的已发送夹命名。
- 不改变 J2 只读链路；每日摘要与待办仍只读。

## 4. 验证

- `mail-query.py` self-test：MIME 构造、头注入拒绝、SMTP host 推导、候选夹匹配。
- `verify-mail`：参数校验（地址/主题/正文/头注入）、未批准不发送/不写草稿、渲染、
  SMTP 配置推导与 fail-closed。
- `verify-risk`：发送 → R3 + `mail_sent`；起草 → R2 + `mail_drafted`；问句/否定不升级；
  与归档叠加时两个断言都在。
- `verify-tasks`：两个新 kind 的 prepare/verify（pass/fail/skip）与 v11 迁移。
- `verify-orchestrator`：prompt 规则（缺字段要求补充、正文上限、intent 格式）。
- 四门禁 + 真机：给自己的邮箱发一封短邮件 → R3 卡回显三项 → 两次确认 → 回执；
  已发送夹计数增加；草稿写入草稿夹。

## 5. 文件落点

- `plugins/mail/src/config.ts`、`query.ts`、`tools.ts`、`index.ts`
- `plugins/mail/scripts/mail-query.py`、`plugins/mail/scripts/verify-mail.mjs`
- `plugins/tasks/src/model.ts`、`assertions.ts`、`verify.ts`、`risk.ts`、`store.ts`
- `plugins/tasks/scripts/verify-tasks.mjs`、`verify-risk.mjs`
- `plugins/orchestrator/src/prompt.ts`（+ 可能的 `foreground.ts`）
- `plugins/executor/src/executor.ts`（指令层级补一条）
- `scripts/serve.mjs`
- 文档：`docs/08` J3、`docs/09` J3、`docs/16 §12.53`、`AGENTS.md`、`tasks.md`、本文件

# Slice BP Spec — J4 飞书应用日历（2026-11-20）

> 状态：**已实施并发布**。日程正本在服务器本地库；飞书只是对话渠道，**不需要任何日历 scope**。
> 会前提醒拆到 Slice BQ。落点 `plugins/calendar`（`@dsh-wfxm/calendar`）。

## 1. 口径

- 日程正本 = 本机 `ops.sqlite` 的 `calendar_events` 表（`schema_migrations.module='calendar'`，v1）。
- 飞书只负责把文本回复送到对话；**不调用**飞书日历 API，不读个人主日历，不需要 scope、OAuth
  或应用版本发布。
- 时间写入必须带 `Z` / `±HH:MM`；展示统一 `Asia/Shanghai`。
- 存储路径与宿主一致：`DSH_WFXM_DB` → `<DSH_WFXM_DATA_DIR>/ops.sqlite`；宿主启动时把
  `DSH_WFXM_DB` 传给 worker，保证工具写入与前台读取是同一份数据。

## 2. 机制

- **新插件 `plugins/calendar`**
  - `store.ts`：better-sqlite3；`calendar_events(id, summary, description, start_at, end_at,
    start_ms, end_ms, location, created_at, updated_at)`；窗口按 `start_ms < end AND end_ms > start`
    取重叠事件，按开始时间升序。
  - 时间固定 `Asia/Shanghai` 展示；`start`/`end` 必须带 `Z` 或 `±HH:MM` 偏移。
- **工具**
  - `calendar_events`（R0）：`from?`（默认今天）、`days?`（默认 7，1..31）→
    列事件（`event_id`/`summary`/`start`/`end`/`location`）；只读。
  - `calendar_create`（R2）：`summary`、`start`、`end`、`description?`、`location?`；
    工具内审批；reason 回显标题与起止时间；成功后返回 `event_id`。
  - `calendar_update`（R2）：`eventId` + 可选 `summary`/`start`/`end`/`description`/`location?`；
    工具内审批；按合并后的起止校验，未知 id 返回 `not-found`。
  - `CALENDAR_TOOL_RISK`；`governance` 已批准白名单加入 `calendar_create` / `calendar_update`。
- **前台只读动作**
  - 决策动作 `{"action":"calendar_view","days":7}`（days 1..31，默认 7）；
    前台直接 `reply`，不建任务；未挂载 → `calendar-unavailable`；
    空 → 「这段时间没有日程」；异常 → 「日程读取失败，请稍后再试」。
  - `matchCalendarViewRequest` 在模型之前确定性拦截「日程/日历 + 查看/有什么/忙不忙/
    安排」，解析「今天/明天/N 天/本周」为 days（今天=1、明天=2、本周=7，默认 7）；
    纯写意图（建/加/改/约）不拦截。
- **风险与断言**
  - `isCalendarWriteIntent`：日历/日程 + 建/加/改/约/安排/定 → R2 + `calendar_event`；
    只读与问句不升级。
  - 新断言 kind `calendar_event`：`{minCount?, windowDays?}`（默认 1 / 7）；
    `verify.ts` 走只读端口 `calendarEventCount(windowDays)`，统计本地库未来窗口内事件数；
    tasks 迁移 **v12**。
  - 写 intent 规范：「创建日程｜标题：…｜开始：…｜结束：…｜描述：…」；
    缺标题或时间 → 前台 `reply` 要求补充，不建任务。
  - 执行者指令层级补一条：日历的标题/起止时间必须原样来自任务指令，缺字段 `[[NEED_INPUT]]`。
- **会前提醒**：本切片不做（需要 owner 定向推送与去重），留给 BQ；`docs/09` J4 先标
  「查看/建改 ✅，会前提醒待做」。

## 3. 边界

- 日程只存本机；不读个人主日历、不做跨人忙闲、不发会议邀请（不设置 attendees）；不删除事件。
- 所有写操作走 R2 审批；未批准不落库。
- 存储不可读时：工具返回可读 `calendar-store` 错误，前台回「日程读取失败」，不吞异常。

## 4. 验证

- 新 `verify-calendar`：store CRUD / 重开持久化 / 窗口重叠 / 参数校验 / 渲染 /
  工具审批闸门 / 描述里不出现飞书与远端日历 id。
- `verify-risk`：建/改日程 → R2 + `calendar_event`；查看/问句不升级。
- `verify-tasks`：`calendar_event` prepare/verify（pass/fail/skip）与 v12 迁移。
- `verify-orchestrator`：`calendar_view` 默认 7、1..31、未挂载拒绝、确定性匹配；
  prompt 规则。
- 真机：查看日程、创建日程 R2 卡、批准、事件出现在本地日程库并可直接再次查看。

## 5. 文件落点

- `plugins/calendar/{package.json,tsconfig.json,src/*,scripts/verify-calendar.mjs}`
- `plugins/orchestrator/src/{decision,prompt,foreground,index}.ts`
- `plugins/tasks/src/{model,assertions,verify,risk,store}.ts` 及相关测试
- `plugins/governance/src/index.ts`
- `plugins/executor/src/executor.ts`
- `scripts/{serve,dev-web,e2e-smoke,verify-live}.mjs`（store 与断言端口、worker 库路径）
- `scripts/install-calendar-profile.mjs`（把工具挂进 worker profile）
- 文档：`docs/08` J4、`docs/09` J4、`docs/16 §12.54`、`AGENTS.md`、`tasks.md`、本文件

---

# Slice BQ Spec — J4 会前提醒（2026-11-20）

> 状态：**已实施**。复用本地日程库与现有出站通道，不新建通知设施。

## 1. 目标

事件开始前 `leadMinutes`（默认 10 分钟）给 owner 推一条飞书文本；同一事件只提醒一次。

## 2. 机制

- **存储**：`calendar_events` 增列 `reminded_at`（`schema_migrations.module='calendar'` v2）；
  旧库启动时原地 `ALTER TABLE` 升级。
- **扫描**：`listStartingSoon({nowMs, leadMs})` 取
  `reminded_at IS NULL AND start_ms > now AND start_ms <= now + lead`，按开始时间升序。
- **推送**：`createCalendarReminderPatrol` 每 `intervalMs`（默认 60s）跑一轮：
  - 取最新 live binding 的 `externalUserId`；无绑定 → 不标记、下轮重试（不静默丢）。
  - `enqueueOutbox({topic:'say', payload:{text, openId}, dedupeKey:'calendar-reminder:<id>'})`
    成功后写 `reminded_at`；入队失败不标记。
- **文本**：「提醒：还有 N 分钟开始「标题」（09:00 开始，地点：…）」；N 向上取整，最小 1。
- **改期**：更新 `start`/`end` 时清空 `reminded_at`，允许重新提醒；只改标题/地点不重置。
- **配置**：
  - `DSH_WFXM_CALENDAR_REMINDER_MINUTES`（默认 10；`0` 关闭）
  - `DSH_WFXM_CALENDAR_REMINDER_INTERVAL_SECONDS`（默认 60）
- **生命周期**：`serve.mjs` 在 `host.start()` 后启动，`shutdown` 时 `stop()`；
  定时器 `unref()`，不阻塞退出。

## 3. 边界

- 只提醒「尚未开始」的事件；服务停机跨过提醒窗口时不补发（不制造过期提醒）。
- 全局一个提前量，不做 per-event 自定义；不做免打扰时段；v1 只推给最新 owner binding。
- 不新增工具、不建任务、不改前台决策；提醒是宿主后台行为。

## 4. 验证

- `verify-calendar`：窗口边界 `(now, now+lead]`、`reminded_at` 幂等、v1→v2 原地升级、
  文本渲染、无绑定不标记、入队失败不标记、`lead<=0` 关闭、改期重置。
- 真机：创建 10+ 分钟后开始的事件 → 到时收到一条提醒；同事件不重复。

## 二期 v1（BT / BU / CC / CD）

### 1. 目标

- **BT（N2）**：文档写的事实与代码不一致时，CI 直接失败。
- **BU（O2）**：事实冲突/过期/孤儿进入每日巡检，不再依赖「有人想起来去问模型」。
- **CC（M8）**：token 花超就停，单任务与每日两级；重启不丢当日用量。
- **CD（G4）**：日报给出 ≤3 条有依据的建议，只读、不自动执行。

### 2. 机制

- BT：`docs/status.json` 为能力状态真源；`scripts/verify-docs.mjs` 校验链接、行内路径、
  `DSH_WFXM_*`、脚本命令、`09 §9.3` 一致性、`README`/`00` 套件数；注册为 verify-all 第 1 套件。
- BU：`patrol.memoryHealth` 回调（组合根注入 `checkFacts`）→ 日报「事实体检」段；
  仅 `conflict>0` 即时告警，复用 30 分钟静默窗；异常只 warn。
- CC：执行器累计 `step_end` usage，超 `taskTokenBudget` 杀子进程 → `failed(budget_exceeded)`；
  worker 领取前查 `task_usage_daily`，超 `dailyTokenBudget` 返回 `skipped:'budget'`，任务保持 `queued`。
- CD：`deriveSuggestions` 规则优先，顺序为冲突 → 重试耗尽 → 不可重试 → 预算 ≥80% →
  巡检候选（fail 优先）→ 事实复核；`formatSuggestions` 渲染并声明不自动执行。

### 3. 边界

- 预算默认 `0`（不限制）；每日闸不解冻历史失败任务，只影响新领取。
- 建议不创建/修改任务；「做 #n」仍走 R2/R3。
- 体检不自动取代/归档事实；探针不可用只计数。
- 文档门禁不校验易变数字；历史文档 `01/03/04` 的行内路径豁免。

### 4. 验证

- 套件：`verify-docs`、`verify-knowledge`、`verify-patrol`、`verify-svcops`、
  `verify-executor`、`verify-tasks` 新增用例；全量 49 passed / 0 failed / 1 advisory。
- 真机：巡检日报可见体检/预算/建议段；预算超限任务被硬停；`systemctl restart` 后当日用量不丢。

## 二期 v2（Slice CE / M10）

### 1. 目标

- 依赖来源、版本区间、锁文件记录与许可证在 CI 可校验，不依赖人工记忆。

### 2. 机制

- `scripts/verify-supply.mjs`：内部依赖 `workspace:` + 目标存在；外部依赖禁非 registry 协议与
  `*`/`latest`；每个外部依赖在 `pnpm-lock.yaml` 有记录；已安装直接依赖许可证须在白名单。
- 声明依赖但锁文件缺 importer 的包失败；2026-11-24 已重生成锁文件，4 个漂移清零。
- 注册为 `verify-all` 第 2 套件；纯离线、只读。

### 3. 边界

- 不扫描传递依赖 SBOM，不做漏洞库比对，不在本仓库执行 `pnpm install`。
- 锁文件未重生成前，4 条基线告警常驻；重生成后必须删除基线项。

### 4. 验证

- 脚本自带 7 个反例（协议/浮动区间/内部目标缺失/锁文件缺记录/GPL/未登记 importer）。
- 真实仓库 `findings=0`、16 个 importer 全覆盖；`verify-docs` 套件数 51 一致。

## 二期 v2（Slice CF / G5）

### 1. 目标

- 模型不再替 owner 决定「这条要记」：先提案，owner 在对话确认后才写入；重复/冲突/过期有人整理。

### 2. 机制

- `memory_proposals`（迁移 v4）保存与事实同构的字段 + `reason`，不写 `memory_facts`；7 天未处理自动过期。
- `mem_propose` 提交提案；`mem_proposals` 列待确认；`mem_resolve(confirm|reject)` 复用 `gateFact` + `insertFact`。
- 边界：显式「记住 X」由 `mem_remember` 直写；推断/观察才走提案。
- 整理：同值去重、单条异值建议取代、≥2 条异值拒绝新提案、同键同值待确认复用 id。
- 日报「事实体检」段追加待确认提案（最多 3 个 id），只提醒不自动确认。

### 3. 边界

- 不做飞书按钮卡片，v1 用对话确认；不自动取代/归档事实；不做跨项目提案。
- 确认仍受环境探针约束：探针矛盾则拒绝并保留旧值。

### 4. 验证

- `verify-knowledge` 57 例（新增 11 例提案链路）。
- 真机探测（隔离库）：显式「记住 X」直写；隐式偏好触发 1 条提案；「记住 <id>」经 `mem_proposals` + `mem_resolve` 落库。
- 真机：提案 → 日报可见 → 回复「记住 <id>」→ 事实可见、旧值被取代。

## 第一阶段收尾（2026-11-24）

### 1. 范围

- 收口一期 + 二期 v1/v2，不新增能力；只做文档同步、死代码删除与冗余文档清理。

### 2. 代码

- 删除 `ProposalDecision`（knowledge `proposals.ts` 声明与 `index.ts` 再导出）；导出面收紧，无运行时行为变化。
- 审计其余疑似未使用导出（`verifyAuditChain`、`redactError`）均被验证脚本引用，保留。

### 3. 文档

- `docs/20` 转定稿并新增 §七收口结果（v1/v2 完成、门禁结果、生产版本、延后项与触发条件）。
- `docs/00` §1/§3/§6/§7、`docs/README`、根 `README`、`AGENTS` 同步到第一阶段收口与生产 `2026.11.24-3`。
- 冗余审计：`docs/` 无临时/重复整篇；01/03/04/05/06/07/18 被 09/11/16/AGENTS 引用，保留；
  仅删除本地已完成且 gitignored 的 `.trae/specs/phase1-closeout/`。

### 4. 边界

- 不改运行时、不发布；历史文档整篇保留以维持引用与追溯。

# Slice BR Spec — 记忆适配器（MemoryProvider，2026-11-30）

## 1. 问题

agent-rag 已经是跨助手记忆中枢（HTTP + MCP），但 dsh-wfxm 单独部署时可能没有
agent-rag 仓库/服务，任务启动就没有任何记忆；同时 knowledge 插件已有的
`projectMemoryContext`（`context.ts`）从未被消费，`memory_facts` 里的事实也进不了模型。
需要一层"有 agent-rag 用 agent-rag、没有就用本地存储"的适配，而不是把 dsh 绑死在
agent-rag 上。

## 2. 目标

1. knowledge 插件新增 `MemoryProvider` 抽象，两种实现：`local`（默认，复用
   `ops.sqlite` 的 `memory_facts`，无需 agent-rag）、`agent-rag`（HTTP）。
2. 插件用 `systemPrompt.context()` 确定性注入"用户偏好 + 项目约定"（同步、本地渲染），
   并按注入 id 过滤，避免与任务级注入重复。
3. 插件注册显式 `mem_recall` / `mem_remember` / `mem_feedback`，按 provider 路由读写。
4. executor 的 `memoryContext` 改由同一 provider 提供，返回 `{ text, recordIds }`；
   spawn 子进程时把 ids 与 projectId 传入环境变量。
5. 配置 `DSH_WFXM_MEMORY_PROVIDER=local|agent-rag`，默认 `local`；显式选 agent-rag
   但凭据缺失时启动失败，不静默降级。
6. knowledge 插件加入 headless profile 的 bundles（新增幂等安装脚本）。

## 3. 设计决策

### BR1 按部署二选一，不做双写

- 一次部署只有一个记忆正本：`local` 时 dsh 拥有偏好与环境事实；`agent-rag` 时
  偏好/项目约定归 agent-rag，dsh 只保留可探针核验的环境事实（docs/15 §17 矩阵）。
- 不实现 local ↔ agent-rag 双写或自动同步；预留一次性导入，但不属于本切片。

### BR2 Provider 契约只表达"记忆"，不表达存储

`plugins/knowledge/src/memory-provider.ts`：

```ts
export type MemoryProviderName = 'local' | 'agent-rag'
export type MemoryScope = 'user' | 'project'

export interface MemoryContextInput {
  goal?: string
  projectId?: string | null
  maxChars?: number
}
export interface MemoryContextBlock {
  text: string | null        // 已渲染、可直接放进提示词参考区
  recordIds: string[]        // 本次注入的记录 id，用于跨进程去重
}
export interface MemoryHit {
  id: string
  scope: MemoryScope
  kind: string
  title: string
  text: string
}
export interface MemoryRememberInput {
  scope: MemoryScope
  projectId?: string | null
  kind: string
  title: string
  text: string
  tags?: string[]
  supersedes?: string[]
  confidence?: number
}
export interface MemoryRememberResult {
  written: boolean
  recordId: string | null
  reason: string
}
export interface MemoryFeedbackInput {
  recordIds: string[]
  action: 'adopted' | 'corrected' | 'ignored'
  query?: string
  note?: string
}
export interface MemoryFeedbackResult {
  accepted: number
  reason: string
}

export interface MemoryProvider {
  readonly name: MemoryProviderName
  context(input: MemoryContextInput): Promise<MemoryContextBlock>
  recall(input: { text: string; projectId?: string | null; limit?: number }): Promise<MemoryHit[]>
  remember(input: MemoryRememberInput): Promise<MemoryRememberResult>
  feedback(input: MemoryFeedbackInput): Promise<MemoryFeedbackResult>
}

export function readMemoryProviderConfig(env: NodeJS.ProcessEnv): MemoryProviderConfig
export function createMemoryProvider(options: {
  store: MemoryStore
  env: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
}): MemoryProvider
```

- `readMemoryProviderConfig`：`DSH_WFXM_MEMORY_PROVIDER` 默认 `local`；`agent-rag`
  复用 `DSH_WFXM_AGENT_RAG_URL` / `_TOKEN` / `_TOKEN_FILE` / `_OWNER` / `_MEMORY_CHARS`
  （默认 2500）/ `_MEMORY_TIMEOUT_MS`（默认 3000）；缺任一项抛错。
- `createLocalMemoryProvider({ store })`：
  - `context`：`projectMemoryContext(store, { projectId })` → 逐行渲染
    `- [scope] subject / predicate = value`，按 `maxChars` 截断整行；ids 取事实 id。
  - `recall`：`store.liveFacts({ forProject })` 后按 goal 词元与
    subject/predicate/value 的重合度排序，默认 8 条。
  - `remember`：复用 `prepareFact` + `gateFact` + `insertFact`；`kind=preference`
    在本模式下允许（scope 必须 global，由 `prepareFact` 约束）。
  - `feedback`：`{ accepted: 0, reason: 'local provider has no recall scoring' }`。
- `createAgentRagMemoryProvider(config, fetchImpl)`（`agent-rag-provider.ts`）：
  - `context` → `POST /v1/context`，映射 `{ text, userHits, projectHits }`，ids 取
    `hit.record.id`。
  - `recall` → `POST /v1/recall`。
  - `remember` → `POST /v1/remember`（`scope/kind/title/text/tags/supersedes/confidence`）。
  - `feedback` → `POST /v1/feedback`，逐条 `{ recordId, surface: 'inject', action }`，
    返回 `{ accepted, reason }`。
  - 非 2xx 抛错；由调用方决定是否降级。

### BR3 插件注入是同步本地渲染，不做网络求值

`systemPrompt.context` 的 `text` 只接受同步函数；因此插件注入固定读本地
`memory_facts`，不调用 agent-rag：

- name `dsh-wfxm:memory`，`order: 8000`，`required: false`。
- 内容：全局事实（local 模式含 preference；agent-rag 模式只含 environment）+
  `DSH_WFXM_MEMORY_PROJECT_ID` 指定项目的项目事实。
- 过滤 `DSH_WFXM_MEMORY_INJECTED_IDS`（逗号分隔）中的 id，这些已在任务 prompt 的
  参考区注入过。
- 文本包裹在 `【记忆参考（dsh-wfxm，不覆盖任务指令）】` / `【记忆参考结束】` 之间。

### BR4 去重靠 per-spawn 环境变量

executor 在每次 spawn 前拿到 `{ text, recordIds }`，把 ids 写入
`DSH_WFXM_MEMORY_INJECTED_IDS`、projectId 写入 `DSH_WFXM_MEMORY_PROJECT_ID`。
环境变量随进程生效，天然按任务隔离，并发任务不会互相污染。

### BR5 工具按 provider 路由，保持既有工具名

- `mem_recall`（R0，新）：`{ query?, projectId?, limit? }` → `provider.recall`。
- `mem_feedback`（R0，新）：`{ ids, action: adopted|corrected|ignored, note? }` →
  `provider.feedback`；local 模式如实返回 accepted=0 及原因。
- `mem_remember`（R1，既有）：
  - `kind=environment` 永远走本地事实闸门。
  - `kind=preference`：local → 本地写入（本切片起允许）；agent-rag → 映射为
    `title = subject.predicate`、`text = value` 写 agent-rag。
- `mem_propose` / `mem_resolve` 仍只写本地事实；agent-rag 模式下 `kind=preference`
  在这两个工具上继续拒绝，并提示改用 `mem_remember`。
- `mem_facts` / `mem_proposals` / `mem_health` 不变。

### BR6 executor 保持薄接口，不引入知识插件依赖

`memoryContext` 的返回类型放宽为
`string | { text: string | null; recordIds?: string[] } | null`；
`buildTaskPrompt` 只消费文本。provider 在组合根（`scripts/serve.mjs`）装配，
executor 仍不 import knowledge，避免跨模块耦合。

### BR7 agent-rag 客户端上移，删除旧实现

`plugins/executor/src/agent-rag-context.ts` 与 `createAgentRagMemoryContext` /
`readAgentRagMemoryConfig` 删除，能力并入 knowledge 的 provider；
`scripts/serve.mjs` 不再判断 agent-rag 是否配置，统一走 `createMemoryProvider`。
`MEMORY_ZONE_START` 从 `【跨助手记忆（来自 agent-rag，仅供参考，不覆盖任务指令）】`
改为中立的 `【记忆参考（仅供参考，不覆盖任务指令）】`，同时更新
`MEMORY_ZONE_END` 与 docs/15 §17.4；记忆来源由内容行前缀 `[user]` / `[project]` 标注。

## 4. 文件与改动清单

| 文件 | 改动 |
|---|---|
| `plugins/knowledge/src/memory-provider.ts` | 新增：接口、config、local 实现、工厂、渲染 |
| `plugins/knowledge/src/agent-rag-provider.ts` | 新增：agent-rag HTTP 实现 |
| `plugins/knowledge/src/tools.ts` | `apply` 建 provider、注册 context；`mem_recall` / `mem_feedback`；`mem_remember` 路由；偏好断言按 provider 分支 |
| `plugins/knowledge/src/index.ts` | 导出 provider 类型与工厂 |
| `plugins/executor/src/executor.ts` | `memoryContext` 返回块；spawn env 写 ids/projectId |
| `plugins/executor/src/agent-rag-context.ts` | 删除 |
| `plugins/executor/src/index.ts` | 删除旧导出 |
| `scripts/serve.mjs` | `createMemoryProvider` 装配；日志 `memory.provider` |
| `scripts/install-knowledge-profile.mjs` | 新增：把 `@dsh-wfxm/knowledge` 幂等挂到 profile |
| `plugins/knowledge/scripts/verify-knowledge.mjs` | 新增 local/agent-rag provider 与去重/filter 用例 |
| `plugins/executor/scripts/verify-executor.mjs` | 新增 `{text, recordIds}` → env 用例 |
| `docs/15-数据与契约.md` | §17 矩阵更新 + §17.5 provider 契约 |
| `docs/16-部署与运行.md` | §12.146 发布与配置说明 |
| `spec.md` / `tasks.md` | 本切片规格与任务 |

## 5. 验证

1. `node scripts/build.mjs`；`node plugins/knowledge/scripts/verify-knowledge.mjs`；
   `node plugins/executor/scripts/verify-executor.mjs`；`pnpm verify:all`（≥57 套件）。
2. 生产 local 默认：隔离库造 1 条全局偏好 + 1 条项目事实，跑真实 headless 任务，
   确认参考区/系统上下文各出现一次（按 id 去重）。
3. 生产 agent-rag：配置现有 URL/token/owner，跑一条任务，确认注入 agent-rag 记忆且
   `memory.provider=agent-rag`。
4. 发布 `2026.11.30-6`：`prepare` → `verify` → `switch` → `systemctl restart`。

## 6. 边界

- 不双写、不迁移历史数据、不做自动导入。
- 不修改 agent-rag 协议；feedback 只用既有 `POST /v1/feedback`。
- 插件 context 不做异步网络请求；agent-rag 的偏好只经任务启动注入。
- 复用现有 `MEMORY_ZONE_START` 文案，不新增第二套记忆区协议。

## 7. 待确认

无。按本规格实施。

# Slice BT Spec — 出站呈现层（Presentation，2026-12-01）

> 状态：**已批准，待实施**。前置：Slice BR 已上线。
> 目标：任务回执、长任务进度、巡检/健康告警、日报/周报在进入 ① outbox 之前，
> 统一经过「类型化 → 确定性组稿 → 混合渲染」，让手机端看到结论先行、长度受控、
> 可展开详情的消息。**呈现层不改事实、不改审批语义、不调用模型。**

## 1. 问题

任务回执、进度、告警、摘要各自拼文本：

- `receipt-relay`：成功回执直接带 `receipt.summary`（executor 上限 4000 字），
  只有超过 `spillChars` 才落文件；失败回执有固定 4 行结构。
- `task-progress`：1–2 行短文本，但与回执语气/结构不统一。
- 巡检、健康告警、会话日报、周报、邮件摘要：各插件自己的 formatter，长度和信息密度不一。
- Feishu 只有审批是结构化卡片，其余全是纯文本。

统一出口（outbox）已经存在，但**统一呈现层**没有；用户手机端读到的质量取决于
每个生产者的自觉，而不是一条可测试的管线。

## 2. 目标

1. 定义 `OutboundDraft` 契约，生产者不再拼自由文本。
2. 在 ① 内新增**确定性组稿**：按 kind 的预算、抽取、脱敏、截断；零模型调用。
3. 混合渲染：审批/失败/attention 用卡片，短消息用文本；每条消息都有文本兜底。
4. 组稿发生在入 outbox **之前**；重试复用同一份文本，保持幂等。
5. 首批迁移四类：任务回执、长任务进度、巡检/健康告警、日报/周报。
6. 开关 `DSH_WFXM_PRESENTATION`（默认开）可一键回旧文案，无需回滚数据。

## 3. 设计决策

### BT1 消息契约：类型 + 紧急度 + 原始载荷

`plugins/gateway/src/presentation.ts`：

```ts
export type OutboundKind =
  | 'task_ack' | 'task_progress' | 'task_result'
  | 'approval_request' | 'approval_result'
  | 'alert' | 'digest' | 'answer'

export type OutboundUrgency = 'action' | 'attention' | 'info'

export interface OutboundDraft {
  kind: OutboundKind
  urgency: OutboundUrgency
  title: string                 // 一句话结论，已脱敏
  facts?: string[]              // 最多 4 条，每条约 80 字
  detailRef?: string            // 文件 / 详情卡 / 日志定位
  actions?: { id: string; label: string }[]
  raw?: unknown                 // 原回执/原数据，保留给审计与 agent-rag
}

export interface Presentation {
  text: string                  // 任何渠道都能发的兜底文本
  card: {
    type: 'task_result' | 'alert' | 'digest' | 'approval_card' | 'approval_result'
    data: Record<string, unknown>
    fallbackText: string
  } | null
  meta: { kind: OutboundKind; chars: number; truncated: boolean; card: boolean }
}
```

- `raw` 不参与渲染；呈现层只消费结构化字段，避免为了好看改事实。
- 新增字段放在 outbox payload 的 `text` / `card` / `presentation: 1`，
  **不改**现有 payload 里 `kind` 的语义（审批卡仍按原样走）。
- `composeOutbound(draft)` 是纯函数：同一输入必得同一输出（便于幂等与测试）。

### BT2 确定性组稿与预算

| kind | 组稿规则 | 上限 | 默认形态 |
|---|---|---|---|
| `task_ack` | 任务号 + 收到开始处理 | 60 字 | 文本 |
| `task_progress` | 任务号 + 已运行时长 + 当前阶段 | 120 字 | 文本 |
| `task_result` 成功 | `title` = summary 第一句；`facts` = 断言/变更/耗时，最多 3 条 | 400 字 | 文本 + 详情 |
| `task_result` 失败 | 任务、阶段、原因、追踪 4 行 + 重试/详情 | 4 行 | 卡片 |
| `approval_request` | 沿用现有审批卡，不经过组稿 | 结构化 | 卡片 |
| `approval_result` | 已批准/已拒绝 + 任务号 | 80 字 | 文本 |
| `alert` | 严重度 + 事实 + 影响 + 建议 | 200 字 | attention 用卡片 |
| `digest` | 分组 + 每组 Top 3 + 「其余 N 条」 | 20 行 / 800 字 | 文本（P1 折叠卡） |
| `answer` | 结论 + 必要细节 | 300 字 | 文本 |

规则：

- 先脱敏（复用 gateway 的 `redactedText`），再抽取，最后截断。
- 截断按整行/整句边界，不切开数字与单位；被截断且有 `detailRef` 才加「完整内容见详情」。
- `facts` 去空、去重、按重要性排序；标题去掉 Markdown 标记与换行。
- 失败回执保留现有 P6-2 的 4 行结构；`traceId` 只显示短码。
- 摘要只做**抽取式**：首句、列表项、断言结果、变更文件数量、耗时；
  本切片不引入任何模型调用。

### BT3 混合渲染：卡片只负责交互，文本兜底

- 卡片类型：
  - `approval_card` / `approval_result`：沿用现有实现与按钮值，不改语义。
  - `task_result`（仅失败）：标题、4 行事实、「重试」「看详情」按钮。
  - `alert`（仅 `urgency=attention`）：严重度、事实、建议、详情入口。
  - `digest`（P1）：分组折叠，P0 先用文本。
- Feishu 仍是唯一知道卡片 JSON 长什么样子的地方（AR32）：presentation 只产出
  `card.type + data + fallbackText`，由 `plugins/feishu/src/card.ts` 映射。
- 不支持卡片的渠道直接发 `text`；未知 `kind` 一律回落文本 + `raw` 截断。

### BT4 入队前组稿，重试不重组

- `ReceiptRelay` / `TaskProgress` / 告警 / 摘要先 `composeOutbound`，再 `enqueueOutbox`：
  payload 存 `{ text, card?, presentation: 1 }`。
- dispatcher 只搬运 payload，重试时**不重新组稿**；同一 receipt id 的文本字节一致。
- 现有 `dedupe_key`、`outbox` 状态机、回执回填都不变。

### BT5 迁移四个生产点

| 生产点 | 改造 |
|---|---|
| 任务回执 | `receipt-relay` 的 `receiptText/failureText` 换成 `taskResultDraft(receipt)`；`payload.summary/receiptId` 等字段保持 |
| 长任务进度 | `task-progress` 换成 `taskProgressDraft(snapshot)`，统一行数与语气 |
| 巡检/健康告警 | host 的 `deliver({ text })` 端口改为接收 `OutboundDraft`；告警走 `alertDraft` |
| 日报/周报/邮件摘要 | gateway `digest.ts`、svcops 巡检摘要、mail `digest.ts`、host 日报/周报统一为 `DigestInput` → `digestDraft` |

命令回复（`/status`、`/eval` 等）本切片保持原样，但生产者接口预留 `answer` 类型。

### BT6 失败语义与安全

- 组稿抛错**不得阻断发送**：捕获后回落 `raw` 文本（截断到该 kind 上限）并记 warn。
- 卡片与文本都只能使用已脱敏内容；日志只记元数据
  `{ kind, chars, truncated, card }`，不记正文。
- 任务输出按不可信数据处理：标题/事实用 `plain_text`，不解析其中的 Markdown/链接。
- 审批请求不走组稿；按钮值、`nonce`、审批结果文案与现状完全一致。

### BT7 开关、观测与回滚

- `DSH_WFXM_PRESENTATION`（flag，默认开；`0/false/off/no` 关闭）。
- 关闭时走旧文案路径；启动日志 `presentation {"enabled":true}`。
- 组稿日志字段：`kind`、`chars`、`truncated`、`card`、`fallback`；
  用于观察长度分布与回落率，不含内容。
- 回滚：改开关并重启即可，无 schema 变更、无数据迁移。

### BT8 明确不做

- 不接模型摘要/润色；不新增消息队列或表。
- 不改回执正文字段、agent-rag 上报内容、审批语义与验证结论。
- 不新增 Feishu 之外的渠道实现，只保留文本兜底接口。
- 不改 outbox 重试/去重/回填逻辑。

## 4. 文件与改动清单

| 文件 | 改动 |
|---|---|
| `plugins/gateway/src/presentation.ts` | 新增：类型、预算、抽取、脱敏、截断、`composeOutbound`、四类 draft 构造 |
| `plugins/gateway/src/receipt-relay.ts` | 回执改用 `taskResultDraft`；payload 增 `text/card/presentation` |
| `plugins/gateway/src/task-progress.ts` | 进度改用 `taskProgressDraft` |
| `plugins/gateway/src/digest.ts` | 输出 `DigestInput`，交给 `digestDraft` |
| `plugins/gateway/src/index.ts` | 导出新类型与函数 |
| `plugins/feishu/src/card.ts` | 新增 `task_result` / `alert`（P1 `digest`）卡片映射与文本兜底 |
| `plugins/feishu/src/index.ts` | 导出新卡片构造 |
| `plugins/host/src/host.ts` | `deliver` 端口接收 draft；日报/周报走 `digestDraft` |
| `scripts/serve.mjs` | 读 `DSH_WFXM_PRESENTATION`、装配 `deliver`、启动日志 |
| `plugins/svcops/src/patrol.ts` + 巡检摘要 | 告警/摘要改用 draft |
| `plugins/mail/src/digest.ts` | 摘要改用 `DigestInput` |
| `plugins/gateway/scripts/verify-gateway.mjs` | 预算、确定性、脱敏、截断、回落、开关用例 |
| `plugins/feishu/scripts/verify-feishu.mjs` | 新卡片结构 + 文本兜底断言 |
| `plugins/host/scripts/verify-host.mjs`、`scripts/verify-serve.mjs` | deliver 接线与开关 |
| `docs/15-数据与契约.md` | 出站章节补 `OutboundDraft` 与 payload 契约 |
| `docs/14-飞书接入方案.md` | 补 `task_result` / `alert` 卡片类型 |
| `docs/16-部署与运行.md` | §12.147：开关、实测、回滚 |
| `AGENTS.md` §4 | 切片 BT 现状 |
| `spec.md` / `tasks.md` | 本切片规格与任务 |

## 5. 验证

1. `node scripts/build.mjs`；`node plugins/gateway/scripts/verify-gateway.mjs`；
   `node plugins/feishu/scripts/verify-feishu.mjs`；`node plugins/host/scripts/verify-host.mjs`；
   `pnpm verify:all`（≥57 套件）。
2. 单测覆盖：8 种 kind 的预算、同输入同输出、脱敏、整行截断、未知 kind 回落、
   `DSH_WFXM_PRESENTATION=0` 回旧文案、组稿抛错不阻断发送。
3. 生产：真实长回执（>600 字）、失败回执、健康告警、周报各一条；
   手机端可见部分不超预算，详情可追溯，审批卡与现状一致。
4. `release prepare/verify/switch` → `systemctl restart dsh-wfxm` → 健康；开关回滚实测一次。

## 6. 边界

- 不改变任何事实（数字、状态、错误码、验证结论），只决定「怎么展示」。
- 不在发送路径上做网络/模型调用；组稿失败必须回落。
- 卡片只增不改：现有审批卡的字段、按钮与回调值保持不变。
- 四类之外的 producer 本切片不迁移，只保证接口兼容。

## 7. 待确认

无。按本规格实施。

---

# Slice BV Spec — 前台任务工具（2026-12-01）

> 状态：**已实施**（2026-12-01）。依据 `docs/17 §二` 的 `orchestrator` preset 工具面、`docs/18 §11.2`。
> 目标：让管家从“只会判断”变成“能查、能建任务”，同时保留宿主最后一道风险/审批闸。

## 1. 问题

`orchestrator` 的工具面为空，`task` 决策由宿主直接 `createTask`。这与设计中的“⑤ 是唯一任务写者”不一致，
模型也无法在同一轮里查询任务/线程状态。直接开放全部工具又会让模型能外发消息、停止/回滚任务，风险不可控。

## 2. 目标

只开放**提交与查询**两类任务工具，创建后由宿主采纳：

```
模型 → task_submit（R0/R1）→ ⑤ 建任务
     → 输出 {"action":"task","taskId":...}
宿主 → adoptTask(补 origin/correlation/project/risk) → 绑线程 → 风险升级/审批/ack
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | 前台 profile 只注册 `task_submit` / `task_status`，内置 `tool-*` 仍为零 | `verify-orchestrator` 工具面 |
| 2 | `task_submit` 声明 R2/R3 → `risk-not-allowed`（上限 R1） | `verify-tasks` |
| 3 | 带 `taskId` 的 `task` 决策被采纳，不二次建任务 | `verify-orchestrator` BV 1 |
| 4 | 缺 `taskId` → `task-id-missing` 降级 | BV 2 |
| 5 | id 不存在/已运行/已采纳 → `task-not-adoptable` 降级 | BV 3 |
| 6 | `adoptTask` 幂等，只允许 `queued` | `verify-tasks` |
| 7 | 安装脚本幂等，可反复执行 | `verify-orchestrator` 资产 |
| 8 | 开关关闭时即使 profile 挂着插件也不暴露工具 | 生产开关回滚 |

## 3. 设计决策

### V1 不建 RPC 通道，直接挂已存在的 dsh bundle

`@dsh-wfxm/tasks` 本来就是 dsh 插件；宿主与子进程共享 `ops.sqlite`，因此不需要“子进程 → 宿主”回连即可写任务。
风险边界靠 `only` + `maxRisk` 两道配置收窄，而不是提示词。

### V2 创建与采纳分离

`task_submit` 只负责“建行”；`adoptTask` 是宿主专用：补 `originMsgId`/`correlationId`/`projectId`/`conversationId`/风险等级，
并写 `task.adopted`。这样工具无法伪造来源，宿主也不需要“解析工具输出拿 id”。

### V3 只开提交/查询

`say` / `task_control` / `task_rollback` 暂不开放：它们需要回合票据（turn id）校验，否则可被提示注入用于越权外发/停止任务。

### V4 开关只影响工具面

`DSH_WFXM_FRONTDESK_TOOLS` 关闭时子进程收到 `TASK_TOOL_ONLY=none`；profile 可保留，回滚只需改开关+重启。

## 4. 边界

- 不实现 `say` / 控制 / 回滚工具。
- 不做多步工具循环预算（本轮仍是一次工具调用 + 一个 JSON 决策）。
- 不改变审批旁路与结构化命令旁路。
- 不新增表；只新增 `task.adopted` 事件与 `adoptTask` 方法。

# Slice BW Spec — 前台 `say` 与回合票据（2026-12-01）

> 状态：**已实施**（2026-12-01，release `2026.12.01-6`；真机修复见 §8，release `2026.12.01-7`）。承接 Slice BV：BV 让前台能建任务，BW 让前台能自己回话，同时用回合票据把“能对谁说话”钉死在本轮 inbound 上。
> 依据 `docs/17 §二`（`orchestrator` 工具面含 `say`）、`docs/17 §4.1`（`say` = Channel / R0）。

## 1. 问题

BV 之后前台仍不能直接发消息：所有文字都靠 `{"action":"reply"}` 交宿主入 outbox。
直接开放现有 `say`（参数 `threadId` / `replyToMsgId` 由模型自填）等于把“往任意线程、任意消息锚点外发”的权限交给模型：
一条提示注入就能让机器人去别的会话发消息。缺少的是**本轮票据**。

## 2. 目标

```
模型 → say(text, turnId = 本轮 inbox.id) → ① 校验票据（存在 / 属于该线程 / 是该线程最新 inbound）
     → outbox(pending) + route_decisions(answer, reason=front-say:<outboxId>)
宿主 → foreground 返回后查本轮 answer 决策 → 已说过则不再重复发 reply
```

**验收点**

| # | 验收点 | 落点 |
|---|---|---|
| 1 | `say` 可省略 `turnId`（普通挂载），`requireTurn` 时缺失即 `invalid-input` | `verify-gateway` |
| 2 | 未知 `turnId` / 无 thread / 非该线程最新 inbound → 拒绝 | `verify-gateway` |
| 3 | 同时给 `threadId` 且与票据线程不一致 → 拒绝 | `verify-gateway` |
| 4 | 合法票据派生 `threadId` 与 `replyToMsgId`（`inbox.reply_to_msg_id ?? inbox.msg_id`） | `verify-gateway` |
| 5 | `say` 成功后写 `route_decisions`（`answer` / `front-say:<outboxId>`） | `verify-gateway` |
| 6 | `only` 过滤后只注册 `say`，工具面为空时注入 `none` | `verify-gateway` / 生产回滚 |
| 7 | 提示只在 `sayEnabled` 时出现“本轮回合票据”与 `say` 用法 | `verify-orchestrator` |
| 8 | 本轮已有 `front-say:` 决策 → 宿主不再重复发 `reply` | `verify-host` |
| 9 | 开关默认关；`WRITE_TOOLS=1` 但 `TOOLS=0` 时不生效 | `verify-serve` |

## 3. 设计决策

### W1 票据复用 `inbox` 行，不新增表

`inbox.id` 本身带 `thread_id` / `msg_id` / `reply_to_msg_id` / `received_at`，就是天然的回合票据。
校验规则：`getInbox(turnId)` 存在 → `thread_id` 非空 → 同一线程内按 `received_at,rowid` 升序的最后一条就是它。
旧票据（历史轮）因此不可重放；模型也只在本轮提示里拿到一个 id。

### W2 默认兼容，前台才强制

`registerGatewayTools` 增加 `only` / `requireTurn`。不传时行为与今天完全一致（`say` 仍可用显式 `threadId`），
避免影响其他挂载方；前台子进程用 env `DSH_WFXM_GATEWAY_TOOL_REQUIRE_TURN=1` 强制票据。

### W3 仍不建 RPC：gateway 就是 dsh bundle

子进程挂 `@dsh-wfxm/gateway`，`apply` 读 `DSH_WFXM_GATEWAY_TOOL_ONLY`（`say` 或 `none`）。宿主与子进程共享同一 `ops.sqlite`。

### W4 去重靠 append-only 决策，不改 outbox schema

`say` 成功后由工具写 `route_decisions(action='answer', triggerId=inbox.id, reason='front-say:<outboxId>')`；
宿主 `reply` 分支用 `listRouteDecisions({ triggerId, action:'answer' })` 判断本轮是否已说。
不新增列、不做迁移；多段 `say` 也天然共存（每条一个决策）。

### W5 `task_control` / `task_rollback` 本片不开放（BX）

它们需要“任务归属当前线程”的校验（⑤ `task_threads` × ① `inbox` 跨 store），与票据模型分开设计。
本片先把外发通道封好，控制面留到下一片，避免半套授权。

### W6 开关分两级

`DSH_WFXM_FRONTDESK_WRITE_TOOLS`（默认关）且 `DSH_WFXM_FRONTDESK_TOOLS=1` 同时成立才挂 `say`。
关闭时子进程收到 `DSH_WFXM_GATEWAY_TOOL_ONLY=none`；profile 不必卸载，改开关+重启即回滚。

## 4. 改动清单

1. `plugins/gateway/src/store.ts`
   - `InboxFilter` 增加 `threadId?: string`；`listInbox` 在统一出口按 `row.thread_id` 过滤（窗口分支同样生效）。
2. `plugins/gateway/src/tools.ts`
   - `GatewayToolsDeps` 增加 `only?: readonly string[]`、`requireTurn?: boolean`；`register` 包一层按 `only` 过滤。
   - `say` 参数增加 `turnId?: string`；`execute` 做 W1 校验并派生 `threadId` / `replyToMsgId`，成功后写 `route_decisions`。
   - `apply` 读 `DSH_WFXM_GATEWAY_TOOL_ONLY` / `DSH_WFXM_GATEWAY_TOOL_REQUIRE_TURN`。
3. `plugins/orchestrator/src/prompt.ts`
   - `DecisionContextInput` 增加 `turnId?: string`、`sayEnabled?: boolean`；`sayEnabled` 时注入“本轮回合票据：<id>”、`say` 用法与“用 say 后仍输出 reply，宿主去重”。
4. `plugins/orchestrator/src/foreground.ts`
   - `OrchestratorForegroundOptions` 增加 `sayEnabled?: boolean`，构造提示时传 `turnId: result.inbox.id`。
5. `plugins/host/src/host.ts`
   - 新增 `saidThisTurn(inboxId)`：查本轮 `answer` 决策且 `reason` 以 `front-say:` 开头；`turn.action === 'reply'` 分支命中则跳过入 outbox。
6. `scripts/lib/startup.mjs`
   - `frontdeskWriteTools: readFlag(env, 'DSH_WFXM_FRONTDESK_WRITE_TOOLS', false)`。
7. `scripts/serve.mjs`
   - `const frontdeskWriteTools = frontdeskTools && config.frontdeskWriteTools === true`；sdk env 注入 `DSH_WFXM_GATEWAY_TOOL_ONLY`（`say` / `none`）与 `DSH_WFXM_GATEWAY_TOOL_REQUIRE_TURN=1`；`createOrchestratorForeground({ sayEnabled: frontdeskWriteTools })`；日志 `front:write-tools say enabled`。
8. `deploy/systemd/dsh-wfxm.env.example`
   - 说明新开关与 `install-profile-bundle.mjs --bundle @dsh-wfxm/gateway` 安装命令。
9. 部署时额外执行一次 `scripts/install-profile-bundle.mjs --bundle @dsh-wfxm/gateway ...`（脚本已通用，无需改动）。

## 5. 边界

- 不开放 `task_control` / `task_rollback`（BX 专项）。
- 不改 `outbox` / `inbox` schema，不新增表。
- `say` 仍走 `enqueueOutbox` 的 `guardOutboundPayload`（脱敏 + 长度上限），不绕过出站闸。
- 只对 `reply` 做去重；任务 ack、提醒确认、回执等宿主文案不受影响。
- 不改变审批旁路、结构化命令旁路与规则前台降级。

## 6. 验证

| 套件 | 内容 |
|---|---|
| `verify-gateway` | 验收点 1–6；`only` 过滤、票据校验、派生字段、决策落库 |
| `verify-orchestrator` | 验收点 7；提示含/不含票据与 `say` 说明 |
| `verify-serve` | 验收点 9；开关默认关与依赖关系 |
| `verify-host` | 验收点 8；已有 `front-say:` 决策时不重复出站 |
| 全局 | `node scripts/build.mjs`、`node scripts/verify-all.mjs`、`node scripts/check-style.mjs` |

## 7. 发布与回滚

- `release.mjs prepare/verify/switch` → `systemctl restart dsh-wfxm`。
- 安装 `@dsh-wfxm/gateway` 到服务 `sdk` profile → `/etc/dsh-wfxm/env` 置 `DSH_WFXM_FRONTDESK_WRITE_TOOLS=1`（`TOOLS=1` 已在）→ 重启。
- 实测：owner 发一句寒暄/状态询问，模型经 `say` 出站；确认本轮只有一条消息（宿主去重）。
- 回滚：`WRITE_TOOLS=0` 重启，子进程 `GATEWAY_TOOL_ONLY=none`，工具面为空；任务工具不受影响。

## 8. 实施记录（2026-12-01，release `2026.12.01-6`）

- `gateway`：`InboxFilter.threadId`、`registerGatewayTools({ only, requireTurn })`、`say.turnId` 三段校验与
  `front-say:<outboxId>` 决策、`apply` 读 `DSH_WFXM_GATEWAY_TOOL_ONLY` / `_REQUIRE_TURN`。
- `orchestrator`：`sayEnabled` / `turnId` 注入提示、`createOrchestratorForeground` 透传、`serve` 的
  `frontdeskSurfaces()` 保证 `WRITE_TOOLS` 依赖 `TOOLS` 且 headless 永远无工具。
- `host`：`reply` 分支按本轮 `answer` 决策的 `front-say:` 前缀去重；多段 `say` 各自成行。
- 验证：gateway **160**、orchestrator **90**、host **77**、serve **14**；`verify:all` 57 passed / 0 failed /
  1 advisory；`check-style` 251 files；`build` 全绿。
- 生产：release `2026.12.01-6` → sdk profile 安装 `@dsh-wfxm/gateway` → `FRONTDESK_WRITE_TOOLS=1` 重启；
  日志 `front:write-tools say enabled (turn ticket)`。安装版 + 真实模型冒烟（隔离库）4.7s：模型 `say` 1 次、
  标记 1 行、决策 `reply` 但 outbox 仅 1 条；同版票据拒绝/派生/`none` 空工具面通过。
  开关回滚 `=0` 后无 `front:write-tools`，任务工具仍在，恢复 `=1` 正常。
- 留待下一片：`task_control` / `task_rollback`（任务归属当前线程的跨 store 校验）。

### 8.1 真机修复（2026-12-01，release `2026.12.01-7`）

- **回复锚点**：`say` 的 `replyToMsgId` 缺省曾取 `inbox.reply_to_msg_id ?? inbox.msg_id`；`inbox.msg_id` 是飞书
  事件去重键（32 位 hex），不是 `om_…`，用作回复锚点被 `99992354` 拒绝。改为
  `content.external_msg_id` → `inbox.reply_to_msg_id` → `inbox.msg_id` 的优先级（与宿主 `reply` 分支一致）。
  `verify-gateway` 新增 1 例锁住“优先 `om_…`（即使存在 replyTo）”，共 **161**。
- **服务 HOME 污染**：早前以 root 跑冒烟脚本在 `/var/lib/dsh-wfxm/home/.dsh` 留下 9 个 root 属主文件/目录
  （含 `sessions/--tmp--/01a22ff1-*`，`0700`），前台 `scandir` 报 `EACCES` 并回退 `orchestrator-fallback`。
  已 `chown -R dshwfxm:dshwfxm` 修正；后续前台恢复真实模型决策。
- **飞书网页版 owner 真机**：发「请调用 say 工具直接回我一句：收到」→ 路由 `reply`、outbox 仅 1 条 `say`
  （`sent`，`reply_to=om_x100b7fd27fe204a8c36228b636fc92a`）、`route_decisions` 1 行 `front-say:<outboxId>`，
  会话里只出现一条「收到」。验收行见 `docs/06 §六`（`2026.12.01-7`）。

---

# Slice BX Spec — 前台 `task_control` / `task_rollback`（回合票据 + 线程归属）（2026-12-01）

> 状态：**实施中**。承接 BW：BW 让前台能自己回话，并用回合票据钉死“对谁说”；BX 让前台能在 owner
> 明确要求时改变任务状态，但只能动“本线程自己的任务”。

## 1. 问题

BV/BW 之后，前台只有 `task_submit` / `task_status` / `say`。owner 在聊天里说「把刚才那个任务暂停一下」
「取消它」「回滚这次改动」时，模型无处调用，只能 reply 让用户去别处操作；而如果直接开放
`task_control` / `task_rollback`，任何一条消息都可能操作任意 task id——包括别的会话/线程的任务。

## 2. 目标

1. 前台在 `tools + write-tools` 都开启时，工具面扩为四个：`task_submit` / `task_status` /
   `task_control` / `task_rollback`。
2. `task_control` / `task_rollback` 带可选 `turnId`；前台强制必填，校验失败即拒绝（fail-closed）。
3. 校验内容（同一 `ops.sqlite`）：
   - `inbox` 存在该 `turnId`；
   - 该 inbound 有 `thread_id`；
   - 它是该线程**最新**的 inbound（旧票据不能重放）；
   - ⑤ `task_threads` 里存在 `(threadId, taskId)` 且 `released_at IS NULL`（任务归属本线程且线程仍活跃）。
4. 提示词只教“owner 明确要求才动任务”，并提供 `task_status` 查 id 的路径；不改决策 JSON 协议。
5. 默认关闭：`DSH_WFXM_TASK_TOOL_TURN_GUARD` 未设时行为与 BX 前一致（全量 worker 不受影响）。

## 3. 设计决策

### X1 票据校验复用 gateway store，不新写 SQL

`plugins/tasks/src/tools.ts` 的 `apply()` 在开关打开时用同一个 `taskDbPath()` 打开
`createGatewayStore(...)`，只在 `turnGuard` 里读 `getInbox` / `listInbox`；因此
`@dsh-wfxm/gateway` 从 `devDependencies` 提为 `dependencies`。不复制 inbox 语义，也不新增表。

### X2 双闸：`requireTurn` 与 `turnGuard` 分离

- `requireTurn: true`：参数层，缺 `turnId` 直接拒绝（与 `say` 一致）。
- `turnGuard(taskId, turnId)`：语义层，越权/过期抛 `TaskError('invalid-input')`。
  分开的原因：测试与 worker 可以只装其一，且参数校验/归属校验的错误信息不同。

### X3 线程归属来自 ⑤，不信任模型自报

`taskId` 由模型从 `task_status` 读取，但归属只认 `task_threads`：同线程历史任务可以控制，
别的线程即使 id 正确也拒绝。`released_at` 非空表示线程已释放，同样拒绝。

### X4 工具面仍由 env 白名单决定

`DSH_WFXM_TASK_TOOL_ONLY` 仍是唯一注册闸：serve 在 write-tools 打开时扩为四工具，否则维持两工具；
`DSH_WFXM_TASK_TOOL_TURN_GUARD=1` 只负责给这两个工具装校验。worker（无 `ONLY`）保持全量工具，
不读 guard 开关。

### X5 风险等级不变

`task_control` / `task_rollback` 仍是 R1，前台 `DSH_WFXM_TASK_TOOL_MAX_RISK=R1` 无需调整；
是否执行仍由 ⑤ 状态机裁决（例如 `complete` 要过 Verifier）。

### X6 前台 submit 先“草稿泊车”，避免 worker 抢跑（真机暴露）

生产实测发现：前台 `task_submit` 建出的任务在模型产出决策（~1s）之前就被常驻 worker claim 成
`running`，宿主 `adoptTask` 只接受 `queued`，于是 `task-not-adoptable` → 降级规则前台再建一个任务
（真实产生两条任务，其中一条没有线程绑定、回执无法投递）。

修复：前台进程（`TURN_GUARD=1`）的 `task_submit` 用 `holdReason='front-desk-draft'` 创建：
- `tasks.status = waiting_approval`，`plan.frontDeskDraft = true`，写 `task.waiting_approval` 事件；
- worker 的 `claimTask` 只认 `queued`，因此不会抢到草稿；
- 宿主 `adoptTask` 接受「`waiting_approval` + `frontDeskDraft`」这一种非 queued 状态，
  一次性改为 `queued` 并 `json_remove` 掉标记；真正的审批 hold 仍不可被 adopt。
- 若模型最终没回填 id / id 不可采纳，草稿停在 `waiting_approval`（不执行、不产生重复任务）。

## 4. 改动清单

1. `plugins/tasks/src/tools.ts`
   - `TaskToolsDeps` 增加 `requireTurn?: boolean`、`turnGuard?: (taskId: string, turnId: string) => void`、
     `holdUntilAdopted?: boolean`。
   - `task_control` / `task_rollback` 参数加 `turnId`（可选），execute 开头调用
     `assertTurn(taskId, turnId)`：`requireTurn` 且缺失 → 拒绝；有 `turnGuard` 且给了 `turnId` → 调用。
   - `task_submit` 在 `holdUntilAdopted` 时以 `holdReason='front-desk-draft'` 创建（X6）。
   - `description` 说明 `turnId` 来源与“只动本线程任务”。
2. `plugins/tasks/src/store.ts`（X6）
   - `CreateTaskInput.holdReason`：直接以 `waiting_approval` 插入并写 `task.waiting_approval` 事件；
   - `adoptTask`：只额外接受「`waiting_approval` + `plan.frontDeskDraft`」，改 `queued` 并去掉标记。
3. `plugins/tasks/src/tools.ts` `apply()`
   - 读 `DSH_WFXM_TASK_TOOL_TURN_GUARD`（`1/true/on`）；打开时 `createGatewayStore(taskDbPath())`
     + `ctx.effect` 关闭，构造 `turnGuard`（X1/X3 的四段校验），并开启 `requireTurn` / `holdUntilAdopted`。
4. `plugins/tasks/package.json`
   - `@dsh-wfxm/gateway` 移入 `dependencies`。
5. `scripts/serve.mjs`
   - `frontdeskWriteTools` 时 `DSH_WFXM_TASK_TOOL_ONLY=task_submit,task_status,task_control,task_rollback`
     且 `DSH_WFXM_TASK_TOOL_TURN_GUARD=1`；日志改为四工具说明。
6. `plugins/orchestrator/src/foreground.ts`
   - `adopt()` 接受「`waiting_approval` + `frontDeskDraft`」并交给 `adoptTask` 转 `queued`。
7. `plugins/orchestrator/src/prompt.ts`
   - `toolsEnabled` 块的可用工具行按 `sayEnabled` 追加 control/rollback 用法（不新增编号规则）。
8. 文档与测试见 §6。

## 5. 边界

- 不新增决策 JSON 动作；控制类操作由模型直接调工具，随后用 `say` 回话。
- 不开放审批（`approve`）：审批仍只走审批卡。
- 不改 `tasks` / `task_threads` / `inbox` schema。
- 不把 `turnGuard` 装到 `task_submit` / `task_status`（前者由宿主收养，后者只读）。
- worker / headless 路径行为不变。

## 6. 验证

| 套件 | 内容 |
|---|---|
| `verify-tasks` | 缺票拒绝、旧票拒绝、别线程拒绝、释放线程拒绝、同线程通过；`only` 四工具注册；草稿 `waiting_approval` 不可 claim、adopt 后转 `queued` 且标记移除 |
| `verify-serve` | write-tools 打开时四工具 + guard env；关闭时两工具、无 guard |
| `verify-orchestrator` | 提示含 control/rollback 用法与“明确要求才动任务” |
| `verify-gateway` / `verify-host` | 回归（票据语义未改） |
| 全局 | `node scripts/build.mjs`、`verify-all.mjs`、`check-style.mjs` |

## 7. 发布与回滚

- `release.mjs prepare/verify/switch` → `systemctl restart dsh-wfxm`。
- 服务 `sdk` profile 已有 `@dsh-wfxm/tasks` / `@dsh-wfxm/gateway` bundle，无需新增安装步骤。
- 实测：对同线程任务发「看一下任务 <id 或序号> 的状态」「暂停/恢复它」，模型 `task_status` 查 id →
  `task_control(..., turnId=…)` → `say` 回话；再发「回滚」验证 `task_rollback`。
- 回滚：`DSH_WFXM_FRONTDESK_WRITE_TOOLS=0` 重启 → 工具面回到两工具、`TURN_GUARD` 不再注入。

## 8. 实施记录

（实施完成后回写）

### 8.1 实施记录（2026-12-01）

- `tasks`：`TaskToolsDeps` 增 `requireTurn` / `turnGuard`；`task_control` / `task_rollback` 增 `turnId` 并前置
  `assertTurn`；`apply()` 在 `DSH_WFXM_TASK_TOOL_TURN_GUARD=1` 时用同一 `ops.sqlite` 打开 ① store，校验
  「票据存在 / `thread_id` 非空 / 最新 inbound / ⑤ `task_threads` 归属且未释放」；`@dsh-wfxm/gateway` 提为 dependency。
- `serve`：write-tools 打开时 `TASK_TOOL_ONLY` 扩为四工具并注入 `TURN_GUARD=1`；日志改为四工具与
  `say + task_control / task_rollback`。
- `orchestrator`：提示词在 write-tools 下追加 control/rollback 用法与“明确要求才动任务”；
  `foreground.adopt()` 接受前台草稿（`waiting_approval` + `frontDeskDraft`）并转 `queued`。
- 真机暴露并修复：前台 `task_submit` 与 worker 抢跑导致 `task-not-adoptable` 与重复任务；草稿泊车后消除（X6）。
- 验证：tasks **148**（新增 2 例：deps 契约、apply 端到端越权矩阵）、orchestrator **91**、gateway **161**、
  host **77**、serve **14**；`verify:all` **57 passed / 0 failed / 1 advisory**；`check-style` 251 files；
  `verify-docs` 23 files / 662 links。
- 生产：release **2026.12.01-8 → -9**（-9 含抢跑修复），`/etc/dsh-wfxm/env` 保持
  `FRONTDESK_TOOLS=1` / `FRONTDESK_WRITE_TOOLS=1`，重启日志为
  `front:tools task_submit / task_status / task_control / task_rollback enabled` +
  `front:write-tools say + task_control / task_rollback enabled (turn ticket)`。
- 飞书网页版 owner 真机：建任务只产生 1 条（事件链 `created → waiting_approval → adopted → started`）；
  「帮我验收任务 <id>」触发 `task_control(verify)` → 新增 `task.verified` 事件、`outbox` 1 条 `say`
  正常回话。开关 `WRITE_TOOLS=0` 重启后回到两工具且无 write-tools 日志；恢复 `=1` 后四工具日志重现。
- 真机暴露并修复（X6）：首轮 `task-not-adoptable` + 重复任务（一条无线程绑定）；草稿泊车后同场景只产生 1 条任务。

# Slice BY Spec — 状态对账 + J5 个人待办清单

> 日期：2026-12-01。上游：`docs/08` J5（提醒与个人待办）、`docs/09` §9.1/§9.3、`docs/15`（表归属）。
> 目标：把 J5 从“只有提醒”补到“提醒 + 个人待办清单”，并修正 `docs/09` 里已经过时的
> C6（Docker）/ G3（任务与会话日报）判定。不改端口层契约，不引入新进程或新依赖。

## 1. 范围

| 项 | 做 | 不做 |
|---|---|---|
| 状态对账 | `docs/09` 的 C6 / G3 / L10 / §9.1 与代码一致 | 不改 `docs/status.json`（其中无 J5/G3/C6 条目） |
| 待办清单 | 新增 `todos` 表 + `todo_add` / `todo_list` / `todo_done` 前台动作 + 回执 + 日报段 | 不做待办截止时间（那是提醒 J5）、不做删除/撤销 UI、不做 Web 页面 |
| 数据 | 与提醒同库同模块（`@dsh-wfxm/reminder`），`schema_migrations(module='reminder', v2)` | 不复用 `reminders` 表（语义、索引、状态机都不同） |

**产品语义区分**（写进提示词，避免模型混用）：

- **提醒**：到点推送通知（一次性 / 每天 / 每周），绑定创建线程。
- **待办**：个人清单，没有时间；owner 自己决定什么时候做，`todo_done` 勾掉。
- **任务**：交给执行者做、有执行记录与回执；待办永远不进 ⑤。

## 2. 数据模型（`docs/15` 增量）

```sql
CREATE TABLE IF NOT EXISTS todos (
  id            TEXT PRIMARY KEY,          -- UUID
  owner_id      TEXT,                      -- ① actors.id；未配对时 NULL
  thread_id     TEXT NOT NULL,             -- 创建线程（来源，不用于过滤）
  text          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('open','done')),
  source_msg_id TEXT,
  created_at    TEXT NOT NULL,
  done_at       TEXT
);
CREATE INDEX IF NOT EXISTS ix_todos_owner ON todos(owner_id, status, created_at);
CREATE INDEX IF NOT EXISTS ix_todos_thread ON todos(thread_id, status);
```

- **唯一写者**：`@dsh-wfxm/reminder`（与 `reminders` 同模块）。
- **作用域**：待办是**个人清单**，按 `owner_id` 全局可见；不按线程过滤（与提醒相反）。
  `owner_id IS ?` 兼容未配对（NULL）与单 owner 两种情形。
- **删除**：只把 `status` 改 `done`，不物理删除；同文本允许重复（列表本身就是清单）。
- **迁移**：新增 `plugins/reminder/migrations/002_todos.sql`；`verify-migrations` 自动核对连续性。

## 3. 端口与工具面

`@dsh-wfxm/reminder` 新增：

- `createTodoStore(dbPath)` → `TodoStore`
  - `create({ ownerId, threadId, text, sourceMsgId?, now? })`（`text` 去空白、1..200 字）
  - `listOpen(ownerId: string | null, limit = 20)`：`open` 按 `created_at` 升序
  - `countOpen(ownerId)`
  - `markDone(id, now?)`：只对 `open` 生效，返回新行或 `null`
  - `get(id)` / `close()`
- `createTodoPort(store, clock?)` → `TodoPort`（前台用，视图为 `{ id, text, createdAt }`）

前台动作（`plugins/orchestrator`，仍走 JSON 决策，不给决策模型工具）：

| 动作 | 结构 | 语义 |
|---|---|---|
| `todo_add` | `{action:"todo_add","text":"买猫粮"}` | 记一条；不建任务、不设提醒 |
| `todo_list` | `{action:"todo_list"}` | 列出 owner 全部未完成待办（编号从 1 起） |
| `todo_done` | `{action:"todo_done","index":2}` | 勾掉本轮列表第 2 条 |

- 由 `todoListEnabled` 开关门控；端口缺失时三种动作解析为 `todo-unavailable`。
- `text` 上限 200 字；`index` 1..20（与列表上限一致）；越界或已完成后消失都回可读话术。
- 本轮只读一次 `listOpen`，prompt 里的序号、`todo_list`、`todo_done` 共用同一份快照。

## 4. 宿主与接线

- `scripts/serve.mjs` 的 storage 步创建 `stores.todos = createTodoStore(config.dbPath)`，
  `assertModules` 加入 `createTodoStore`，启动日志 `modules` 增 `todos: 'on'`。
- `foregroundFactory` 注入 `todos: createTodoPort(stores.todos)`。
- `plugins/host`：
  - `ForegroundOutcome` 增 `todo-added` / `todo-list` / `todo-done`；
  - `TURN_ROUTE_ACTION`：`todo-added`/`todo-done` = `accept`，`todo-list` = `answer`；
  - 回执由宿主生成（模型只决定）：
    - `已记下待办：「…」（当前 N 条未完成）。`
    - `当前待办：\n1. …` / `当前没有未完成的待办。`
    - `已完成：「…」（还剩 N 条）。`
- 日报：`taskDigest` 产出末尾追加 `待办：N 条未完成\n· …`（最多 3 条），
  与任务/预算同一消息；没有待办时不加段。待办不是任务，不写 `tasks`。

## 5. 边界与不变量

1. 前台仍只写自己的表（`todos`），不执行外部动作（AR25 / #11）。
2. 待办永不被 ⑤ 领取：不创建 task、不绑定 thread、不产生执行回执。
3. 待办不是提醒：没有 `due_at`，不参与 host pump；J11「到期提醒」仍由提醒 + 记忆承担。
4. 提示词必须显式区分「待办（todo_add）」「提醒（remind）」「要做的事（task）」。
5. 未配对消息（`actor` 为 null）写入 `owner_id=NULL`，只在同样未配对时可见；不猜测 owner。

## 6. 验证

| 套件 | 内容 |
|---|---|
| `verify-reminder` | 迁移 v2 落表；create/listOpen/count/markDone/get；owner 隔离与 NULL 隔离；长度/空文本拒绝；完成后不再出现在列表；重复打开幂等 |
| `verify-orchestrator` | `parseDecision` 三动作门控与参数校验；prompt 含待办列表与三种动作；端到端「记待办 → 看待办 → 完成第 1 条」；端口缺失降级 |
| `verify-host` | 三种 outcome 的路线归类与回执文案；列表为空文案 |
| `verify-serve` | storage 迁移包含 `reminder` 模块（todos 表随 v2）；`createTodoStore` 进入 `assertModules` |
| 全局 | `node scripts/build.mjs`、`verify-all.mjs`、`check-style.mjs`、`verify-docs` |

## 7. 文档与发布

- 文档：`docs/08` J5、`docs/09` J5 + §9.1、`docs/15`（`todos` 表）、`docs/16` §12.152、
  `docs/17` §二（前台动作与规则）、`docs/06` §六（风险台账）、`AGENTS.md` §4。
- 无新增环境变量；开关回滚 = 发布回退（前置台端口由代码注入，不靠 env）。
- 发布：`release prepare/verify/switch` → `systemctl restart dsh-wfxm` → 飞书网页版真机：
  「记个待办：买猫粮」→「看我的待办」→「完成第 1 条」→ 次日任务日报含待办段。

## 8. 实施记录

（实施完成后回写）

### 8.1 实施记录（2026-12-01）

- `reminder`：`migrations/002_todos.sql` + `src/todos.ts`（`createTodoStore`，owner 作用域、`open→done`、
  200 字上限、同库 WAL）；`view.ts` 增 `createTodoPort` / `TodoView`；`index.ts` 导出；`verify-reminder` **19/19**。
- `orchestrator`：`decision.ts` 增 `todo_add` / `todo_list` / `todo_done` 与 `todoListEnabled` 门控；
  `prompt.ts` 注入未完成待办列表、三种动作与「待办≠提醒≠任务」规则；`foreground.ts` 每轮只读一次列表并执行三种动作。
- `host`：`ForegroundOutcome` 增三种待办结果，`TURN_ROUTE_ACTION` 记 `accept/answer/accept`，宿主生成三段回执；
  `verify-host` **78/78**。
- `serve`：storage 步建 `stores.todos` 并进 `assertModules`；`foregroundFactory` 注入 `createTodoPort`；
  `modules` 日志增 `todos: 'on'`；任务日报末尾追加「待办：N 条未完成」+ 最多 3 条。
- 状态对账：`docs/09` C6（Docker 已做、k8s 未做）、G3（任务/会话日报已接线）、L10、§9.1、J5 全部同步；
  `docs/08` J5、`docs/15 §十八`、`docs/16 §12.152`、`docs/17 §二`、`docs/06 §六`、`AGENTS §4` 回写。
- 验证：reminder **19**、orchestrator **95**、host **78**、serve **14**、migrations **11**；
  `verify:all` **57 passed / 0 failed / 1 advisory**；`check-style` 252 files；`verify-docs` 23 files / 668 links。
- 生产：release **2026.12.01-9 → -10**，服务 `dsh-wfxm` active；重启日志
  `modules {"foreground":"orchestrator",…,"todos":"on"…}`。
- 飞书网页版 owner 真机：「记个待办：买猫粮」→「已记下待办：「买猫粮」（当前 1 条未完成）。」；
  「看我的待办」→「当前待办：1. 买猫粮」；「完成第 1 条」→「已完成待办：「买猫粮」（还剩 0 条）。」。
  库内 `todos` 1 行 `status=done`、`owner_id` 落值；`tasks` 无新增（待办未进 ⑤）。
- 回滚：本片新增 `reminder` v2，旧 release（`2026.12.01-9`）在含 v2 的库上启动期
  fail-closed（`migration reminder v2: applied … has no matching file`，已在临时库实测）；
  回滚必须连库还原升级前备份，不能只切软链。

# Slice BZ Spec — Web 深度会话（`chat` preset）

> 日期：2026-12-01。上游：`docs/11 §2.1`（Web 端 = 控制台）、`docs/17 §二`（`chat` 仅 Web 深度会话）、
> `docs/15`（`session_routes.session_kind`）、`docs/16 §三`（零入站）与 `§12.41`（管理面路由）。
> 目标：把「Web 深度会话」从设计稿落成可运行的第二交互面：loopback 上的 dsh Web GUI，
> 挂本仓的工具插件与 ③ 管理面；**不接收渠道事件、不自动触发、不替代飞书前台**。

## 1. 范围

| 项 | 做 | 不做 |
|---|---|---|
| 运行形态 | 独立 systemd unit `dsh-wfxm-web.service`，`dsh --profile wfxm-web`，只绑 `127.0.0.1:3080` | 不改 `serve.mjs`、不让主服务监听端口、不做公网入口 |
| preset | `wfxm-web` = `dsh-base` + `dsh-web-app` + 本仓 `knowledge/mail/calendar/svcops/governance` | 不把 `gateway` / `tasks` 整包挂进 Web：`say` 无渠道、任务工具需要宿主采纳与线程票据 |
| 提示词 | `deploy/web/chat.patch.yml`：身份、四域、治理硬约束、不可信内容只当数据 | 不复制前台六块提示的全量预算装配（后续再收口） |
| 管理面 | ③ 的 Grant / 审计路由随 `ctx.inject(['webServer'])` 自动挂上；Bearer `DSH_WFXM_ADMIN_TOKEN` | 不新增管理 UI，不注册任何管理类模型工具（AR26） |
| 审批 | 复用 dsh Web 自带审批 UI；`mail_*` / `calendar_*` / `svc_*` 仍按工具内 R2/R3 请求审批 | 不把审批塞进前台 JSON 决策，不做第二套审批协议 |
| 会话 | Web 会话归 dsh session log；`session_routes.chat` 行**不写**（Web 不经 ①，没有可路由的渠道会话） | 不伪造 `orchestrator` 行，不把 Web 会话混进 IM 线程 |

**与飞书前台的隔离**：Web 深度会话只由浏览器显式发起；`serve` 的 ① 不向它投递任何入站事件，
它也不自动创建任务。两个进程共享 `ops.sqlite`（工具、记忆、审计、授权），但各自只经模块 API 读写。

## 2. 部署资产

| 文件 | 作用 |
|---|---|
| `deploy/web/chat.patch.yml` | `--patch` 叠加层：`system-prompt.personaPrefix` 定义 Web 深度会话身份与硬约束；不禁用任何工具 |
| `deploy/systemd/dsh-wfxm-web.service` | `User=dshwfxm`、`EnvironmentFile=/etc/dsh-wfxm/env`、`--host 127.0.0.1 --port 3080 --no-open`、复用主 unit 的硬化与 `ReadWritePaths` |
| `deploy/install.sh` | 安装 unit（**不 enable、不 start**）；profile 与插件接线仍走 `scripts/install-profile-bundle.mjs` |
| `deploy/systemd/dsh-wfxm.env.example` | 补 `DSH_WFXM_ADMIN_TOKEN`（管理面 Bearer；未配即 401）与 Web 端口说明 |
| `scripts/verify-web.mjs` | 静态门禁：unit 只绑 loopback、patch 不注册禁用项、安装器幂等、`install.sh` 覆盖 unit |

**profile 一次性接线**（生产机，root 执行；幂等）：

```bash
sudo -u dshwfxm -H env DSH_HOME=/var/lib/dsh-wfxm/home/.dsh \
  dsh --profile wfxm-web --from-default-profile web --dump-config >/dev/null
for b in knowledge mail calendar svcops governance; do
  node scripts/install-profile-bundle.mjs --bundle @dsh-wfxm/$b \
    --package-dir /opt/dsh-wfxm/current/plugins/$b \
    --profile-dir /var/lib/dsh-wfxm/home/.dsh/profiles/wfxm-web
done
chown -R dshwfxm:dshwfxm /var/lib/dsh-wfxm/home/.dsh/profiles/wfxm-web
```

## 3. 运行与访问

- `systemctl start dsh-wfxm-web`；日志第一行打印 `dsh web: http://127.0.0.1:3080/?token=…`。
- 远程访问只经 SSH 隧道：`ssh -L 3080:127.0.0.1:3080 <host>`，然后在浏览器打开日志里的 URL。
- 管理面：`/admin/grants`、`/admin/audit`；请求带 `Authorization: Bearer $DSH_WFXM_ADMIN_TOKEN`，
  写操作另带 `x-dsh-wfxm-admin: 1`（沿用 ③ 现有约束）。
- 模型：使用服务 HOME 的 `.credentials.yaml`；`DSH_PERMISSION_MODE=workspace-write`，
  工作目录 `/var/lib/dsh-wfxm/workspace`，原生工具由 dsh 沙箱与审批约束。

## 4. 边界与不变量

1. **零入站不变**：主 unit 仍不监听；Web unit 只绑 `127.0.0.1`，`install.sh` 不 enable 它。
2. **前台唯一不变**：IM 的 `chat|command|event` 仍只进 `orchestrator`；Web 不经 ①，不接收渠道事件。
3. **审批不绕**：Web 里的 R2/R3 写入仍由工具向 dsh 审批服务请求；无审批即不执行。
4. **工具面最小**：不挂 `gateway`（无渠道回执）与 `tasks`（`task_submit` 需要宿主采纳/线程票据），
   避免出现「建了任务没人接」或「say 找不到收件人」。
5. **回滚无需迁库**：本片不新增迁移；回滚 = `systemctl stop/disable dsh-wfxm-web` + 删除 `wfxm-web` profile。

## 5. 验证

| 套件 | 内容 |
|---|---|
| `verify-web` | unit/patch/install.sh 静态断言；安装器三包顺序安装与二次幂等；非法 bundle 拒绝 |
| `verify-grants-admin` / `verify-audit-admin` | 既有挂载与鉴权回归（不变） |
| 真机（本机 profile 与生产 profile） | `GET /` 无 token 401、带日志 token 200；`/admin/grants` 无 token 401、带 Bearer 200 |
| 全局 | build / verify:all / check-style / verify-docs |

## 6. 实施记录（2026-12-01，release `2026.12.01-11`；`-12` 刷新文档）

| 项 | 结果 |
|---|---|
| 资产 | 新增 `deploy/web/chat.patch.yml`、`deploy/systemd/dsh-wfxm-web.service`、`scripts/verify-web.mjs`；`install.sh` 安装但**不 enable**；env 模板只提示 Web unit，不预置令牌 |
| profile | 生产 `wfxm-web` 由 dsh 自带 `web` 模板创建，挂 `knowledge/mail/calendar/svcops/governance`；链接指向 `/opt/dsh-wfxm/current`，切软链跟随 |
| 本机 | `verify-web` 6/6；临时 profile 启动后 `/` 无 token 401、日志 token 200（30KB HTML）、`/admin/grants` 401/200、`/admin/audit` 200 |
| 生产 | unit `active`，仅 `127.0.0.1:3080`；主服务 `dsh-wfxm` 仍 `active` 且不监听；同一组 401/200 通过；浏览器真机发 `READY`，1 秒内回复并自述可用文件/shell/搜索/邮件/日历/服务工具 |
| 回滚 | `systemctl stop dsh-wfxm-web` → `inactive`、3080 关闭、主服务不受影响；unit 保持 `disabled`；本片无迁移，无需还原库 |
| 门禁 | build ok（20 包）；check-style ok；verify-docs ok（23 文件）；verify-all **60 套件：58 passed / 0 failed / 1 advisory（live 跳过 + preimages 告警）** |
| 真机注意 | Web UI 的 workspace 是浏览器状态，首次打开需在左上角选 `/var/lib/dsh-wfxm/workspace`；`/tmp` 在 `PrivateTmp` 内，重启即失，不要用于正式工作 |

**已知差异**：`chat` preset 的工具面没有挂 `gateway` 与 `tasks`——前者需要渠道收件人，后者需要宿主采纳与线程票据。
因此 Web 会话暂不能新建任务，任务仍由 IM 前台创建；这是有意的风险收敛，待 Web→任务回执通道落地后再开。

# Slice CA Spec — 管家决策收口（P0-1）

> 日期：2026-12-01。上游：[docs/23 §三](docs/23-分层需求与功能设计.md) 与 §七 P0-1。
> 目标：把管家层模型决策收口为 **七动作**，把提醒/待办/邮件待办/日历只读降为 **S1 原子动作**；
> **不改任务层、不改表、不改迁移**。任务创建单入口（P0-2）与发言单路径（P0-3）留到下一片。

## 1. 范围

| 做 | 不做 |
|---|---|
| `decision.ts`：七动作联合类型与解析；旧动作拒绝 | 不引入 `TaskPort`/移除 `task_submit`（P0-2） |
| `foreground.ts`：S1 规则先行；七动作映射到现有 outcome | 不改 `SpeechPort`/`say`（P0-3） |
| `prompt.ts`：只教七动作，不再教生活域动作 | 不改任务状态机/回执语义（P1-2） |
| 测试：解析、匹配、前台行为、降级 | 不新增数据库迁移 |

## 2. 七动作契约

| 动作 | 必填 | 约束 | 语义 |
|---|---|---|---|
| `answer` | `text` | ≤ 4000 字 | 直接回答问题 |
| `ack` | `text` | ≤ 4000 字 | 接单确认（说明要做什么/预期结果） |
| `ask` | `text` | ≤ 4000 字 | 追问一个具体问题 |
| `accept` | `intent`、`risk` | intent ≤ 500；risk 仅 R0/R1；`taskId` 过渡期可选 | 派单；仍走现有 `task_submit`/adopt 或 `createTask` |
| `attach` | `text` | ≤ 500；必须存在活任务 | 把消息作为输入投给活任务 |
| `ignore` | — | `reason` 可选 ≤ 200 | 无动作、无回复；留 `route_decisions` |
| `stop` | — | 仅当线程恰好一个活任务 | 取消该任务；无活任务则回复说明 |

**旧动作一律拒绝**：`reply` / `task` / `queue` / `remind` / `reminders` / `cancel_remind` /
`todo_add` / `todo_list` / `todo_done` / `mail_todos` / `calendar_view` 均解析为 `unknown-action`。
模型提示不再出现这些名字；若模型仍输出，降级到规则前台并留痕。

## 3. S1 原子动作（模型之前）

顺序：`quickAnswer` → 日历只读 → 邮件待办 → 提醒 → 待办 → 模型。

| 规则 | 命中示例 | 行为 |
|---|---|---|
| 提醒列表 | “我的提醒”“提醒列表” | `reminder-list` |
| 取消提醒 | “取消第 2 条提醒”“删除提醒 1” | `reminder-cancelled`；序号越界回说明 |
| 设提醒 | “明天 9 点提醒我开会”“30 分钟后提醒我喝水”“每天 8 点提醒我吃药”“每周一 9:30 提醒我开会” | `reminder-created`；时间解析失败但含“提醒” → 回“什么时候提醒？” |
| 待办新增 | “记一下买猫粮”“加个待办：交电费” | `todo-added` |
| 待办列表 | “我的待办”“待办清单” | `todo-list` |
| 待办完成 | “完成待办 2”“待办 2 完成” | `todo-done`；序号越界回说明 |
| 日历只读 | 现有 `matchCalendarViewRequest` | `reply`（沿用） |
| 邮件待办 | 现有 `matchMailTodoRequest` | `reply`（沿用） |

- 时间解析支持：`今天/明天/后天 HH:MM`、`N 分钟/小时后`、`每天 HH:MM`、`每周X HH:MM`、
  `YYYY-MM-DD HH:MM`；时区按 `Asia/Shanghai`，存储用 UTC ISO。
- 规则命中时 **不调用模型**；`route_decisions.reason` 写 `desk:<kind>`。
- 端口缺失时仍回“暂不可用”，不落库、不建任务。
- 规则保守：解析失败不猜；含“提醒”但无时间 → 追问；其余落模型（模型只能 `ask/accept/ignore`）。

## 4. 提示词

- 只列七动作及各自字段；删除提醒/待办/邮件/日历动作说明。
- 不再注入待触发提醒与未完成待办列表（由 S1 直接回答，减少模型“顺手做”的诱因）。
- 保留：项目名、线程活任务摘要、近期对话、当前时间、工具开关、`turnId`。

## 5. 测试

| 套件 | 新增/修改 |
|---|---|
| `verify-orchestrator` | 七动作解析；旧动作全拒绝；S1 匹配（提醒/待办/日历/邮件）；命中时 `decide` 调用次数为 0；attach/ignore/stop 行为；降级 |
| `verify-semantic` | 提示中不再出现旧动作名；七动作齐全 |
| 全局 | build / verify:all / check-style / verify-docs |

## 6. 回滚

本片无迁移、无表变更；回滚 = 切回上一 release。若出现行为异常，可先关 `DSH_WFXM_FRONTDESK_TOOLS`
回到纯 JSON 决策（但七动作契约仍生效）。

## 7. 实施记录

- **代码**：`decision.ts` 仅解析七动作，旧动作（`reply/task/queue/remind/reminders/cancel_remind/todo_*/mail_todos/calendar_view`）返回
  `unknown-action`；新增 `desk.ts` 纯函数匹配器（提醒列表/取消/创建、待办新增/列表/完成），时间按 `Asia/Shanghai`
  墙钟解析、存 UTC ISO，一次性提醒的过去时间不命中 → `reminder-need-time`；`foreground.ts` 规则顺序为
  `quickAnswer → 日历只读 → 邮件待办 → 提醒 → 待办 → 模型`，命中时 `decide` 调用次数为 0，`route_decisions.reason`
  写 `desk:<kind>`；七动作映射：`answer/ack/ask` → reply + `decision:<action>`，`accept` → 现有建任务路径，
  `attach` → `queue`，`ignore` → `none` + `decision:ignore`，`stop` → 单活任务 `cancelled`（无活任务回说明）；
  `prompt.ts` 只教七动作，不再注入提醒/待办列表。旧模型驱动的提醒/待办/邮件/日历分支已删除（底层端口保留）。
- **测试**：`verify-orchestrator` 107 passed / 0 failed（七动作解析、旧动作拒绝、S1 匹配、命中零模型、
  attach/ignore/stop、过去时间提醒、降级）；`verify-semantic` 17 passed（只教七动作、旧动作名不出现）。
- **门禁**：build ok；check-style ok（254 files）；verify-docs ok（24 files / 60 suites）；
  verify-all **58 passed · 0 failed · 1 advisory（live 跳过 + preimages 告警）**。
- **发布**：release `2026.12.01-14` prepare/verify 8/8、switch 完成；`systemctl restart dsh-wfxm` 后 `active`，
  启动 8/8（channel ready）；release 目录内复跑 `verify-orchestrator` 107 passed / 0 failed。
- **真机抽测**：当前环境访问 `feishu.cn` 超时，无法从飞书网页发消息；待 owner 在私聊发「我的提醒」/「提醒我处理邮件」
  核对 `route_decisions.reason` 出现 `desk:reminder-list` / `desk:reminder-need-time`。
- **回滚**：切回 `2026.12.01-13`；本片无迁移、无表变更。

# Slice CB Spec — 任务单入口 + 发言单路径（P0-2 / P0-3）

> 日期：2026-12-01。上游：[docs/23 §七 P0-2/P0-3](docs/23-分层需求与功能设计.md)。
> 目标：把任务创建收口为 `accept → TaskSubmitPort.submit`，前台不再注册 `task_submit`；
> 把发言收口为 `reply` 单路径，前台不再挂 `say`，宿主删除 `front-say:` 去重。
> **不改任务状态机、不改表、不改迁移、不改 worker。**

## 1. 范围

| 做 | 不做 |
|---|---|
| `foreground.ts`：`accept` 只经 `TaskSubmitPort.submit`；删除 `adopt` 分支 | 不改任务 store 的 `adoptTask`（保留给测试/后续清理） |
| `serve.mjs`：前台任务工具面去掉 `task_submit`；注入 submit 端口 | 不改 worker 的工具面 |
| `decision.ts` / `prompt.ts`：`accept` 不再带 `taskId`，不再教 `task_submit` | 不改 `parseDecision` 的七动作契约 |
| `foreground.ts` / `prompt.ts` / `serve.mjs`：删除前台 `say` 开关与提示 | 不删除 executor 使用的 `say` 工具 |
| `host.ts`：`reply` 总是入 outbox，删除 `front-say:` 抑制 | 不改回执/提醒/任务 ack 的出站路径 |
| 测试：submit 端口、单发言、旧工具面消失 | 不新增数据库迁移 |

## 2. 任务单入口

### 2.1 `TaskSubmitPort`

```ts
export interface TaskSubmitInput {
  intent: string
  risk: DecisionRisk
  expert: string | null
  threadId: string
  originMsgId: string
  correlationId: string
  projectId: string | null
}
export interface TaskSubmitPort {
  submit(input: TaskSubmitInput): { taskId: string; note?: string }
}
```

- `@dsh-wfxm/tasks` 提供 `createFrontDeskTaskSubmit(store)`：确定性风险计划 + 断言 + `createTask` + `bindThread`，
  与旧 `foreground.createTask` 行为一致。
- 前台 `accept`：`live !== null` → 投递输入；否则 → `submitTask.submit(...)`；
  端口缺失或抛错 → 降级并留 `task-submit-unavailable` / `task-submit-failed`。
- 前台不再调用 `tasks.createTask` / `tasks.adoptTask`；不再读取 `frontDeskDraft`。

### 2.2 工具面

- `serve.mjs`：`DSH_WFXM_TASK_TOOL_ONLY` 只允许 `task_status`（write 打开时加 `task_control,task_rollback`）。
- 删除 `holdUntilAdopted` 的前台语义：前台不再注册 `task_submit`，因此不会产生草稿。
  （store 的 adopt/draft 代码保留，作为无生产者的内部 API，待单独清理。）
- `decision.ts`：`accept` 只认 `intent` / `risk`；`taskId` 字段忽略（不报错，避免旧模型输出整轮失败）。

## 3. 发言单路径

- `serve.mjs`：`DSH_WFXM_GATEWAY_TOOL_ONLY='none'`，前台 SDK 子进程不挂 `say`。
- `prompt.ts`：删除 `say` 说明与“回合票据”里的 `say` 用法；写工具开启时仍注入票据供
  `task_control` / `task_rollback` 使用。
- `host.ts`：删除 `front-say:` 抑制；`turn.action === 'reply'` 一律入 outbox（同一轮一条）。
- `gateway/src/tools.ts`：删除 `say` 成功后的 `front-say:` 决策写入（已无消费者）。
  executor 仍可用 `say`（无 `turnId`），出站路径不变。

## 4. 提示词

- `accept` 示例固定为 `{"action":"accept","intent":"…","risk":"R0"}`。
- 工具说明：`task_status`（只读）；write 工具开启时再加 `task_control` / `task_rollback` + 票据说明。
- 规则 2 改为“需要真实世界的数据或副作用 → accept”，不再要求先调 `task_submit`。

## 5. 测试

| 套件 | 新增/修改 |
|---|---|
| `verify-orchestrator` | accept 经端口建一次任务并绑定线程；端口缺失/抛错降级；提示不含 `task_submit`/`say`；单发言人 |
| `verify-host` | 删除 front-say 抑制用例；`reply` 总是出一条 |
| `verify-gateway` | `say` 不再写 `front-say:` 决策 |
| `verify-serve` / `verify-tasks` | 工具面字符串与 enforcer 断言更新 |
| 全局 | build / verify:all / check-style / verify-docs |

## 6. 回滚

无迁移、无表变更；回滚 = 切回上一 release。`DSH_WFXM_FRONTDESK_TOOLS=0` 仍可退回纯 JSON 决策；
`DSH_WFXM_FRONTDESK_WRITE_TOOLS=0` 关闭控制/回滚工具面。

## 7. 实施记录

- 代码：`plugins/tasks/src/frontdesk.ts`（`createFrontDeskTaskSubmit`）、`foreground.ts`（accept 只经 `submitTask`，
  删 `createTask`/`adopt`，端口缺失/抛错降级）、`decision.ts`（`accept` 无 `taskId`，旧字段忽略）、
  `prompt.ts`（无 `say`，accept 无 `taskId`，写工具票据保留）、`serve.mjs`（工具面 `task_status[,…]`、`GATEWAY_TOOL_ONLY=none`、
  注入 submit）、`host.ts`（reply 总是入 outbox）、`gateway/src/tools.ts`（不再写 `front-say:`）；
  `dev-web.mjs` / `e2e-smoke.mjs` 同步注入。
- 测试：orchestrator **107/107**、host **78/78**、gateway **161/161**、tasks **148/148**、serve **14/14**；
  `verify:all` **58 passed · 0 failed · 1 advisory**；`check-style` **255 files ok**；`verify-docs` **24 files / 698 links**。
- 发布：`2026.12.01-15`（`current` 已切、`dsh-wfxm` active，日志 `front:tools task_status / task_control / task_rollback enabled`
  与 `front:write-tools task_control / task_rollback enabled (turn ticket)`；N-1 `2026.12.01-14` verify 通过可回滚）。
- 真机：待网络/owner 发一条消息核对「只建 1 个任务、本轮只回 1 条」；`route_decisions` 无 `front-say:`。


# Slice CC Spec — 任务报告语义（P1-2，2026-12-01）

> 日期：2026-12-01。上游：[docs/23 §4.11 / §4.13 / §4.14 / §4.17 / §七 P1-2](docs/23-分层需求与功能设计.md)。
> 目标：冻结回执 outcome 词汇并可排序/幂等；重启恢复写 recovery note；owner 发起的任务优先领取且后台不被饿死；
> 预算耗尽转 `paused` 而不是伪装 `failed`。
> **不新增 `tasks.status`；不改审批/验证/合并；不做 evidenceRefs（留给 P1-3）。**

## 1. 范围

| 做 | 不做 |
|---|---|
| 迁移 018：`tasks.priority`、`receipts.outcome`、`receipts.seq` | 不改 `tasks.status` 枚举（T-D1） |
| `writeReceipt` 必带 outcome；终态映射 ready/failed/dropped | 不写 `progress` / `waiting_*` / `blocked` 回执（仍只是词汇预留） |
| `claimTask` 人优先 + 后台防饿死 | 不实现多 worker 槽位调度（当前常驻单 worker） |
| 预算耗尽 → `paused` + `budget_exhausted` | 不改 executor 的预算计量 |
| 租约过期恢复写 `task.recovered` 事件与回执说明 | 不自动回滚副作用（T-D4/T-D5 仍由 owner 显式触发） |
| gateway/host 回执带 outcome 并渲染 | 不改 outbox 重试/去重机制 |

## 2. 数据契约

### 2.1 迁移 `plugins/tasks/migrations/018_receipt_outcome.sql`

```sql
ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'human'
  CHECK (priority IN ('human','background'));
CREATE INDEX IF NOT EXISTS ix_tasks_claim
  ON tasks(status, priority, next_attempt_at, created_at);

ALTER TABLE receipts ADD COLUMN outcome TEXT NOT NULL DEFAULT 'failed'
  CHECK (outcome IN ('progress','waiting_input','waiting_approval','ready','blocked','failed','dropped'));
ALTER TABLE receipts ADD COLUMN seq INTEGER;

UPDATE receipts SET outcome = CASE (SELECT t.status FROM tasks t WHERE t.id = receipts.task_id)
  WHEN 'succeeded' THEN 'ready'
  WHEN 'cancelled' THEN 'dropped'
  ELSE 'failed' END;

UPDATE receipts SET seq = (
  SELECT COUNT(*) FROM receipts r2
   WHERE r2.task_id = receipts.task_id
     AND (r2.created_at < receipts.created_at
          OR (r2.created_at = receipts.created_at AND r2.rowid <= receipts.rowid))
);

DROP INDEX IF EXISTS ux_receipts_round;
CREATE UNIQUE INDEX IF NOT EXISTS ux_receipts_seq ON receipts(task_id, seq);
```

- 只加列/换索引，旧库原地升级；`receipts.round` 保留（`recentThreadResults` 仍按 round 取本轮回执）。
- `seq` 允许 NULL 仅为兼容 ADD COLUMN；应用写入恒赋值，回填后 `(task_id, seq)` 唯一。

### 2.2 回执类型（`plugins/tasks/src/model.ts`）

```ts
export type ReceiptOutcome =
  'progress' | 'waiting_input' | 'waiting_approval' | 'ready' | 'blocked' | 'failed' | 'dropped'

export interface Receipt {
  id: string; taskId: string; round: number | null
  outcome: ReceiptOutcome   // 新增
  seq: number               // 新增：任务内 1 起递增
  summary: string; evidenceLocator: string | null
  externalMsgId: string | null; deliveredAt: string | null; createdAt: string
}
```

- `TaskEventType` 增加 `'task.recovered'`。
- `Task` 增加 `priority: TaskPriority`（`'human' | 'background'`）。

### 2.3 写入与状态映射（`plugins/tasks/src/store.ts`）

- `writeReceipt` 入参新增必填 `outcome: ReceiptOutcome`；在事务内取
  `SELECT COALESCE(MAX(seq),0)+1 FROM receipts WHERE task_id = ?` 写 `seq`。
- `doTransition` 终态自动映射：`succeeded → ready`、`cancelled → dropped`、`failed → failed`。
- `toReceipt` / `ReceiptRow` / `insertReceipt` 同步新列；`PendingReceipt` 自动继承。
- `pendingReceipts` 排序改为 `created_at ASC, task_id ASC, seq ASC, rowid ASC`（无线程仍沉底）。
- `recentThreadResults` 的注释不再声称 `ux_receipts_round`；join 条件保持 `r.round = t.round`（每轮仅一条终态回执）。

### 2.4 优先级与领取（`store.ts` / `model.ts` / `frontdesk.ts`）

- `CreateTaskInput.priority?: TaskPriority`，默认 `'human'`；`createTask` 校验并落 `tasks.priority`。
- `TaskSubmitInput.priority?: TaskPriority` 透传（`createFrontDeskTaskSubmit`）。
- `selectWakeable`：

```sql
SELECT id, attempt, max_attempts FROM tasks
 WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
 ORDER BY CASE WHEN priority = 'human' OR created_at <= ? THEN 0 ELSE 1 END,
          next_attempt_at ASC, created_at ASC, rowid ASC
 LIMIT 1
```

- 第二个参数为 `now - BACKGROUND_STARVATION_MS`（常量 `10 * 60_000`，从 store 导出）：
  human 恒优先；后台等待超过 10 分钟获得一次领取机会，避免被连续人消息饿死。
- `claimTask(taskId)` 指定行时保持原语义，不参与排序。

## 3. Worker：预算耗尽

`plugins/tasks/src/worker.ts` 的 `settle()`，在 `retryable` 分支之前：

```ts
if (outcome.status === 'failed' && outcome.failure === 'budget_exceeded') {
  try {
    store.transition(task.id, { to: 'paused', reason: 'budget_exhausted' })
    finishAttemptTracking(task, { outcome: 'cancelled', failureKind: 'budget_exceeded',
      summary: outcome.summary, usage: outcome.usage, terminalStatus: 'paused' })
    return { taskId: task.id, outcome: 'skipped', failure: 'budget_exceeded',
      skipped: 'paused', attempt: task.attempt, wakeAt: null }
  } catch (error) { options.onError?.(error) }
}
```

- `transition` 已写 `task.paused` 事件（payload.reason=`budget_exhausted`），**不写回执**（paused 非终态）。
- owner `继续` 走既有 `resumeTask`（paused → queued，重置尝试预算）。
- 日预算闸（`runOnce` 的 `skipped:'budget'`）不变：任务保持 queued，跨天再领。

## 4. Recovery note（`store.recoverExpiredLeases`）

每个过期租约行在 abort 前统计 `task_checkpoints status='open'` 数量，得到 `sideEffects: 'possible' | 'none'`：

- 追加事件 `task.recovered`：
  `{ phase: 'lease-expired', attempt, action: 'requeued' | 'failed', sideEffects }`。
- 可重跑（attempt < maxAttempts）：事件后再走原 `task.retried`。
- 用尽尝试：失败回执摘要 = 原 `lease expired after N attempt(s)` + 换行 + 恢复说明：

```
恢复说明：上次执行在尝试 N 中断（租约过期），未发现进行中的中间步骤，已重新排队重跑。
恢复说明：上次执行在尝试 N 中断（租约过期），检测到未提交的中间步骤，可能已有副作用；请核对现场后再决定是否重跑。
```

（终态时第二句改为“已达尝试上限，不再重跑。”）
- 不改变回收判定与退避；不自动回滚（副作用交由 `task_rollback` 或 owner 决策）。

## 5. 回执出站与渲染

- `plugins/gateway/src/receipt-relay.ts`：`TaskReceipt` 增 `outcome?: string | null`；
  outbox payload 增 `outcome`；`statusLabel` 先看 outcome（ready/failed/dropped），未知再退回 status。
- `plugins/gateway/src/presentation.ts`：`TaskResultInput` 增 `outcome?`；新增 `taskOutcomeLabel`
  供 `taskResultDraft` 标题使用（同文案：已完成/失败/已取消，未知退回 status）。
- host 侧 `TaskReceiptPort` 由 `store.pendingReceipts` 直接实现，无需改结构；`/diag` 只读回执不受影响。

## 6. 文件与改动清单

| 文件 | 改动 |
|---|---|
| `plugins/tasks/migrations/018_receipt_outcome.sql` | 新迁移（§2.1） |
| `plugins/tasks/src/model.ts` | `ReceiptOutcome`、`TaskPriority`、`Receipt.outcome/seq`、`Task.priority`、`task.recovered` |
| `plugins/tasks/src/store.ts` | `TaskRow/ReceiptRow/toTask/toReceipt/insertTask/insertReceipt`；`CreateTaskInput.priority`；`writeReceipt`；`doTransition` 映射；`pendingReceipts` 排序；`selectWakeable`；`recoverExpiredLeases` |
| `plugins/tasks/src/worker.ts` | `settle()` 预算耗尽分支 |
| `plugins/tasks/src/frontdesk.ts` | `TaskSubmitInput.priority` 透传 |
| `plugins/gateway/src/receipt-relay.ts` | outcome 字段、payload、标签 |
| `plugins/gateway/src/presentation.ts` | outcome 入参与标题标签 |
| `plugins/tasks/scripts/verify-tasks.mjs` | 迁移版本 18、列/索引断言、新用例（§7） |
| `plugins/gateway/scripts/verify-gateway.mjs` | 回执 outcome/payload/渲染用例 |
| `docs/15` / `docs/23` / `docs/06` / `docs/16` / `spec.md` / `tasks.md` | 契约、进度、真机待验、发布记录 |

## 7. 测试

| 套件 | 用例 |
|---|---|
| `verify-tasks` | 默认 priority=human、background 可建；后台先入队但 human 先被领取；后台等待 >10min 后先领取（防饿死）；终态回执 outcome=ready/failed/dropped 且 seq 1,2…；`pendingReceipts` 按 seq 有序；`claimTask` 指定 taskId 仍可领 |
| `verify-tasks` | worker `budget_exceeded` → `paused` + `task.paused{reason:'budget_exhausted'}` + 无回执，`resumeTask` 后可再领 |
| `verify-tasks` | 过期租约有 open checkpoint → `task.recovered{sideEffects:'possible'}`；无 checkpoint → `none`；尝试用尽 → 失败回执摘要含“恢复说明” |
| `verify-gateway` | 回执 payload 带 outcome；dropped 回执文案为“已取消”；ready 为“已完成”；旧行（无 outcome）退回 status |
| 全量 | `verify:all`、`check-style`、`verify-docs` |

## 8. 边界与回滚

- 迁移只加列/回填/换索引，可原地升级；回滚 = 切回上一 release（代码不再读新列时旧列无害）。
- 不改 `tasks.status`、不改审批/验证/合并/出站重试；`blocked` 与 `evidenceRefs` 留到后续切片。
- 真机抽测集中到最后一批：预算 pause、取消回执、重启恢复说明各一条。

## 9. 验收对照

| 文档条目 | 本片落点 |
|---|---|
| T-D1 只扩回执 | `receipts.outcome` + `doTransition` 映射 |
| T-D2 人优先槽 | `tasks.priority` + `selectWakeable` 排序 + 10 分钟防饿死 |
| T-D3 预算耗尽 | worker `paused` + `budget_exhausted` |
| T-D4 恢复说明 | `task.recovered` 事件 + 回执文案 |
| FR-T81/T82/T84 | 一个终态一条回执；outcome/seq；按 seq 交付 |
| T-A13 / T-A15 | 人任务优先；无事可做 → cancelled + dropped |

# Slice CD Spec — evidenceRefs（P1-3，2026-12-01）

> 目标：交付结论能指回证据；没有证据的结论被显式标记；发言与回执都留下可回放的证据引用。
> 不新增任务状态、不改验证/审批/合并/重试；证据只做“引用”，不做内容校验。

## 1. 证据引用形状

- `evidenceRefs: string[]`，最多 **5** 条，每条 1–200 字；空串丢弃，重复去重。
- 生成规则（⑤ 写回执时）：
  1. 执行器给出的 `evidenceLocator` 原样作为第一条；
  2. `task_assertions` 中 `status='pass'` 的行按证据生成 `file:<path>` / `http:<host>:<port>` /
     `unit:<unit>` / `assertion:<kind>`；
  3. 失败终态追加 `error:<reason 或 errorCode>`；取消终态追加 `reason:<reason 或 cancelled>`；
  4. 截断到 5 条。
- 发言侧 `evidenceRefs` 由模型在 `answer/ack/ask` 里可选给出（同上限），宿主只记录、不据此改文案。

## 2. 契约与落点

### 2.1 决策（`plugins/orchestrator`）

- `Decision` 的 `answer/ack/ask` 增加可选 `evidenceRefs?: string[]`。
- `parseDecision`：非数组 → 忽略；非字符串项丢弃；空串丢弃；超长/超量截断（不整轮失败）。
- `ForegroundOutcome` 的 `reply` 增加可选 `evidenceRefs`；模型 `answer/ack/ask` 透传；规则/快捷回答不带。
- `prompt.ts` 增加一行：引用任务/验证结果时附 `evidenceRefs`（最多 5 条短 locator）。

### 2.2 发言审计（`plugins/gateway` + `plugins/host`）

- 迁移 **010_route_evidence.sql**：`ALTER TABLE route_decisions ADD COLUMN evidence_refs TEXT;`
- `RouteDecision.evidenceRefs: string[]`；`appendRouteDecision` 接收并可空，JSON 落库。
- 宿主 `turn.action === 'reply'`：`evidenceRefs` 同时写入 `route_decisions` 与 `say` 出站 `payload.evidenceRefs`；
  没有 note 但有证据时，route reason 用 `decision:reply`。
- `/diag` 的 route_decisions 读取自动带出该列，无需改查询。

### 2.3 回执（`plugins/tasks` + `plugins/gateway`）

- 迁移 **019_receipt_evidence.sql**：`ALTER TABLE receipts ADD COLUMN evidence_refs TEXT;`
- `Receipt.evidenceRefs: string[]`；`writeReceipt({ evidenceRefs? })` 落 JSON；`toReceipt` 解析失败按空数组。
- `doTransition` 按 §1 生成 refs 并传给 `writeReceipt`；`tasks.evidenceLocator` 仍保留为单条兼容字段。
- `TaskReceipt.evidenceRefs?: string[]`；`task.receipt` payload 增 `evidenceRefs`；
  `receiptText` 优先渲染 `证据：a；b`；`ready` 且无证据时渲染 `证据：未提供（结论待复核）`。

## 3. 文件与改动清单

| 文件 | 改动 |
|---|---|
| `plugins/gateway/migrations/010_route_evidence.sql` | route_decisions 加 evidence_refs |
| `plugins/tasks/migrations/019_receipt_evidence.sql` | receipts 加 evidence_refs |
| `plugins/orchestrator/src/decision.ts` | 解析 evidenceRefs（上限/去重） |
| `plugins/orchestrator/src/foreground.ts` / `prompt.ts` | reply 透传与提示词 |
| `plugins/gateway/src/model.ts` / `store.ts` | RouteDecision.evidenceRefs、append/读取 |
| `plugins/host/src/host.ts` | reply 写 route_decisions + outbox payload |
| `plugins/tasks/src/model.ts` / `store.ts` | Receipt.evidenceRefs、writeReceipt、doTransition 生成 |
| `plugins/gateway/src/receipt-relay.ts` | TaskReceipt.evidenceRefs、payload、文案与缺证据标记 |
| 验证脚本 | `verify-orchestrator` / `verify-host` / `verify-tasks` / `verify-gateway` 新用例与迁移版本 |
| `docs/15` / `docs/23` / `docs/06` / `docs/16` / `spec.md` / `tasks.md` | 契约、进度、真机待验、发布记录 |

## 4. 测试

| 套件 | 用例 |
|---|---|
| `verify-orchestrator` | `evidenceRefs` 去重/截断/非法项丢弃；answer 决策透传到 reply；提示词含 evidenceRefs |
| `verify-host` | reply 的 `route_decisions.evidence_refs` 与 outbox `payload.evidenceRefs` |
| `verify-tasks` | 迁移 19；成功回执含断言 locator；失败回执含 `error:`；取消回执含 `reason:`；上限 5 |
| `verify-gateway` | 迁移 10；回执 payload `evidenceRefs`；文案 `证据：`；ready 无证据 → “结论待复核” |
| 全量 | `verify:all` / `check-style` / `verify-docs` |

## 5. 边界与回滚

- 证据只做引用（字符串），不读取/校验 locator 指向；不做可信度评分。
- 只加列，旧行空数组；回滚 = 切回上一 release，旧代码不读新列无影响。
- 真机抽测并入最后一批：一条带证据的 ready 回执、一条无证据 ready 回执。

# Slice CE Spec — Disposition 全覆盖（P2-1，2026-12-01）

> 目标：每条 Trigger 恰有一个去向，审计可按 trigger 回放；重复投递/重试不重复记账。

## 1. 契约

- `route_decisions.trigger_id` 逻辑唯一：`appendRouteDecision` 先查同 trigger 的既有行，存在即原样返回，
  不新增行；仍是只追加表。
- 宿主在每条入站消息的所有出口都写且只写一条 disposition：
  - duplicate → `ignore / ignored:duplicate`
  - task 补充 → `attach / attached:task`；未入队 → `ignore / ignored:task`
  - control → `stop / control:halt` 或 `accept / control:<command>`
  - approval → `accept / approval:settled|refused`
  - project/eval → `accept / <kind>:<command>`；ask → `ask / ask:ambiguous-project`
  - `/diag` → `accept / diag:<kind>`（该路径提前返回）
  - 模型/规则 turn → `TURN_ROUTE_ACTION[action]`，reason=`note` 或 `decision:<action>`；
    `none` → `ignore / ignored:<reason>`
- 证据（Slice CD）随 reply 一起写入，不另起一行。

## 2. 测试与验收

| 套件 | 用例 |
|---|---|
| `verify-gateway` | 同 trigger 二次 append 返回同一行且总数不变 |
| `verify-host` | `none` turn 仍记录一条 `ignore`；既有 control/approval/duplicate 用例不回归 |

验收：对任一 inbox.id，`route_decisions` 恰有一行；重复投递不产生第二行。

# Slice CF Spec — 工具注册三件套自检（P2-2，2026-12-01）

> 目标：schema（name/description/parameters）、风险基线、端口任一缺失即拒绝注册；风险/端口表与工具同包可审计。

## 1. 落点

六个注册工具的能力包：`gateway`、`tasks`、`mail`、`calendar`、`knowledge`、`svcops`。

- 每个 `registerXxxTools` 内部统一走本地 `register(tool)`：
  1. `name` 非空、`description` 非空、`parameters` 存在；
  2. `*_TOOL_RISK[tool.name]` 必须存在；
  3. `*_TOOL_PORT` 必须非空（单端口包）或 `*_TOOL_PORT[tool.name]` 存在（gateway）。
- 校验失败抛错，注册中止（启动自检第 4 步）。
- 风险/端口表继续与工具同文件导出，便于审计；`only` 过滤在校验之前，跳过未注册工具。

## 2. 测试与验收

| 套件 | 用例 |
|---|---|
| `verify-gateway` | 每个已注册工具都有 schema/risk/port |
| 既有六包套件 | 注册路径全部执行；缺表会直接抛错使套件失败 |

验收：临时删掉任一 risk 条目 → 对应套件在注册阶段失败，而不是静默少工具。
