# Slice I Spec — 统一能力管理 P0（tool / skill / MCP / 插件）

> 状态：**待批准**（2026-12-02）。上游方案：docs/25 §九 之前的口头方案（本轮沉淀为 docs/25 §三 I）。
> 历史切片见 [docs/26](docs/26-现状与切片变更记录.md)；本文只描述本次 P0。
> 约束：不改 `pnpm-lock.yaml`、不跑 `pnpm install`、不新增 npm 依赖、不重启生产、不提交不推送。

## 1. 问题与目标

用户希望「通过对话让项目安装 tool / skill / MCP / 插件」，并统一管理策略与权限。
当前四类能力分散在 dsh 服务、`.agents/skills`、`plugins/` 与 profile 配置里，模型没有
一个可查询的统一视图，宿主也没有能力清单与审计。

**P0 只做「看得见、查得到、有策略骨架」**：

| 目标 | 验收 |
|---|---|
| 统一能力清单（类型、来源、版本、状态、权限、健康） | `capability_list` / `capability_inspect` 可查，SQLite 有行 |
| 清单可重建、可审计 | 启动 best-effort 同步，写 `capability_audit` |
| 策略骨架先落地，不执行安装 | `policy.capabilities` 可解析、启动日志可见；默认 `install: deny` |
| 控制面入口有示例、worker 无安装权 | `config/capabilities-admin.patch.yml` 只给 admin profile；headless 不启用 |

**明确不做（P1+）**：真实安装/卸载、下载与校验、依赖求解、四类 Adapter 执行、
设置 UI 统一入口、`plugin_manager` 工具暴露给 worker。

## 2. 关键决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | 不新增 `plugins/capabilities` 包，代码落 `plugins/knowledge`（模块 ⑥） | 新 workspace 包会要求 lockfile/importer 变更并缺 `node_modules`，违反本片约束；⑥ 已有 sqlite + migrations + tools |
| D2 | 表归模块 ⑥（`memory` 迁移模块），迁移号 `007` | 与现有单库单模块迁移机制一致；不引入第二写者 |
| D3 | 策略 schema 归 `plugins/governance`（模块 ②） | ② 拥有 `policy.yaml` 解析；P0 只解析并打印，不改变门禁行为 |
| D4 | 能力 id = `${type}:${name}` | 稳定、可读、天然去重；四类共用一张表 |
| D5 | 同步源：`.agents/skills/*/SKILL.md`、`plugins/*`（仅 dsh bundle）、可选 MCP 配置；tool 行走显式 `tools` 入参 | 不复制 A-3 的源码扫描（`scripts/tools.mjs` 是工具面唯一真源） |
| D6 | 同步只 upsert + 把消失的 filesystem 行标 `unavailable`，不物理删除 | 保留审计痕迹；清单可重建 |
| D7 | `capability_*` 两工具 R0、只读，注册在 knowledge bundle | 与既有 `session_search` / `file_ref` 同级；worker 可查但不获得安装权 |
| D8 | MCP 发现只读 `DSH_WFXM_MCP_CONFIG` 或 `config/mcp.json`；无文件 = 0 行 | 不猜 dsh profile 结构；给未来 adapter 留稳定入口 |

## 3. 数据契约（docs/15 模块 ⑥ 追加）

新迁移 `plugins/knowledge/migrations/007_capabilities.sql`：

```sql
CREATE TABLE IF NOT EXISTS capabilities (
  id               TEXT PRIMARY KEY,              -- 'tool:name' / 'skill:name' / ...
  type             TEXT NOT NULL CHECK (type IN ('tool','skill','mcp','plugin')),
  name             TEXT NOT NULL,
  version          TEXT,
  scope            TEXT NOT NULL CHECK (scope IN ('builtin','user','project','workspace')),
  source_kind      TEXT NOT NULL CHECK (source_kind IN
                     ('builtin','workspace','filesystem','npm','git','http','market')),
  source_ref       TEXT NOT NULL,
  checksum         TEXT,
  status           TEXT NOT NULL CHECK (status IN
                     ('enabled','disabled','unavailable','pending','error')),
  permissions_json TEXT NOT NULL DEFAULT '{}',
  health_json      TEXT NOT NULL DEFAULT '{}',
  detail_json      TEXT NOT NULL DEFAULT '{}',
  installed_at     TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_capabilities_type ON capabilities(type, name);

CREATE TABLE IF NOT EXISTS capability_audit (
  id            TEXT PRIMARY KEY,
  capability_id TEXT,
  action        TEXT NOT NULL CHECK (action IN
                  ('discover','enable','disable','install','remove','inspect','sync')),
  actor         TEXT NOT NULL,
  detail_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_capability_audit_cap
  ON capability_audit(capability_id, created_at);
```

类型（`src/capabilities.ts`，手写校验，不引 zod）：

```ts
type CapabilityType = 'tool' | 'skill' | 'mcp' | 'plugin'
type CapabilityScope = 'builtin' | 'user' | 'project' | 'workspace'
type CapabilityStatus = 'enabled' | 'disabled' | 'unavailable' | 'pending' | 'error'
type CapabilitySourceKind = 'builtin' | 'workspace' | 'filesystem' | 'npm' | 'git' | 'http' | 'market'
type CapabilityFsAccess = 'none' | 'read' | 'write'

interface CapabilityPermissions { runsCode: boolean; network: boolean; fs: CapabilityFsAccess }
interface CapabilityHealth { ok: boolean; detail: string | null }
interface CapabilityInput {
  type; name; version?: string | null; scope?: CapabilityScope
  source: { kind: CapabilitySourceKind; ref: string; checksum?: string | null }
  status?: CapabilityStatus
  permissions?: CapabilityPermissions
  health?: CapabilityHealth
  detail?: Record<string, unknown>
}
interface CapabilityRecord extends Required<...> { id, installedAt, updatedAt }
```

`MemoryStore` 追加：

```ts
upsertCapability(input: CapabilityInput): { record: CapabilityRecord; created: boolean }
getCapability(id: string): CapabilityRecord | null
listCapabilities(filter?: { type?; status?; query?; limit? }): CapabilityRecord[]
setCapabilityStatus(id: string, status: CapabilityStatus): CapabilityRecord | null
appendCapabilityAudit(input: { capabilityId?: string | null; action; actor; detail? }): CapabilityAuditRecord
listCapabilityAudit(capabilityId: string | null, limit?: number): CapabilityAuditRecord[]
```

## 4. 同步与工具

`plugins/knowledge/src/capabilities.ts`：

```ts
discoverCapabilities(options: {
  root: string
  tools?: Array<{ name: string; plugin: string; risk?: string | null }>
  mcpConfig?: string | null
}): CapabilityInput[]

syncCapabilities(store: MemoryStore, options: SyncOptions): {
  discovered: number; added: number; updated: number; unchanged: number; stale: string[]
}
```

发现规则：

| 类型 | 来源 | 状态 | 权限（保守推断） |
|---|---|---|---|
| skill | `.agents/skills/*/SKILL.md`，frontmatter `name`/`version`/`description` | enabled | runsCode=false, network=false, fs=none |
| plugin | `plugins/*/package.json` 且存在 `cordis.patch.yml` 或 `dsh.bundle` | `lib/index.js` 存在→enabled，否则 pending | runsCode=true, network=true, fs=write |
| mcp | `DSH_WFXM_MCP_CONFIG` / `config/mcp.json` 的 `mcpServers` | enabled | runsCode=true, network=true, fs=write |
| tool | 调用方显式传入 | enabled | runsCode=true, network=false, fs=none |

- checksum：被读取文件/`package.json` 的 sha256（skill、plugin、mcp 配置）。
- detail：skill/plugin 的 `description`；tool 的 `risk` + `plugin`；mcp 的 `command`/`url`（不含 args 中的密钥，args 原样保留风险由后续 adapter 处理——P0 只存 `command`/`url`）。
- 同步结束追加一条 `capability_audit(action='sync', actor='host')`，detail 带计数与 root；
  不在本次发现集合中的 `source_kind in ('filesystem','workspace')` 行标 `unavailable` 并计入 `stale`。

`plugins/knowledge/src/capability-tools.ts`：

| 工具 | 参数 | 输出 | 风险 |
|---|---|---|---|
| `capability_list` | `type?`、`status?`、`query?`、`limit?`(1..200, 默认 50) | `{ counts:{tool,skill,mcp,plugin}, total, capabilities:[{id,type,name,version,scope,status,sourceKind,sourceRef,updatedAt}] }` | R0 |
| `capability_inspect` | `id`（必填） | `{ found, capability?, audit:[{action,actor,createdAt,detail}] }` | R0 |

- 不存在的 id 返回 `{found:false}`，不抛错。
- `capability_list` 的 render 输出按类型汇总 + 每行 `type name@version [status] (scope)`；
  空清单提示 `no capabilities registered`。

`apply()`（`plugins/knowledge/src/tools.ts`）在 `createMemoryStore` 后：

```ts
try {
  const result = syncCapabilities(store, { root: defaultCapabilityRoot() })
  ctx.logger?.info?.(`[knowledge] capabilities: ${result.added} added, ...`)
} catch (error) {
  ctx.logger?.warn?.(`[knowledge] capability sync skipped: ${...}`)
}
registerCapabilityTools(ctx, { store })
```

`defaultCapabilityRoot()` = `resolve(dirname(fileURLToPath(import.meta.url)), '../../..')`（lib → knowledge → plugins → repo）。

## 5. 策略骨架（governance）

`plugins/governance/src/policy/config.ts` 的 `PolicySchema` 增加：

```ts
capabilities: {
  install: 'deny' | 'ask' | 'allow'          // 默认 deny
  sources: ['builtin','workspace','filesystem']  // 允许的 source kind
  network: 'off' | 'allowlist' | 'ask'       // 安装期网络档位，默认 off
  allow: string[]                            // 名称/前缀白名单
  deny: string[]                             // 名称/前缀黑名单
  skillTrust: 'owner' | 'signed' | 'any'     // 默认 owner
  autoEnable: boolean                        // 默认 false
}
```

- 默认值写全（不依赖 zod 嵌套 default 的展开）。
- `loadPolicy()` 结果带 `capabilities`，供后续安装管线使用；P0 不改变任何工具门禁。
- `plugins/governance/src/index.ts` 在 `policy vN active` 日志后追加：
  `[governance] capabilities: install=deny sources=... autoEnable=false (parse-only)`。
- `config/policy.yaml` 增加同名字段与注释；`config/capabilities-admin.patch.yml`：

```yaml
# 仅控制面 profile 使用；headless worker 保持 tool-plugin-manager 禁用。
- id: tool-plugin-manager
  disabled: false
```

## 6. 验证

新增 `plugins/knowledge/scripts/verify-capabilities.mjs`（约 16 例）：

1. 迁移建 `capabilities` / `capability_audit`，`memory` 版本 = 7。
2. 四类 upsert / get / list；同 id 更新不重复（created=false）。
3. 非法 type / status / source kind / 空 name / 空 ref 抛错。
4. `listCapabilities` 的 type/status/query/limit 过滤。
5. audit append + 按 capability 过滤 + 顺序。
6. `discoverCapabilities` 从临时 root 发现 skill / plugin / mcp，权限与 checksum 正确。
7. `syncCapabilities` 幂等（第二次 added=0），消失的 skill 标 `unavailable`。
8. policy：缺省值、覆盖值、非法枚举报错、`config/policy.yaml` 含 `capabilities:`。
9. `registerCapabilityTools` 注册两工具；`capability_list` counts/render；`capability_inspect`
   命中与 `{found:false}`；`CAPABILITY_TOOL_RISK` 两值均为 R0。

同时改 `plugins/knowledge/scripts/verify-knowledge.mjs`：`MAX(version) === 6` → `7`（2 处）。

门禁：`check-style`、`verify-docs`、`build --noEmit`、`verify-capabilities`、`verify-knowledge`、
`verify-migrations`、`verify-tool-manifest`、`verify-policy`、全量 `verify-all`。
套件 70 → 71，同步 README / docs/00。

## 7. 文档

- docs/15：模块 ⑥ 追加 `capabilities` / `capability_audit` 与唯一写者。
- docs/25：§三 增加 `I. 统一能力管理`（I-1～I-6 状态），§四 增加 P0 行，§八 变更记录。
- docs/16：新增 `§12.166 能力清单（I-1～I-4，2026-12-02）`，含 `DSH_WFXM_MCP_CONFIG`。
- docs/26：追加一条切片记录（套件 71）。
- README / docs/00：套件数 70 → 71。

## 8. 风险与边界

- 同步在插件挂载时运行；失败只 warn，不影响任务。
- 清单是「元数据 + 审计」，实时状态仍以 dsh 服务为准，不据此做安装决策。
- `tool-plugin-manager` 只出现在未应用的 admin patch；P0 不调用它。
- 不在本片引入新 npm 依赖或改 lockfile。
