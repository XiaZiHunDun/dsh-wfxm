# 36 — 长期记忆子系统与 MemoryService 方案（目标态）

> **状态**：目标态定稿 **v1.13（2026-12-29）**——规格冻结入口；**阶段 1 P0 三项已闭环**（§B.3），
> 实现按 §九 分阶段，阶段 2/3 未开工前以现行 [15 §十七](15-数据与契约.md) + [35](35-长期记忆分析优化与验证方案.md) M1～M5 为准；
> **阶段 2 经 owner 拍板（2026-12-28 复评）**：四项具体缺口已按需补齐（`/v1/assemble/butler`、TaskView 核对无缺口、
> 任务写 convention/decision、多 active 扩 MemoryService），**独立 MemoryService 进程 / 统一 MemoryClient 迁移暂不启动，维持观察**。
> **附录**：[附录 A](#附录-a-agent-rag--dsh-wfxm-字段与-kind-映射草案) 映射表；[附录 B](#附录-b-personal-agent-记忆职责全景与方案覆盖度) 职责全景（识别/写入/…/冲突）。
> **角色**：Personal Agent **多年持续使用**下的记忆架构 SSOT（与 [08](08-产品能力构想.md) F1–F6、
> [11](11-架构锚定.md) 单一写者、[23](23-分层需求与功能设计.md) L2/L3 边界对齐）。
> **不替代**：[13](13-核心能力方案.md) 机制细节、[35](35-长期记忆分析优化与验证方案.md) 评测与 M 分片验收。

---

## 一、北极星与已定产品约束

### 1.1 用户可感知目标

**同一个管家**，换渠道、换任务执行器、换模型，仍能：**记得住、找得到、改得动、忘得掉**；
在 A 项目里**不会出现** B 项目的项目事实（E6）。

### 1.2 继承的不变量（不再讨论）

| # | 约束 | 出处 |
|---|------|------|
| 1 | 一个部署 **一套可召回的长期知识正本**（MemoryService；不含 `project_knowledge`/会话索引，见 §3.4） | 25 §五、35 §五 |
| 2 | **项目事实隔离、偏好共享** | 08 E6、13 §2.2 |
| 3 | **纯推断不直写正本**；确认、探针或 35 规则档 **direct**（显式/高置信 preference 等）可直写 | 13 §2.3、§6 E2 |
| 4 | **管家只读 + S1 写**；任务带 goal 读、受控写 | 23 §3.5 |
| 5 | 记忆不可用 → **显式降级**，不假装记得 | AR13 |
| 6 | 模型 **不直接写正本**；⑥ **knowledge 模块**经 MemoryClient 调 MemoryService（AR23） | AR23 |
| 7 | **不引入第三套长期知识正本**（会话 log、向量库、agentmemory 均非正本） | 25 §五、本文 §3.4 |

### 1.3 与现行实现的关系

| 现行 | 目标态 |
|------|--------|
| `MemoryProvider`：`local` \| `agent-rag` 二选一 | **MemoryClient** → 统一 **MemoryService** |
| 偏好/agent-rag HTTP；**G5 提案**与暂存 **`environment`** 在 `ops.sqlite` | **memory_records** 单库正本；**提案 workflow 仍留在 ops**（§3.4） |
| 管家 `createProviderMemoryReadPort`；任务 `memoryProvider.context` | **ButlerView / TaskView** + **MemoryAssembler**（§1.4） |
| agent-rag 生产常 `--store json` | 生产正本 **SQLite WAL**（json 仅 export） |
| agentmemory **shadow** | **RetrievalBackend** 插件，永不持正本 |

过渡期允许双轨运行；阶段 1 完成后 **不得**再新增对「分裂正本」的依赖。

### 1.4 已落地（35 M1～M5）vs 仍待做

| 能力 | 现状（代码/真机） | 目标态仍缺 |
|------|------------------|------------|
| 管家读 agent-rag | `createProviderMemoryReadPort` 优先 `/v1/assemble/butler`（失败回退 `/v1/recall`），默认 **1500ms**，可选 `session_turns` 回退；账本去重 | 统一 **MemoryClient**（独立服务/嵌入式迁移继续观察） |
| 任务读记忆 | `assembleTaskMemoryView` + `finalizeTaskMemoryContext` + `memory_turn_ledger` + `/v1/context excludeRecordIds`（2026-12-28 核对无缺口） | 统一 **MemoryClient** |
| 显式记住 / S1 | `desk:memory-explicit-remember`、`mem_remember`、F23 dedup | 收敛到 MemoryClient；去掉分裂正本 |
| G5 提案 | `memory_proposals` + `mem_propose` / `mem_resolve` + 宿主 S1；agent-rag 模式 confirm 写 agent-rag，local 回退写 `memory_facts` | confirm 统一经 MemoryClient |
| **正本口径** | 阶段 1 P0 已关闭（preference/convention/environment confirm 在 agent-rag 模式同正本；`memory_facts` 仅 local 回退） | 统一 MemoryClient |
| 自动沉淀 | `captureMemoryFromTurn`（规则 + 可选 LLM） | 与 35 产品规则对齐登记在 §6 E2 |
| 任务结论 | `agent_rag_outbox` → **`POST /v1/tasks/report`**（无模型工具） | 正本 kind 统一 **`task_summary`**（agent-rag）；文档别名 `task_outcome` 不写入库 |
| 任务写工具面 | `mem_remember` / `mem_propose`：`kind=environment\|preference\|convention\|decision`（agent-rag 模式拒 preference；convention/decision 必须 `scope=project`+`projectId`，写 agent-rag 或 local `memory_facts` v11） | 策略引擎统一（§5.2） |
| 存储 | agent-rag **sqlite WAL** 正本 + `memory_facts` local 回退 | 独立 MemoryService 进程迁移（观察中） |

---

## 二、目标架构

### 2.1 逻辑视图

```mermaid
flowchart TB
  subgraph L2["L2 管家 orchestrator"]
    MVB["ButlerMemoryView"]
  end
  subgraph L3["L3 任务 Worker headless"]
    MVT["TaskMemoryView"]
  end
  subgraph L5["L5 MemoryService（知识正本）"]
    API["MemoryService API"]
    POL["策略引擎 scope/kind/source/retention"]
    IDX["索引 FTS + 可选向量"]
    STORE["正本 SQLite WAL"]
  end
  subgraph OPS["⑥ ops.sqlite（workflow）"]
    PROP["memory_proposals + 路由/任务"]
  end
  subgraph X["横切"]
    AUD["审计 / 治理 O2"]
    BAK["备份迁机 M2"]
  end
  MVB --> API
  MVT --> API
  API --> POL --> IDX --> STORE
  PROP -->|confirm 后 commit| API
  STORE --> BAK
  API --> AUD
```

### 2.2 进程与部署

| 形态 | 说明 |
|------|------|
| **推荐** | 独立进程 **MemoryService**（可由现有 agent-rag 仓库演进为同协议实现） |
| **降级** | 嵌入式 MemoryService（同机 SQLite，无 HTTP）——功能集完整，非「半套 memory_facts」 |
| **配置** | dsh-wfxm 仅持 Memory 服务 **endpoint 三件套**（base URL、Bearer token、ownerId；阶段 1 在 `serve.env` 落地，收敛现行 `DSH_WFXM_MEMORY_PROVIDER` 分支） |

**agent-rag 品牌**：对外仍可叫 agent-rag（MCP/HTTP）；对内契约名 **MemoryService v1**。

---

## 三、统一数据模型

### 3.1 `memory_records`（长期记忆正本）

| 字段组 | 字段 | 说明 |
|--------|------|------|
| 身份 | `id`, `owner_id`, `scope`, `project_id?` | `scope ∈ { user, project }` |
| 语义 | `kind`, `title`, `text`, `facts_json?` | `kind` 注册表见 §5.1 |
| 治理 | `source`, `confidence`, `sensitivity`, `tags[]` | `source` 与 dsh 工具对齐：`user-confirmed` / `observed` / `inferred` / `summary`（agent-rag 侧 `projected` 映射在迁移表维护） |
| 生命周期 | `status`, `valid_from`, `valid_until`, `superseded_by` | 状态机 §3.2；`active`↔`confirmed` 等见 §3.5 |
| 溯源 | `origin_channel`, `origin_message_id`, `origin_task_id`, `origin_session_id` | 审计与回放 |
| 时间 | `created_at`, `updated_at` | ISO8601 |
| 检索 | 内部 FTS / 可选 `embedding_id` | 不暴露给 L2 模型 |

**禁止**：在 `ops.sqlite.memory_facts` 与 MemoryService 各存一份 **preference**。

### 3.2 生命周期状态机

```text
candidate ──(owner confirm / auto rules)──► active   （agent-rag 落库名 confirmed，见 §3.5）
active ──(supersede)──► superseded
active ──(expire job)──► expired ──(archive)──► archived
candidate ──(reject)──► rejected
```

- **物理删除**：仅 owner 明确 GDPR/「彻底删除」或合规；默认 **supersede + archive**（13、08 F6）。
- **G5 提案**：`ops.sqlite.memory_proposals` 为 **workflow 正本**（见 §3.4）。**目标**：owner 确认后只经
  MemoryClient 写入 `memory_records`。**现行**：preference confirm → agent-rag；其余 confirm →
  `memory_facts`（§1.4 缺口）——阶段 1 须收敛。跨库无分布式事务，失败须 **对账重试**（proposal 已 confirmed 但未写入 MemoryService）。

### 3.3 与会话、任务轨迹的边界

| 数据 | 正本位置 | 用途 |
|------|----------|------|
| 长期记忆 | MemoryService | F3–F6 |
| 会话检索 | `session_turns`（⑥，长远可迁入 MemoryService 的 `session_index` 模块） | F1、管家短情景 |
| dsh session log | dsh 文件（jsonl.zstd） | 执行轨迹、压缩；**非**长期记忆 |
| 任务结论投影 | `memory_records`，**`kind=task_summary`** | 宿主 **`agent_rag_outbox` → `/v1/tasks/report`** |

### 3.4 与 [15 §十七](15-数据与契约.md) 正本边界（目标态）

「一套 MemoryService」指 **可召回、可版本化的长期知识记录**，不吞并下列 **独立正本**：

| 数据类别 | 目标态正本 | 与 MemoryService 关系 |
|----------|------------|------------------------|
| 身份 / 偏好 / 承诺 / 项目约定 / 决策 / 任务结论 | `memory_records`（MemoryService sqlite） | 唯一写入经 ⑥ MemoryClient；**含 G5 confirm 后的 convention**（修复只写 `memory_facts`） |
| **环境事实**（path、unit、端口 + probe） | 现行：`ops.sqlite.memory_facts`；**阶段 1 迁入** MemoryService，`kind=environment`（**已定：附录 A.4 方案甲**） | 探针仍在宿主；证据进 `facts[]`；**同步修订 15 §17.1/17.5** |
| **G5 提案 workflow** | `ops.sqlite.memory_proposals` | 确认后才 commit 到 MemoryService；HTTP `/v1/propose` **仅外部 MCP 助手**（§10.3） |
| **项目文档 / 快照 / ADR 原文** | `project_knowledge` + git | 不变；MemoryService 只存 **结论/引用**（tags 记路径），不存正文 |
| **durable_memories** | 废弃为偏好正本；保留为本地复核队列直至清空 | 不新增写入；agent-rag 优先注入现行逻辑保留至迁移完成 |
| 任务 / 回执 / 审计 | `ops.sqlite` 任务域 | 不进入长期记忆索引；报告摘要进 **`task_summary`** |

### 3.5 状态与 kind 命名映射

| 概念 | dsh `memory_facts` | agent-rag / MemoryService | 注入默认 |
|------|-------------------|---------------------------|----------|
| 待确认 | （提案在 `memory_proposals`） | `candidate` | 不参与注入 |
| 生效 | `active` | **`confirmed`** | 参与 |
| 退役 | `superseded` | `superseded` 或新版本链 | 不参与 |
| 任务结论 kind | （无统一字段） | **`task_summary`** | 参与 project 召回 |

迁移与 API：**对外以 agent-rag kind/status 为准**；dsh 工具层做适配，不再新增 `task_outcome` 列值。

**同槽写入（2026-12-28）**：dsh 经 agent-rag 写入（G5 confirm / `mem_remember` / 对账补写）时，先按
scope + kind + title 查同槽 active 记录：唯一命中走 `POST /v1/revise`（旧记录 `status=superseded`，
新记录带 `supersedes`/`prevId` 链），避免重复写入堆出同槽冲突；`PMEM` 真机夹具同槽同文复用、异文修订，
重跑不再新增 convention。见 [16 §12.318](16-部署与运行.md)。

**O2 体检槽键（2026-12-28）**：agent-rag `findActiveSlotConflicts` 对 `facts.subject` + `facts.predicate`
均为非空字符串的记录按 `scope + kind + subject + predicate` 分组，否则回退 `scope + kind + title`
（trim、忽略大小写）；只读审计，不写库、不选胜者。见 [15 §17.10](15-数据与契约.md)、
[16 §12.326](16-部署与运行.md)。

---

## 四、管家层 vs 任务层：双 View、单 Service

### 4.1 原则

- **分开的是策略（读什么、写多少、谁能写）**，不是两个库。
- **MemoryAssembler**：现行已提供嵌入式 `assembleButlerMemoryView` / `assembleTaskMemoryView` + `wrapMemoryReadPortWithLedger`（§1.4）；独立进程装配总线仍按观察口径推进。

### 4.2 装配矩阵（SSOT）

| 维度 | L2 ButlerMemoryView | L3 TaskMemoryView |
|------|---------------------|-------------------|
| **API** | `POST /v1/assemble/butler`（dsh `provider.assembleButler`，2026-12-28 已落地） | `assembleTaskMemoryView` → `POST /v1/context`（TaskView 包装已落地） |
| **触发** | 每轮 inbound（决策前） | 每次 task spawn；可选 steer 后再拉一次 |
| **查询** | 当前用户问句 + thread 情景 | **task.intent** 为主查询 |
| **goal** | 无 | 有（必须） |
| **scope 读** | user 偏好 + 当前 project convention | user + project，可含任务相关 decision/outcome |
| **session** | 可选 ≤2 条 `session_turns` 片段 | 默认不用聊天全文；可用⑤回执摘要 |
| **字数预算** | 500–800 字（可配置；现行 desk 条数上限见 `DESK_MEMORY_LIMIT`） | 2500 字（与模型窗联动） |
| **超时** | 与现行对齐起：**1500ms**（`createProviderMemoryReadPort`）；超时 → AR13 降级 | 3s（`/v1/context`）；失败 warn，任务继续 |
| **调用方式** | `createProviderMemoryReadPort` 优先 HTTP `/v1/assemble/butler`，旧版/失败回退 `/v1/recall`（本地 provider 走嵌入式）；session 片段由 dsh 本地补 | 现行 executor HTTP `/v1/context`，dsh `assembleTaskMemoryView` 包装 |
| **写** | **仅宿主**：S1 显式、`resolveProposal`、auto-capture（仅渠道入站） | **模型**：`mem_remember` / `mem_propose`（受 kind 白名单，§5.1）；**宿主确定性**：E4 outbox |
| **preference 写** | ✅ S1 / 确认提案 | **目标** ❌ 任务 `mem_remember` 写 preference（策略硬拒）；**现行（2026-12-28）** agent-rag 模式任务工具已拒写 preference（`tools.ts`），local 回退模式仍可写 |
| **kind 可读** | preference, convention, profile, decision（摘要）；**路径类问答**靠 convention 或迁入后的 environment 摘要（§3.4） | 全 project/user 允许 kinds（召回侧） |
| **kind 可写（目标）** | （不通过任务模型）仅 Ingress §6 | **现行（2026-12-28）** `environment` \| `preference`（agent-rag 模式 preference 拒写）\| `convention` \| `decision`（必须 project scope）；策略引擎统一仍属后续 |
| **headless 写偏好** | ❌ 禁止派任务「记住」 | ❌ |

\* `environment` 须经探针核验三态（13 §2.3）；agent-rag 模式下经 `gateFact` 后 `POST /v1/remember`（`kind=environment`），无 agent-rag 的部署仍落 `memory_facts`（§17.5/§17.6）。

### 4.3 去重规则（同 turn）

1. Butler 注入的 `record_id` 集合写入 **turn 账本**（**推荐**专用 `memory_turn_ledger`；若用 `route_decisions` 须限字段大小）。
2. Task spawn 时：`TaskView` 不得对账本内 id 再注入全文；允许「未注入过的」记录补全。
3. 子进程 `DSH_WFXM_MEMORY_INJECTED_IDS` 与账本对齐（延续现行 env 语义，单一真源在宿主）。
4. HTTP 透传：dsh `provider.context` 把账本 id 作为 `excludeRecordIds` 发 `/v1/context`，agent-rag HTTP handler
   必须透传给 `service.inject`（2026-12-28 `c588ff0f` 前被丢弃，导致同 turn 重复注入；观测见 [16 §12.322](16-部署与运行.md)）。

### 4.4 端口映射（23 对齐）

| 23 端口 | 目标实现 |
|---------|----------|
| `MemoryReadPort.search` | 过渡 = `createProviderMemoryReadPort`；目标 = `ButlerMemoryView`（async） |
| 无（管家不写 MemoryPort.write） | S1 / 提案确认 → MemoryClient `remember` |
| 任务工具 `mem_*` | `TaskMemoryView` + 策略引擎；**E4 不经 `mem_*`** |

### 4.5 AR23 说明

违反 AR23 的是 **模型或插件直写 SQL / 越权写表**。**MemoryService 独立进程**不改变归属：⑥ **knowledge**
插件仍是宿主侧**唯一写者门面**（MemoryClient + 现有 `mem_*` / 宿主 capture / outbox flusher）。

---

## 五、Kind 注册表与策略引擎

### 5.1 初始 `kind`（与 agent-rag 对齐并可扩展）

| kind | 典型 scope | Butler 读 | Task 读 | Task 写（目标） | 备注 |
|------|------------|-----------|---------|----------------|------|
| `preference` | user | ✅ | ✅ | ❌ | 全局偏好 |
| `profile` | user | ✅ | ✅ | ❌ | 画像 |
| `convention` | project | ✅ | ✅ | ✅（2026-12-28） | `mem_remember`/`mem_propose` + G5 confirm；必须 `scope=project`+`projectId` |
| `decision` | project | 摘要 | ✅ | ✅（2026-12-28） | 同上；架构/技术决策 |
| `task_summary` | project | ❌ | ✅ | E4 only | 幂等 `task_id`；不经 `mem_*` |
| `environment` | project | 摘要* | ✅ | ✅** | agent-rag 已扩展此 kind（**A.4 甲**）；local 回退仍落 `memory_facts` |
| `relationship` | user | ✅ | ✅ | ❌ | agent-rag `kind`；`profile.relationships[]` 为结构化字段 |
| `commitment` | user | ✅ | ✅ | ❌ | 已与 J11 联动（validTo + 到期提醒） |

新增 kind：**只扩注册表 + 策略行**，不新增存储介质。

**Task 写列**：convention/decision 自 2026-12-28 起经 `mem_remember` / `mem_propose`（`scope=project`+`projectId`；agent-rag 写同名 kind，local 写 `memory_facts` v11）；**`task_summary` 仅 E4**（outbox → `/v1/tasks/report`）。

\* Butler 读 environment：**仅短摘要**（如「路径已核实」），避免把探针细节当指令。

\*\* Task 写 environment：**现行**经 `mem_remember` + 探针；迁入 MemoryService 后仍经同一工具链。

### 5.2 策略引擎职责

- 写请求：校验 `source` / `confidence` / `scope+projectId` / `kind` 权限（Butler vs Task）。
- 读请求：强制 `projectId` 过滤（串台率 0%）。
- 晋升：`inferred` + 高置信 → 仅生成 `candidate`，不得直接 `active`（除 explicit S1）。

---

## 六、写入：四条 Ingress

```mermaid
flowchart LR
  I1[显式 S1 / 飞书记住] --> C[commit]
  I2[auto-capture 推断] --> P[propose]
  I3[探针 observed] --> V{核验}
  I4[任务投影 task_summary] --> C
  P -->|owner 确认| C
  V -->|吻合| C
  V -->|矛盾| R[reject + audit]
  C --> DB[(memory_records)]
```

| Ingress | 来源 | 目标 |
|---------|------|------|
| E1 显式 | 管家 S1、`desk:memory-explicit-remember` | `commit` → `user-confirmed` |
| E2 推断 | auto-capture（**仅** owner 渠道文本） | `propose` 或规则 direct（产品策略见 35） |
| E3 探针 | 任务侧 observed + path/unit/port 探针 | `verify` 三态后 `commit` |
| E4 投影 | 任务终态 + 回执（⑤ 同事务） | `agent_rag_outbox` → **`POST /v1/tasks/report`** → **`kind=task_summary`**；**幂等 `task_id`** |

**禁止第五路径（目标态）**：任务模型用 `mem_remember` 写 **user 偏好**；不得绕过管家 S1（**现行**工具未硬拒，见 §4.2）。

---

## 七、检索分层

| 层 | 机制 | 默认 |
|----|------|------|
| L0 | scope / project / kind / tag / 有效期 filter | 始终开 |
| L1 | FTS5 + 中文 n-gram + 标题加权 + salience | 始终开 |
| L2 | 语义召回 + 与 L1 融合（RRF 或 re-rank） | 部署可开；失败降级 L1 |

- **agentmemory**：仅作 L2 **RetrievalBackend** 候选；对比期走 shadow，**不返回远程结果为权威**。
- **发布**：新 `ranking_profile` 版本须 L1 黄金集 + shadow 双周无回退。

---

## 八、存储与运维

| 项 | 标准 |
|----|------|
| 正本引擎 | **SQLite WAL**，单文件 `memory.sqlite`（目录 `memory-data/`，备份与 `DSH_WFXM_AGENT_RAG_DATA_DIR` 语义合并） |
| 索引 | FTS5 必选；向量表可选 |
| JSON 文件 | **仅** export/import、人工归档；禁止生产正本 |
| `ops.sqlite` | 任务、审批、路由、**`memory_proposals`（G5 workflow 正本）**；阶段 1 后 **preference 不在 `memory_facts` 滞留**，environment 迁移完成前可短期并存 |
| 备份 M2 | `ops.sqlite` + `memory-data/` + manifest 版本；迁机一键 import |
| 并发 | `busy_timeout`；serve + CLI + 夜间 compact 共用 |
| 部署互斥 | 同一 `memory.sqlite` **仅一个写者进程**：独立 agent-rag **或** 嵌入式二选一，禁止双进程抢 WAL |

---

## 九、实施阶段（完整路线）

每阶段：**L1 评测不退化** + 可回滚 migration + 文档与契约同批更新。

| 阶段 | 名称 | 交付 | 工期（参考） |
|------|------|------|--------------|
| **0** | 规格冻结 | 本文 v1.4、附录 A/B（**A.4 甲已定**）、§十 API、B.3 P0 签收、owner 签 §4.2 | 交付物清单见下 |
| **1** | 正本合一 | MemoryService sqlite 默认；MemoryClient；迁移 json + environment；**同批改 15 §十七** | 8–12 周 |
| **2** | 装配总线 | MemoryAssembler；ButlerView/TaskView；扩展 `mem_*` kind 或写 API | 6–8 周 |
| **3** | 治理 F6 | O2 体检、compact 确认流、forget/archive API、飞书周报项 | 8–10 周 |
| **4** | 检索升级 | L2 融合；shadow 门禁；35 D4 进发布 | 持续 |
| **5** | 多助手迁机 | MCP 只读写分离；跨版本 import CI | 可选 |

**2026-12-28 owner 拍板（复评）**：阶段 2 四项具体缺口已按需补齐——`/v1/assemble/butler`
（agent-rag **`5ee2bfca`**）、TaskView 包装核对无缺口、任务写 convention/decision、多 active 扩
MemoryService；**独立 MemoryService 进程 / 统一 MemoryClient 迁移暂不启动，维持现行
ReadPort + executor context 观察**（[16 §12.327](16-部署与运行.md)）。

**阶段 0 完成判据**（无代码变更）：owner 确认 §4.2、§3.4、§10.3、§3.5、**附录 A.4 甲 + A.4.1 evidence 样例**；
agent-rag OpenAPI/字段映射表（含 `environment` 扩展项）；G5 confirm 对账设计；探针→`remember` 时序图；
迁移与回滚演练 **设计**（非生产执行）。**A.4 方案乙**不实施，仅作历史备选。

---

## 十、MemoryService API v1（契约草案）

与现行 agent-rag HTTP **兼容演进**；breaking 变更升 `apiVersion`。

### 10.1 认证

- `Authorization: Bearer <token>`
- `ownerId` 由部署绑定或 JWT；跨 owner **403**（现行行为保持）。

### 10.2 读

| 方法 | 路径 | 用途 | 主要调用方 |
|------|------|------|------------|
| POST | `/v1/context` | goal 召回 + 渲染块 + `recordIds` | TaskView（现行 executor） |
| POST | `/v1/recall` | 命中列表（无渲染） | Task 工具、调试 |
| POST | `/v1/assemble/butler` | **已实现（2026-12-28）**：短上下文切片 | 宿主管家（dsh `provider.assembleButler`） |
| GET | `/v1/records/:id` | 单条只读 | 治理 UI |

`/v1/assemble/butler` 请求体示例：

```json
{
  "ownerId": "owner",
  "projectId": "uuid-or-null",
  "threadId": "thread-uuid",
  "query": "用户本轮问句",
  "limits": { "maxChars": 800, "maxRecords": 5, "sessionSnippets": 2 }
}
```

响应：`{ slices: [{ recordId, kind, scope, title, text, source, updatedAt }], degraded: false, usedChars, truncated }`；
`sessionSnippets` 由宿主本地补（agent-rag 不持有 `session_turns`）。

### 10.3 写

| 方法 | 路径 | 用途 |
|------|------|------|
| POST | `/v1/remember` | commit（含 supersede） |
| POST | `/v1/propose` | **可选**：外部 MCP 助手提案；**dsh-wfxm G5 仍用 ops `memory_proposals`** |
| POST | `/v1/proposals/:id/resolve` | 仅配合上项；宿主飞书 S1 不依赖此路径 |
| POST | `/v1/feedback` | adopted / corrected / ignored |
| POST | `/v1/forget` | archive 或合规删除 |
| POST | `/v1/restore` | 从 archived 恢复 |
| POST | `/v1/compact` | 预览 / apply（治理） |

### 10.4 健康与治理

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/v1/health` | 可达 + 延迟 |
| GET | `/v1/stats` | 条数、scope、kind |
| POST | `/v1/audit/run` | O2 五类体检（**已实现 2026-12-29**，`30803041`；`mem_health.agentRagCorpus.audit` 已接入） |
| GET | `/v1/ranking-profile` | 反馈推导的只读排序画像（**已实现 2026-12-29**，agent-rag `79df11b1`；`rankBy: "feedback"` + inject 共用） |
| POST | `/v1/tasks/report` | **现行**任务结论；E4 宿主 outbox 投递 |

### 10.5 与现行 `/v1/*` 映射

| 现行 | v1 目标 |
|------|---------|
| `POST /v1/context` | 保留；TaskView 专用 |
| `POST /v1/recall` | 保留 |
| `POST /v1/remember` | 保留；扩展 `status` / `supersedes` |
| `POST /v1/feedback` | 保留 |
| `POST /v1/tasks/report` | 保留；E4 |
| — | `/v1/assemble/butler` **已实现（2026-12-28）**；`/v1/propose` 仅多助手场景 |

---

## 十一、迁移（现行 → 阶段 1）

| 源 | 动作 |
|----|------|
| `agent-rag-data/memory.json` | `migrate import` → sqlite；逐条 checksum |
| `ops.sqlite.memory_facts` | preference 不得在 facts 双写；environment **迁入** MemoryService 或 supersede 后只读归档 |
| `memory_proposals` | **保留 ops 正本**；确认/拒绝逻辑不变；confirm 单次调用 MemoryService `remember` |
| [15 §十七](15-数据与契约.md) | 阶段 1 **同批**更新矩阵（environment、提案、单库） |
| `DSH_WFXM_MEMORY_PROVIDER` | 收敛为 URL 配置；`local` = **嵌入式 MemoryService（能力 parity 清单** vs 今日 `memory_facts`**）** |
| 生产 `--store json` | 迁移后 **仅** sqlite；回滚保留 json 快照 |

工具要求：`memory migrate verify`、`memory export`、`memory import`（idempotent）。

---

## 十二、明确废弃（目标态生效后）

1. 生产 **json 正本**（2026-12-28 已迁 `memory.sqlite`，`memory.json` 仅作回滚保留）。
2. **preference 双写**（local facts + agent-rag）。
3. headless **任务「记住」用户偏好**（S1 仅管家）。
4. **第三正本**（agentmemory、向量库、session log 当知识库）。
5. 管家注册 **memory_write** 类工具（17 设计名保留在 L3，L2 永不注册）。

---

## 十三、成功判据（数年可用）

| 维度 | 指标 |
|------|------|
| 正确性 | 35 L1 六类场景全绿；跨项目串台 0 |
| 两层 | 同 turn 全文重复注入率 < 5%（record 级统计；已接 `usage-report` 观测：`task:memory` 日志 + `memory_turn_ledger`，见 [16 §12.322](16-部署与运行.md)） |
| 治理 | O2 月度跑通；库水位有趋势；F6 过期可见 |
| 运维 | 季度 backup restore；migration 可回滚 |
| 体验 | 显式记住 1s 内可 recall；提案 24h 内可决策 |
| 架构 | 23 装配矩阵与 `ButlerView`/`TaskView` 单测一一对应 |

---

## 十四、文档与实现索引

| 文档 | 关系 |
|------|------|
| [08](08-产品能力构想.md) F、G5、O2 | 产品需求来源 |
| [13](13-核心能力方案.md) §二 | 机制与事实卡纪律 |
| [15](15-数据与契约.md) §十七 | **现行**契约；§17.6 指向本文 |
| [23](23-分层需求与功能设计.md) §5.3 | L5 需求 + 装配矩阵摘要 |
| [35](35-长期记忆分析优化与验证方案.md) | 评测、M1～M5、真机 |
| agent-rag 仓库 | MemoryService 参考实现 |
| 本文附录 A / B | 字段映射；Personal Agent 记忆职责全覆盖审计 |

---

## 附录 A — agent-rag ↔ dsh-wfxm 字段与 kind 映射（草案）

> **用途**：阶段 0 交付物；阶段 1 迁移与 MemoryClient 实现的单一对照表。  
> **真源优先级**：agent-rag `MemoryRecord`（`schemaVersion=1`）> dsh `memory_facts` 行 > 提案 JSON。

### A.1 HTTP / 工具 / 宿主路径

| 能力 | agent-rag HTTP | dsh-wfxm 调用方 | 备注 |
|------|----------------|-----------------|------|
| 任务注入 | `POST /v1/context` | `executor` → `MemoryProvider.context` | `goal`、`maxChars`、返回 `recordIds` |
| 管家/任务召回 | `POST /v1/recall` | `mem_recall`、ReadPort | 过滤 `candidate` 默认不注入 |
| 提交写入 | `POST /v1/remember` | `mem_remember`（preference）、confirm 后 | `supersedes[]` 跨 scope 校验 |
| 任务报告 E4 | `POST /v1/tasks/report` | `agent_rag_outbox` flusher | items kind 子集见 A.3 |
| 会话画像 | `POST /v1/sessions/report`（MCP `memory_report_session`） | 多助手；宿主可选 | `profile` 合并回填 |
| 反馈 | `POST /v1/feedback` | `mem_feedback` | 不进召回索引 |
| 遗忘列表 | `GET /v1/forgotten` | `mem_forgotten` | |
| 过期归档 | `POST /v1/expire` | `mem_expire` | → forgotten，可 restore |
| 恢复 | `POST /v1/restore` | `mem_restore` | id 列表 |
| 作用域压缩 | `POST /v1/compact` | `mem_compact` | 默认 `apply=false` 预览 |
| 硬删/按源撤销 | `POST /v1/forget` | `mem_forget` | `id` 与 `source` 互斥；`id` 模式不传 ownerId |
| 健康 | `GET /v1/health` | doctor / 探活 | |
| 管家短装配（已实现） | `POST /v1/assemble/butler` | `provider.assembleButler` + 回退 recall | §10.2、[16 §12.327](16-部署与运行.md) |
| 环境探针写（已实现） | 同 `remember` 或扩展 | `mem_remember` + 宿主 `gateFact` | kind 见 A.4 |

### A.2 字段映射：`memory_facts` → `MemoryRecord`

| dsh `memory_facts` | agent-rag `MemoryRecord` | 规则 |
|--------------------|--------------------------|------|
| `scope=global` | `scope=user`，无 `projectId` | preference 正本 |
| `scope=project` | `scope=project` + `projectId` | |
| `subject` + `predicate` | `title` = `` `${subject}.${predicate}` `` 或规范标题 | 召回按 title 对齐 |
| `value` | `text` | 脱敏后写入 |
| `kind=preference` | `kind=preference` | |
| `kind=environment` | `kind=environment` + `facts[]`（A.4.1） | 阶段 1 起 agent-rag 扩展枚举 |
| `source` | `source.kind` + `source.ref` + `source.client` | `summary` → `source.kind=summary` |
| `confidence` | `confidence` | inferred 必填 |
| `evidence`（JSON） | `facts[]` 或 `tags` + `facts_json` | 阶段 0 定 schema |
| `valid_from` | `validFrom` | |
| `superseded_by` | `supersedes` / 修订链 | dsh 指针 → agent-rag 图链 |
| `active`（隐含） | `status=confirmed` | §3.5 |

### A.3 Kind 映射与写权限

| `MemoryKind`（agent-rag） | dsh 侧 | Butler 读 | 任务写 | Ingress |
|---------------------------|--------|-----------|--------|---------|
| `preference` | `memory_facts` / agent-rag | ✅ | **目标拒** | E1/E2/G5 |
| `profile` | report_session | ✅ | ❌ | 会话报告 |
| `relationship` | report_session.facts | ✅ | ❌ | 会话报告 |
| `commitment` | report_session / 显式 | ✅ | ❌ | E1；J11 已联动 |
| `convention` | 提案 / report items / `mem_*` | ✅ | ✅（2026-12-28） | G5 confirm、report、`mem_remember`/`mem_propose` |
| `decision` | report items / `mem_*` | 摘要 | ✅（2026-12-28） | report / `mem_remember`/`mem_propose` |
| `recipe` / `issue` / `note` | report items | 可选 | report | E4 items |
| `task_summary` | outbox only | ❌ | E4 only | E4 |
| `environment` | dsh today → **A.4 甲** | 摘要 | `mem_remember` | E3 |

`memory_report_task.items[].kind` **不接受** `preference` / `profile` / `environment`（防任务污染用户画像）。

### A.4 `environment` 迁入（**已定：方案甲**）

agent-rag **现行枚举无 `environment`**；目标态 **必须扩展** `MemoryKind`，与 dsh `memory_facts` 语义对齐。**方案乙**（塞进 `convention`+tag）**不采用**。

| 项 | 规格 |
|----|------|
| **kind** | `environment`（与 dsh `FactKind` 同名） |
| **scope** | `project`（须 `projectId`）；全局环境默认挂默认项目或 owner 级 policy（阶段 1 迁移脚本定） |
| **写入** | 仅 **E3**：宿主 `gateFact` 三态通过后 `MemoryClient.remember`；模型不直写 SQL |
| **探针** | **仅在 dsh-wfxm 执行**；MemoryService 存观测结果 |
| **实现顺序** | agent-rag 扩枚举 + schema → dsh 迁移 `memory_facts` → 关停 facts 双写 |

#### A.4.1 `facts[]` evidence 样例（与 13 §2.3 对齐）

写入 `POST /v1/remember` 时，`facts` 至少一条槽位（或等价 JSON 字段）：

```json
{
  "scope": "project",
  "projectId": "<uuid>",
  "kind": "environment",
  "title": "dsh-wfxm.package-manager",
  "text": "pnpm",
  "source": { "kind": "observed", "ref": "probe:package-manager", "client": "dsh-wfxm" },
  "confidence": 1,
  "facts": [
    {
      "subject": "dsh-wfxm",
      "predicate": "package-manager",
      "value": "pnpm",
      "probe": "package-manager",
      "observedAt": "2026-12-25T00:00:00.000Z",
      "fingerprint": "<sha256-prefix>",
      "verification": "match"
    }
  ]
}
```

`verification` ∈ `match` | `unverified`（**无 `reject` 行**：矛盾时不调用 remember，见 `gateFact`）。Butler 注入时 **不渲染** `facts` 全文，仅 `text` 或一句摘要（§5.1\*）。

### A.5 状态、source、脱敏

| 概念 | 取值 | 注入默认 |
|------|------|----------|
| 生效 | `confirmed`（agent-rag）/ `active`（dsh） | 参与 |
| 候选 | `candidate` | **不参与** recall/inject |
| 退役 | `superseded` + `validTo` / forgotten | 不参与 |
| `source`（dsh） | `user-confirmed` / `observed` / `inferred` / `summary` | 写入时必填逻辑见 13 |
| `sensitivity` | `normal` / `private` / `secret` | 默认过滤 secret |
| 脱敏 | `@dsh-wfxm/redact` on write | 与 H7 一致 |

### A.6 G5 提案 confirm 载荷（跨库）

| 步骤 | 系统 | 动作 |
|------|------|------|
| 1 | ops `memory_proposals` | `pending` → 校验门禁 |
| 2 | MemoryClient | `POST /v1/remember`（或 task report 形） |
| 3 | ops | `confirmed` + `fact_id`=远端 `recordId` |
| 失败 | 对账队列 | proposal=confirmed 但无 recordId → 告警 + 重试 |
| 漂移 | 对账队列 | proposal=confirmed 但 `fact_id` 在正本已无记录（遗忘/库重置）→ **标 `expired`，不重放**；记录探测三态、仅 `absent` 动手（[16 §12.317](16-部署与运行.md)、[15 §17.7](15-数据与契约.md)） |
| 同槽 | 确认 / 对账 | 同槽（scope+project+kind+subject+predicate）仅保留最新一条 `confirmed`，旧行标 `expired`；确认时即时退场、对账清理存量（[15 §17.9](15-数据与契约.md)、[16 §12.320](16-部署与运行.md)） |

---

## 附录 B — Personal Agent 记忆职责全景与方案覆盖度

> **读法**：Personal Agent 的记忆不是「向量库 + RAG」，而是 **识别 → 结构化写入 → 版本与冲突 → 召回注入 → 治理遗忘** 的闭环。
> 下列按**职责**列出 08/13 要求、现行落点、36 目标态与**仍须不计代价补齐**的缺口（优先级 **P0** 阻断数年体验，**P1** 质量上限，**P2** 增强）。

### B.1 职责矩阵

| # | 职责 | 产品锚点 | 机制要点 | 现行落点 | 36 / 阶段 | 缺口与优先级 |
|---|------|----------|----------|----------|-----------|--------------|
| 1 | **识别**（该不该记） | F4/F3、G5 | 显式规则 + 可选 LLM；噪音过滤 | `extractMemoryCandidate`、`captureMemoryFromTurn`、G5 提案 | E2；§6 | **P1** 陌生域/口语覆盖靠 L3 与 F29；临时指令误写率需持续压（35 D1） |
| 2 | **写入**（记到哪里） | F3/F4、S-W | 四 Ingress；AR23 门面 | S1、auto-capture、`mem_*`、outbox | §6、§3.4 | **P0 ✅ 已闭环（2026-12-28）**：agent-rag 模式下 preference/convention/environment 确认走 agent-rag 正本，任务禁写 preference；local 仅作无 agent-rag 部署回退（§17.6、§12.322） |
| 3 | **结构化** | 13 §2.3 | 事实卡 / title+text / profile 图 | dsh 三要素；agent-rag `facts[]`、`profile.relationships` | MemoryService 统一 | **P1 ✅ 已落地（2026-12-28）**：A.4.1 证据校验在 agent-rag（`environmentKindIssues`，§17.6） |
| 4 | **归并**（去重合并） | 35 F23、G5 | 同槽去重、提案去重、画像 merge | recall-first dedup、`mergeSessionProfile`（agent-rag） | MemoryAssembler 账本 | **P1 ✅ 已闭环（2026-12-28）**：同 turn 双注入由账本 + `omitRecordIds`/`excludeRecordIds`（`c588ff0f`）拦截，观测重复率 0.0%（§12.322）；**P2 ✅（2026-12-29）**：跨渠道重复 preference 按归一化值（空白/标点/大小写/“我习惯…”前缀）查 agent-rag 活跃 preference 与本地 live/pending，命中返回 duplicate/already-live；提案确认命中本地 live 同值事实时复用原记录不重复写 |
| 5 | **更新**（改旧值） | D3、13 | supersede 链，不静默覆盖 | `supersedes`、auto-capture 更新信号、`memory_revise`（agent-rag） | §3.2、§3.5 | **P0 ✅ 已闭环**：agent-rag 模式任务工具拒写 preference（`tools.ts`）；**P1 ✅ 已收口**：M4 salience 融合验收（总 Recall 100%，35 §8.5） |
| 6 | **版本管理** | 13、O2 | 只取代不删；历史可查 | `superseded_by`、`GET memory_history` / revise | §3.5 | **P1 ✅（2026-12-29）**：agent-rag 新增 HTTP `GET /v1/export` / `POST /v1/import`（与 CLI 共用 `importMemoryRecords`，幂等/冲突语义一致）；dsh 新增 `dsh-wfxm memory export|import|verify`，JSONL 原样保留 `supersedes` / `prevId` / `validTo` / `tags` / `facts` / `checksum` 链字段，导出校验 SHA-256 并以 0600 落盘 |
| 7 | **冲突消解** | 13 §2.3、D3 | 探针三态；多 active 告警 | `gateFact`、`checkFacts`（local）；agent-rag 写入校验 | 策略引擎 §5.2 | **P1 ✅ 已闭环（2026-12-28）**：O2「多 active」已覆盖 agent-rag 正本，槽键 `facts.subject+predicate` 优先、否则回退 `kind+title`（`428396f0`，§12.326）；`mem_propose` 在 agent-rag 模式按 kind+title 查同槽活跃记录（§12.327）；**P1 ✅（2026-12-29）**：多助手并发写——agent-rag `AgentRagService` 进程内写队列串行化全部 mutation，`remember` 同槽同内容复用 active 记录、同槽异内容留给 O2 审计告警（§12.347） |
| 8 | **压缩**（两类） | F2 vs F6/D4 | **勿混** | 见 B.2 | §7 + 阶段 3 | **P1 ✅（2026-12-29）**：记忆 `compact` → `mem_forgotten` → `restore` 链路已由 `compact-api` 覆盖；会话压缩不含事实仍属 dsh |
| 9 | **遗忘 / 过期** | F6、08 | TTL、archive、硬删例外 | `mem_expire`/`forget`/`restore`、F28 | 阶段 3 O2 | **P2 ✅（2026-12-29）** J11 承诺与 `commitment.validTo` 联动：显式「记住…前/截止…」写 agent-rag `kind=commitment` + `validTo`，同时建到期提醒（无钟点 validTo=当日 23:59、提醒 09:00）；重复同截止跳过、改期 supersede 旧记录（agent-rag-only，local 显式 skipped） |
| 10 | **检索 / 排序** | F5、D2/D4 | L0→L1→L2 | BM25/salience、shadow | §7、阶段 4 | **P1 ✅ 已达标**：同义改写 D 组 8.3%→100%（M4 查询扩展，`verify-memory-l1` 门禁）；完整 22 轮 L2 回放按需手跑、不作每发版硬门禁（35 §8.5） |
| 11 | **注入 / 装配** | F1/F2、13 §2.1 | 预算、来源标注、降级 | ReadPort、`/v1/assemble/butler`、`/v1/context`、插件 environment 行 | §4、阶段 2 Assembler | **P0 ✅ 已闭环（2026-12-28）**：Butler+Task 去重（MemoryAssembler + `memory_turn_ledger` + `DSH_WFXM_MEMORY_INJECTED_IDS`），观测重复率 0.0%（§12.322）；**P1 ✅（2026-12-28）**：`/v1/assemble/butler` 落地、TaskView 包装核对无缺口（§12.327）；**P1 ✅（2026-12-29）**：AR13 文案统一——管家 prompt / 任务记忆区 / 管家回执（召回、直写、承诺、提案确认）统一以「长期记忆服务当前不可用」开头，任务侧失败/降级显式渲染不可用行（§12.345） |
| 12 | **反馈闭环** | 35、agent-rag | adopted/corrected/ignored | `mem_feedback` | 保留 | **P2 已实现（2026-12-29）** 反馈驱动 `ranking_profile`：`buildRankingProfile` 只读投影（半衰期 90 天、权重 0.5–1.5），`/v1/recall` `rankBy: "feedback"` 与 inject 共用 |
| 13 | **治理体检** | O2、G5 | 五类检查 + 提案 | `checkFacts`（local）、巡检 compact 预览 | 阶段 3 | **P1 ✅（2026-12-29）**：O2 覆盖 agent-rag 正本（`/v1/audit/conflicts` + `/v1/audit/run` 五类 + `mem_health.agentRagCorpus.audit` + G5 对账，§12.314/§12.317/§12.320/§12.329），槽键已扩 `facts.subject+predicate`（§12.326） |
| 14 | **隔离** | E6、D2 | project 过滤 | `liveFacts`、`prepareFact`、recall scope | §5.2 | 已达标（0 串台）；须回归门禁 |
| 15 | **脱敏 / 敏感级** | H7 | 写入脱敏、secret 过滤 | `redact`、`includeSensitive` | A.5 | 持续：日志/回执/记忆同标准 |
| 16 | **备份 / 迁机** | M2 | export/import checksum | agent-rag CLI、35 M2 | §8 | **P1 ✅ 已落地（2026-12-28）**：备份含 `agent-rag-data/`（`memory.sqlite` 走 `VACUUM INTO` 快照、不拷 `-wal`/`-shm`），提案表在 `ops.sqlite` 同归档（§七、§12.324） |
| 17 | **不可用降级** | AR13 | 明示无记忆 | ReadPort 超时、空 context | §4.2 | **P1 ✅（2026-12-29）**：管家/任务/工具面统一显式「长期记忆服务当前不可用」文案；真机停 agent-rag 复测召回与直写均显式不可用，恢复后正常召回（§12.345） |
| 18 | **会话内记忆** | F1 | 近轮窗口 + 索引 | `session_turns`、`SESSION_INDEX`、dsh log | §3.3；非 MemoryService 正本 | **P1 ✅（2026-12-29）**：任务记忆改由子进程 `systemPrompt.context`（env `DSH_WFXM_TASK_MEMORY_CONTEXT`）注入，不进入 user prompt / 消息历史，dsh `compaction-basic` 摘要不含事实卡；`session_turns` 仍只存会话轮次，与长期记忆边界见 B.2（§12.346） |
| 19 | **长任务上下文** | F2 | compaction-basic | dsh 插件 | **不在 36 替换** | 36 须**显式非目标**：不换 dsh 压缩器 |
| 20 | **项目文档知识** | F3 延伸 | 正文在 git | `project_knowledge` | §3.4 不吞并 | **P2 ✅（2026-12-29）**：`mem_doc_propose` 确定性抽取文档结论（结论/决策/约定段与显式标记，跳过代码块与疑似密钥）→ G5 提案（project scope `kind=decision\|convention`，tags 记 `doc:<path>#L<line>`），owner 确认后入 MemoryService；正文不入库 |

### B.2 两种「压缩」边界（易混，必须分责）

| 类型 | 对象 | 负责模块 | 机制 | 36 关系 |
|------|------|----------|------|---------|
| **会话压缩** | dsh 对话 token | dsh `compaction-basic` | 阈值/retain/工具对配对；摘要**不含事实卡**（任务记忆经 `systemPrompt.context`，不进消息历史；2026-12-29 起与 executor 一致） | F2；13 §2.1；**MemoryService 不替代** |
| **记忆压缩** | 长期库存量 | agent-rag `compact` | 作用域摘要 + `apply` 标 superseded；**可 restore** | F6/D4；M5 已接入预览；阶段 3 治理 |

### B.3 闭环是否「全考虑到了」——结论

| 结论 | 说明 |
|----------|------|
| **机制面** | 识别→写→结构→版本→冲突→召回→注入→遗忘→治理 **在 08/13/35/agent-rag 均有对应件**；36 把它们收到 MemoryService + 双 View 下，**没有缺一整类职责**。 |
| **Personal Agent 体验面** | **P0 三项已于 2026-12-28 全部闭环**：**① confirm 与召回同正本**（§17.6）；**② Butler/Task 注入去重**（观测 0.0%，§12.322）；**③ environment 按 A.4 甲实现并迁完**（`memory_facts` 0 条，`memory.sqlite` 正本，§12.322）。 |
| **不计代价的质量顶** | **P1 队列**：相关性×显著度融合（M4）已达标；O2 全正本、Assembler（`/v1/assemble/butler` + TaskView）、任务写 convention/decision、对账与映射表已落地（§12.327）；**P2**：反馈调权、J11、文档结论抽取均已落地（2026-12-29）。 |
| **36 自身待补** | 附录 A 已草案化（含 A.4.1 evidence 样例）；**对账 job 规格** 已写入 [16 §12.313](16-部署与运行.md)。 |

### B.4 与主文阶段映射

| 阶段 | 职责侧重 |
|------|----------|
| 0 | 附录 A 定稿（**A.4 甲已写入**）、B.3 P0 清单 owner 签 |
| 1 | 写入/结构/版本/冲突·正本合一（#2 #3 #6 #7） |
| 2 | 注入/归并（#4 #11） |
| 3 | 遗忘/压缩/治理（#8 #9 #13） |
| 4 | 检索顶（#10 #12） |
| 5 | 迁机/多助手（#16） |

---

## 十五、变更记录

| 日期 | 变更 |
|------|------|
| 2026-12-25 | v1 初稿：目标架构、双 View、API 草案、阶段 0–5、迁移与废弃清单 |
| 2026-12-25 | v1.1：自审修订 — `mem_*`/E4 outbox、G5 提案单正本（ops）、§3.4 与 15 边界、§1.4 已落地对照、AR23、Butler 1500ms |
| 2026-12-25 | v1.2：preference 目标/现行分层、convention 分裂缺口、`task_summary` canonical、§3.5 状态映射、WAL 互斥、阶段 0 对账 |
| 2026-12-25 | v1.2 补：agent-rag 尚无 `environment` kind，迁入须在阶段 0 映射表拍板 |
| 2026-12-25 | v1.3：附录 A 字段/kind 映射草案；附录 B 记忆职责全景与 P0–P2 缺口 |
| 2026-12-25 | v1.4：**A.4 方案甲定为默认**（扩展 `environment` kind + A.4.1 evidence 样例）；弃用方案乙 |
| 2026-12-28 | v1.5：A.6 补「漂移」行——confirmed 但正本记录已不存在时标 `expired`（尊重遗忘），探测改三态，见 [16 §12.317](16-部署与运行.md) |
| 2026-12-28 | v1.6：§3.5 补同槽写入——dsh 写 agent-rag 前查槽，唯一命中走 `revise`（旧记录 `superseded`），PMEM 夹具同槽复用，见 [16 §12.318](16-部署与运行.md) |
| 2026-12-28 | v1.7：A.6 补同槽行——提案确认/对账每槽保留最新 `confirmed`；agent-rag audit 忽略 `validTo` 过期记录 |
| 2026-12-28 | v1.8：§十三 重复注入指标接入观测（`task:memory` + `usage-report`）；§十二 #1 json 正本已迁 sqlite |
| 2026-12-28 | v1.9：§4.3 补 HTTP 透传——`/v1/context` 必须转发 `excludeRecordIds`（`c588ff0f` 修复）；观测首次验收重复率 0.0% |
| 2026-12-28 | v1.10：B.1/B.3 状态刷新——阶段 1 P0 三项及 #2/#3/#4/#5/#10/#11/#13/#16 已闭环/达标，剩余项标注为阶段 2/3 或未做 |
| 2026-12-28 | v1.11：O2 槽键扩 `facts.subject+predicate`（缺字段回退 `kind+title`），B.1 #7/#13 标已闭环；owner 拍板阶段 2 暂不启动、维持观察 |
| 2026-12-28 | v1.12：阶段 2 四项缺口按需补齐——`/v1/assemble/butler`（`5ee2bfca`）、TaskView 核对、任务写 convention/decision（migration v11）、`mem_propose` 扩 agent-rag 同槽检查；独立进程/MemoryClient 迁移仍观察 |
| 2026-12-29 | v1.13：阶段 3 `/v1/audit/run` 五类体检落地（agent-rag `30803041`，dsh `mem_health.agentRagCorpus.audit` 接入）；compact → forgotten → restore 链路核对已覆盖；发布 `2026.12.29-1` |