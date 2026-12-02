# 会话交接（2026-12-02）

> 用途：切回 ailearn SSH 后，新会话先读本文件，接续当前工作。
> 配套阅读：`AGENTS.md`、`docs/00-接续指南.md`、`docs/24-开发环境与运行备忘.md`。
> 本文件是结构化交接，不是原始聊天记录；原始对话含 MiniMax API key，故意不落盘。

## 一、当前目标与结论

- 目标：把 agentmemory 作为 agent-rag 的召回索引，先做 dry-run（shadow）；本地 store 始终是唯一正本。
- 已完成：mirror 适配层、shadow 召回对比、启动 reconcile 回填、mirror state 持久化、候选/secret/过期过滤、删除同步、批量 forget 同步。
- 质量：agent-rag 全量测试 294/294 通过，typecheck 通过；真实 agentmemory 端到端验证通过。
- 已上生产：agentmemory 0.9.34 + MiniMax `embo-01`（1536 维）+ 本地 OpenAI 兼容代理。
- 已释放本地模型：bge-m3、Qwen3-8B 均已删除，Ollama 模型目录已空。
- 开发身份：切回 ailearn SSH；root 仅做系统运维。
- 飞书网页测试：owner 手机扫码登录；测试助手「崔阳 的北汇星河 AI 助手」。

## 二、关键提交

| 仓库 | 当前提交 | 说明 |
|---|---|---|
| `dsh-wfxm` | `00d0827` | docs 24 开发环境与运行备忘；前一条 `cd4bb81` 为 eval/latest 更新 |
| `agent-rag` | `134a4195` | MiniMax embo-01 embedding 代理；前序 `de017df3`、`b8f4391e` 为评估工具与 dry-run 镜像层 |
| `agent-eval` | `bb6a2e0` | 工作区干净 |

## 三、运行态

- `minimax-embedding.service`：`127.0.0.1:3199`，转发 MiniMax embeddings。
- `agentmemory.service`：`127.0.0.1:3111`（API）/ `3113`（viewer）。
- `agent-rag.service`：`127.0.0.1:8787`，owner `user_xiazihundun`，SQLite store。
- `dsh-wfxm.service`：调用 agent-rag。
- 启动顺序：`minimax-embedding` → `agentmemory` → `agent-rag`。
- 生产 agent-rag 仓库：`/var/lib/dsh-wfxm/projects/agent-rag`。
- 配置：`/etc/dsh-wfxm/agentmemory.env`、`/etc/dsh-wfxm/agent-rag.env`。
- 数据/日志：`/var/lib/dsh-wfxm/agentmemory`、`/var/lib/dsh-wfxm/agent-rag/agentmemory-mirror.json`、
  `/var/log/dsh-wfxm/agent-rag/agentmemory-shadow.jsonl`。
- MiniMax key：`/etc/dsh-wfxm/minimax.key`（`0640 root:dshwfxm`，不在仓库）。
- 当前 shadow 数据：约 73 条向量，中文查询 overlap 约 7–9/15，延迟约 200–300ms。
- `RERANK_ENABLED` 未开启；MiniMax 没有官方 rerank 模型/API。

## 四、必须遵守的约束

- 日常开发使用 ailearn SSH；不要在 ailearn 仓库里用 root 跑 `git` / `pnpm`。
- pnpm 由 ailearn 的 corepack shim `~/.local/bin/pnpm` 按 `packageManager` 切换：
  `agent-rag` 8.15.9、`dsh-wfxm` 11.28.5、`agent-eval` 8.15.9。
- 仓库属主统一 `ailearn:ailearn`；发现 root-owned 文件应 chown 回去。
- 远端重建时必须同时删除 agentmemory 数据目录与 mirror state 文件，否则 reconcile 会跳过。
- mirror state 按单写者设计，保持只有一个 `agent-rag serve` 写进程。
- 凭据只放在 `/etc/dsh-wfxm/` 或本地 `0600` 文件，不写入仓库。

## 五、下一步

1. 观察 shadow 3–7 天，用 `scripts/analyze-agentmemory-shadow.ts` 看 overlap、remote-only、延迟分位；达标后再讨论是否做 `blend` 模式。
2. 关注 MiniMax `embo-01` 的可用性；它不在控制台模型列表展示，但 API 实测可用。
3. 飞书真机验证：私聊测试助手，扫码登录；需要向真实会话发消息时才设置 `DSH_WFXM_VERIFY_LIVE=1`。
4. 若中文召回不足：先试 MiniMax query/document 类型区分，再评估第三方 rerank；不要默认开本地 reranker。
5. 当前无未提交代码；开始新任务前先确认三个仓库工作区干净。

## 六、新会话开场指令

把下面这段直接发给新会话：

```text
先读 .agents/HANDOFF.md、docs/24-开发环境与运行备忘.md 和 AGENTS.md，
按 HANDOFF 的“下一步”继续；不要重复已完成工作。
仓库操作一律用 ailearn 身份执行，不要用 root 跑 git/pnpm。
```
