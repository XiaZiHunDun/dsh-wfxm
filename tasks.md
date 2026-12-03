# Slice I Tasks — 统一能力管理 P0

> 依赖 [spec.md](spec.md)。每项独立可中止；没跑的测试不算绿。
> 环境：`unset LD_LIBRARY_PATH`；Node 24。
> 本片不提交、不推送、不改 lockfile、不跑 pnpm install、不重启生产。

## T1 数据层（模块 ⑥）

- [x] 新增 `plugins/knowledge/migrations/007_capabilities.sql`（两表 + 两索引，spec §3）。
- [x] `plugins/knowledge/src/capabilities.ts`：类型、校验、`discoverCapabilities`、`syncCapabilities`、`defaultCapabilityRoot`。
- [x] `plugins/knowledge/src/store.ts`：`MemoryStore` 增 6 个方法 + 行映射 + 预编译语句。
- [x] `plugins/knowledge/src/index.ts` 导出类型与函数。

验收：`node plugins/executor/node_modules/typescript/bin/tsc -p plugins/knowledge/tsconfig.json` 无错。

## T2 工具层

- [x] 新增 `plugins/knowledge/src/capability-tools.ts`：`CAPABILITY_TOOL_RISK`、`registerCapabilityTools`、两工具 schema/render/execute。
- [x] `plugins/knowledge/src/tools.ts` 的 `apply()`：启动同步（try/catch + logger）+ 调用 `registerCapabilityTools`。

验收：`scripts/tools.mjs` 出现 `capability_list` / `capability_inspect`，risk 均为 R0。

## T3 策略骨架

- [x] `plugins/governance/src/policy/config.ts`：`CapabilityPolicySchema` + `Policy.capabilities` + 导出类型。
- [x] `plugins/governance/src/index.ts`：启动日志打印 capabilities 摘要（parse-only）。
- [x] `config/policy.yaml`：增加 `capabilities:` 段（全默认值 + 注释）。
- [x] 新增 `config/capabilities-admin.patch.yml`（仅 `tool-plugin-manager.disabled: false`，注明不默认应用）。

## T4 验证

- [x] 新增 `plugins/knowledge/scripts/verify-capabilities.mjs`（spec §6 的 9 组、约 16 例）。
- [x] `plugins/knowledge/scripts/verify-knowledge.mjs`：版本断言 6 → 7（2 处）。
- [x] `plugins/knowledge/scripts/verify-projects-cli.mjs`：migration 断言 6 → 7。
- [x] `scripts/verify-all.mjs` 注册 `capabilities` 套件（放在 `knowledge-context` 之后）。

验收：`node plugins/knowledge/scripts/verify-capabilities.mjs` → 全 PASS；`verify-knowledge` 全 PASS。

## T5 文档

- [x] docs/15 模块 ⑥：两表 DDL 与唯一写者。
- [x] docs/25 §三 I：I-1～I-6；§四 P0 行；§八 变更记录；A-6 工具数 36 → 38。
- [x] docs/16 §12.166：同步行为、工具、策略、`DSH_WFXM_MCP_CONFIG`、admin patch。
- [x] docs/26 追加切片记录（套件 71）。
- [x] README / docs/00：70 → 71 套件。

## T6 门禁

- [x] `node scripts/build.mjs`（先产 lib，供 verify 导入）。
- [x] `node scripts/check-style.mjs` → style ok (285 files)
- [x] `node scripts/verify-docs.mjs` → docs ok (71 suites)
- [x] `node scripts/build.mjs --noEmit` → 全部包 typecheck ok
- [x] `node scripts/verify-migrations.mjs` → 11 passed
- [x] `node scripts/verify-tool-manifest.mjs` → 9 passed, 38 tools
- [x] `node plugins/governance/scripts/verify-policy.mjs` → 既有 `/tmp` EPERM 环境失败（非本片回归）
- [x] `node scripts/verify-all.mjs` → 65 passed · 5 failed（approvals / approval-bridge / audit / policy / backup，均为既有环境项）

## 未做（明确后置）

- 真实安装/卸载与四类 Adapter（I-5，P1）。
- 设置 UI 统一入口（I-6，P2）。
- worker / headless 的 `plugin_manager` / bash 安装权：本片不开放。
