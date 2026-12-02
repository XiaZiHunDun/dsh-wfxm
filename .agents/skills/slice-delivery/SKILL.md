---
name: slice-delivery
description: 在本仓（dsh-wfxm）交付一个能力切片：改代码、补验证套件、同批更新文档并跑门禁。开始一片新工作前加载；纯问答或只读排查不需要。
whenToUse: 需要改代码、改数据契约、新增 verify 套件或回写文档时
---

# 切片交付手册

本仓的交付单位是「切片」：一件可独立验收、可中止的改动。每个切片必须同时给出
**代码 + `verify-*.mjs` + 文档 + fresh 证据**，缺一项就不算完成。

## 1. 开工前

1. 读 `AGENTS.md`，再按改动面读对应 SSOT：
   - 数据/表/端口 → `docs/15-数据与契约.md`
   - 提示、工具面、skill、断言 → `docs/17-Agent侧设计.md`
   - 部署、自检、回滚 → `docs/16-部署与运行.md`
   - 当前能力清单与优先级 → `docs/25-Agent能力差距与改进清单.md`
2. `git status --porcelain`：工作区可能有未提交改动，**不要** `git reset/checkout/clean`，
   也不要跑 `pnpm install` 或改 `pnpm-lock.yaml`。
3. 确认改动是否跨目录：模块边界按目录划分（AR33），跨模块只经 API/事件，不直读别人的表。

## 2. 开发环境

```bash
unset LD_LIBRARY_PATH                      # 去掉 libselinux 噪声
node -v                                    # 必须是 v24.x；v22 跑含原生模块的套件会 segfault
node plugins/executor/node_modules/typescript/bin/tsc -p plugins/<pkg>/tsconfig.json
```

- `pnpm` 必须由 `ailearn` 身份执行；root 只做系统运维。
- 生产 `dsh-wfxm` 服务可能在跑：**不要重启**，除非本片明确要求并得到 owner 同意。

## 3. 实现纪律

- 先读再改；不重写 dsh 已有能力（compaction / skill 框架 / web 搜索 / token-meter）。
- 行为变更与契约同批：表结构走 `migrations/NNN_*.sql`；新增环境变量写进 `scripts/lib/startup.mjs`
  并在文档中登记（`verify-docs` 会核对）。
- 新 `verify-*.mjs` 必须注册进 `scripts/verify-all.mjs`；套件总数变了，同步
  `README.md` 与 `docs/00-接续指南.md` 的「N 套件」。
- 改提示文案或 `AGENTS.md`：升版本后运行
  `node scripts/verify-prompt-assets.mjs --update`（`plugins/orchestrator/assets/prompt-assets.json`）。

## 4. 文档回写（同批）

- 契约/表 → `docs/15`；运行/部署 → `docs/16`；能力状态 → `docs/status.json`；
  Agent 能力清单 → `docs/25` 的条目与「变更记录」。
- 每片完成在 `docs/26-现状与切片变更记录.md` 末尾追加一条（不再写进 `AGENTS.md §4`）。
- 新文档要加入 `docs/README.md` 的索引；相对链接从 `docs/` 起算。

## 5. 验证顺序（全部用 Node 24）

```bash
node scripts/check-style.mjs
node scripts/verify-docs.mjs
node scripts/build.mjs --noEmit
node scripts/verify-prompt-assets.mjs        # 改了提示/AGENTS.md 时必跑
node scripts/verify-all.mjs                  # 至少跑受影响的 --only=<name>
```

- 失败先读**未过滤**日志的第一处错误，不要连续重试同一命令。
- 环境性失败（root 属主 sqlite、读不到 `/etc/dsh-wfxm`）要说明，不能算本片回归。
- 声称完成时给出：套件名、passed/failed、以及本片专属用例。

## 6. 汇报模板

```
切片 <ID>：<一句话>
代码：<关键文件与行为>
验证：<套件名> N passed / 0 failed；新增用例 <名称>
文档：docs/15 §x、docs/25 <ID>、docs/26 <日期>
未做/风险：<如有>
```

不提交、不推送、不发布，除非 owner 明确要求。
