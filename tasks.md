# Slice K/J Tasks — 无 root 部署 + 飞书卡片审批闭环

> 依赖 [spec.md](spec.md)。每项独立可中止；没跑的测试不算绿。
> 环境：`export PATH=/usr/local/lib/nodejs/v24.11.0/bin:$PATH`，`unset LD_LIBRARY_PATH`，Node 24。
> 本片不提交、不推送、不改 lockfile、不跑 pnpm install、不重启生产。

## K0 基线

- [x] 记录 `git status --porcelain` 为空；记录当前 `verify-all` 基线数字。
- [x] `scripts/service.mjs` 的现有行为读一遍（start/stop/status/logs/run 的锁与 readiness 语义）。

## K1 supervisor（`scripts/service.mjs`）

- [x] `supervisorPath` / `serveEntry` 解析（`DSH_WFXM_SERVE_ENTRY` 仅测试注入）。
- [x] `supervise` 子命令：状态文件原子写、spawn serve、退避重启、退出码 3 停止、SIGTERM 优雅停机。
- [x] `start --supervise`：已有 supervisor 幂等、清理 readiness、等待 supervisor + readiness。
- [x] `stop`：优先停 supervisor，超时 SIGKILL；无 supervisor 回退 lock。
- [x] `status`：显示 supervisor/child/restarts；无 supervisor 标 `(direct)`。
- [x] `restart` 保持 supervise 模式；`--help` 增加说明。

验收：`node scripts/service.mjs --help` 正常；手工（临时目录）`start --supervise` → `status` → `stop` 通过。

## K2 用户级初始化（`scripts/deploy-user.mjs`）

- [x] `--home/--data/--config/--dry-run` 解析。
- [x] 创建 `config/credentials`、`data/releases`、`data/data`，权限 0700。
- [x] `serve.env` 模板 0600，仅缺失时写；打印 release/start/crontab 建议命令。
- [x] root 执行时提示但不阻止。

验收：临时 HOME 下两次执行幂等，用户改过的 `serve.env` 不被覆盖。

## K3 验证套件（K）

- [x] 新增 `scripts/lib/serve-stub.mjs`（锁/readiness/退出序列/SIGTERM）。
- [x] 新增 `scripts/verify-service.mjs`：direct 生命周期、supervisor 重启计数、退出码 3、env 优先级、deploy-user 权限与幂等。
- [x] `scripts/verify-all.mjs` 注册 `service`；README/docs/00 套件数 74 → 75。

验收：`node scripts/verify-service.mjs` 全 PASS；`node scripts/verify-all.mjs --only=service` PASS。

## K4 文档（K）

- [x] docs/16 §1.1 改写为「无 root 部署（推荐）」；systemd 标为可选加固。
- [x] docs/16 开头原则行从「单机、systemd」改为「单机；systemd 可选」。
- [x] docs/25 增加 I-7；docs/26 追加切片 K 记录。
- [x] `node scripts/verify-docs.mjs` 通过。

---

## J1 迁移与契约

- [x] 新增 `plugins/knowledge/migrations/009_capability_approval.sql`（两列 + 索引）。
- [x] 模块 ⑥ schema 8 → 9；更新 5 处 verify 断言。
- [x] `capabilities.ts`：`CapabilityProposalInput` / `CapabilityProposal` 加 `taskId` / `approvalId`。
- [x] `store.ts`：行类型、insert 列、行映射、`setCapabilityProposalApproval` + 预编译语句。

验收：`node plugins/executor/node_modules/typescript/bin/tsc -p plugins/knowledge/tsconfig.json` 无错；
`node scripts/verify-migrations.mjs` PASS；`verify-capabilities` / `verify-knowledge` PASS。

## J2 安装决策函数

- [x] `capability-install.ts`：propose 输入透传 `taskId`；新增 `applyCapabilityApprovalDecision`。
- [x] `capability-tools.ts`：`capability_propose_install` 读 `DSH_WFXM_TASK_ID`。
- [x] `index.ts` 导出新类型/函数（若未 `export *`）。

验收：临时 skill 目录 approve → 安装；reject → 不落盘；重复 → `not-pending`。

## J3 宿主 effect

- [x] `ports.ts`：`HostPortDeps.approvalEffect`，`approvalAnswer` 成功后 `await` 调用，异常吞掉。
- [x] `host.ts`：`WfxmHostOptions.approvalEffect` 透传。
- [x] `index.ts` 导出类型保持可用。

验收：端口单测（J4 套件）effect 收到 `record/decision/actorId`；effect 抛错不影响 `ok:true`。

## J4 serve 扫描与回执

- [x] `serve.mjs`：`capabilityApprovalEffect` + `formatCapabilityDecision` + `currentCapabilityPolicy`。
- [x] 15s `enqueuePendingCapabilityApprovals`：过滤 `approvalId===null && taskId!==null`，`task → thread → chat`，`requestApproval`，`setCapabilityProposalApproval`。
- [x] 单条失败只 warn；`shutdown` 清理 timer。
- [x] 无 `taskId` 提案保持 CLI 路径。

验收：stub/临时库下提案产出 `approval_id`；无 thread 的提案不报错。

## J5 验证套件（J）

- [x] 新增 `plugins/knowledge/scripts/verify-capability-approval.mjs`（spec §4.8 六组）。
- [x] `scripts/verify-all.mjs` 注册 `capability-approval`；README/docs/00 套件数 75 → 76。

验收：`node plugins/knowledge/scripts/verify-capability-approval.mjs` 全 PASS。

## J6 文档（J）

- [x] docs/15 模块 ⑥ 两列与索引。
- [x] docs/16 §12.169 卡片审批闭环。
- [x] docs/25 I-5 追补 I-5c；docs/26 追加切片 J 记录。
- [x] `verify-docs` 通过。

---

## G 门禁

- [x] `node scripts/build.mjs`
- [x] `node scripts/build.mjs --noEmit`
- [x] `node scripts/check-style.mjs`
- [x] `node scripts/verify-docs.mjs`
- [x] `node scripts/verify-service.mjs`
- [x] `node plugins/knowledge/scripts/verify-capability-approval.mjs`
- [x] `node scripts/verify-all.mjs` → 记录真实 `passed · failed · advisory`，并注明既有环境失败。

## 未做（明确后置）

- systemd 删除 / `systemctl --user` unit。
- 无 `taskId` 提案的卡片投递。
- MCP 实时健康 / 自动重启、plugin HMR。
- 生产发布与重启（需 owner 明确要求）。
