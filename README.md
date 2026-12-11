# dsh-wfxm — 基于 DeepSeek Harness 的服务器 AI 管家

把 WFXM 的治理资产与中文产品语义带到 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）之上。
飞书长连接是主通道，面向自有服务器，覆盖对话、项目任务、审批、运维巡检、提醒与知识记忆。

- **执行内核**：dsh；本仓以 TypeScript 插件实现网关、治理、任务、知识和运维能力。
- **部署形态**：只保障 **源码部署** 与 **GitHub Release 运行时包部署**；使用 Linux 用户级 supervisor，不需要 root。
- **暂不提供**：Docker/Compose、systemd/polkit 安装器、自动蓝绿升级、Windows 原生支持、微信通道、托管云服务。
- **项目状态**：核心能力已在 owner 的生产环境使用，但开源首次安装与版本化制品仍在完善，但这不等于已完成所有平台的通用安装验收；见 [开源部署方案](docs/30-开源部署与首次安装方案.md)。

> AI 编码工具先读 [AGENTS.md](AGENTS.md)；接手开发先读 [docs/00-接续指南.md](docs/00-接续指南.md)。

## 支持矩阵

| 项 | 当前基线 |
|---|---|
| OS | Linux x86_64；Ubuntu 22.04/24.04 是主要验证环境 |
| Node.js | `>=24.9.0`，实测 `24.11.0`；Node 22 可能因原生模块崩溃 |
| pnpm | `11.28.5`（由 `packageManager` 固定，建议通过 Corepack 使用） |
| dsh | `0.2.1-rc.2`；其他版本可能存在 profile 或插件 API 差异 |
| 渠道 | 飞书自建应用，长连接；`loopback` 仅用于无渠道安装/启动冒烟 |
| 模型 | 由 dsh 支持的模型供应商与凭据配置；预检不会验证模型调用 |
| 可选能力 | svcops 的 systemd/Docker 查询、浏览器、LSP、邮件、日历、RAG 等需各自额外配置，不是基础部署前提 |

Linux ARM64、Debian、macOS 与其他 Node 版本尚未形成完整支持结论。

## 快速开始：先验证安装，不接飞书

### 1. 准备依赖

```bash
node -v                 # >= 24.9
corepack enable
corepack pnpm --version # 11.28.5

# 按 dsh 官方方式安装固定版本；确保该命令使用 Node 24。
npm install -g @deepseek-ai/dsh@0.2.1-rc.2
dsh --version
```

如果本机默认 `node` 是 22，请把 Node 24 放在 PATH 前面，或在生成的 `serve.env` 中设置
`DSH_WFXM_NODE_BIN=/absolute/path/to/node24`。精简系统若没有原生模块预编译包，可能还需要
Python 3、make 和 C/C++ 构建工具。

### 2. 获取源码并构建

```bash
git clone https://github.com/XiaZiHunDun/dsh-wfxm.git
cd dsh-wfxm
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

`build` 会按依赖顺序构建插件，并维护验证脚本需要的根级 `@dsh-wfxm/*` 链接。
不要提交本机生成的 `node_modules`、`lib/`、`.wfxm/` 或 `release.json`。

初始化 dsh 的 `sdk` 与 `headless` profile，并接入 WFXM bundles：

```bash
./dsh-wfxm setup
```

`setup` 是源码与 runtime 包共用的唯一主路径：依次执行前置检查、目录创建、profile 接线、
飞书配置、模型角色、doctor 汇总。未配置/未输入的阶段会明确标为 `next` 并给出下一条命令，
已配置项自动跳过；重复执行幂等。只想做其中一步时用 `--stage <preflight|dirs|profiles|
feishu|models|doctor>`。

它只修改当前用户 `~/.dsh/profiles/`、`~/.config/dsh-wfxm/` 与数据目录，不会调用模型。
`headless` 接入治理、运维、邮件、知识和媒体包；`sdk` 接入可选媒体工具。已有
`cordis.patch.yml` 中手写内容会被保留（模型角色写入一个带标记的托管块）。

安装完成后用仓库根目录的 `./dsh-wfxm` 控制服务（等价于 `node scripts/wfxm.mjs`），
Release 解包目录里同样可用：

```bash
./dsh-wfxm status
./dsh-wfxm stop
./dsh-wfxm start --supervise --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm logs --lines 100
./dsh-wfxm doctor --env-file ~/.config/dsh-wfxm/serve.env
```

需要在任意目录直接使用 `dsh-wfxm` 时执行一次 `./dsh-wfxm install-cli`：默认链接到
`~/.local/bin`，不需要 root，`--dir` 可换位置；目录不在 PATH 时会打印导出提示。
`package.json` 也声明了 `dsh-wfxm`/`wfxm` 两个 bin，`npm link` 同样可用。

### 3. 运行安装预检

```bash
node scripts/doctor.mjs --fix
```

常用参数：

- `--fix`：创建缺失的数据目录、修复根级 workspace 链接；不会安装全局依赖或写入凭据。
- `--json`：输出机器可读报告，不包含凭据正文。
- `--env-file <path>`：读取与 supervisor 相同的 KEY=VALUE 配置。
- `--skip-startup-check`：只检查本地条件，不执行 `serve --check`。

结果含义：`PASS` 已满足；`WARN` 可继续本地冒烟但完整能力未配置；`FAIL` 必须先修复。
预检只检查文件、版本、权限和配置，**不调用模型、不发送飞书消息**。

### 4. 无飞书启动自检

```bash
export DSH_WFXM_DATA_DIR="$PWD/.wfxm/first-run"
export DSH_WFXM_CHANNEL=loopback
export DSH_WFXM_FOREGROUND=rule
node scripts/doctor.mjs --fix
node scripts/serve.mjs --check
```

看到八步自检通过，说明源码、插件模块、数据库迁移、目录和 dsh 可执行文件已具备启动条件。
`loopback` 没有真实入站，`rule` 不调用模型，因此这**不是**“飞书收发和 AI 任务已验收”。

### 可选：GitHub Release 运行时包

不想在服务器安装 pnpm/编译工具时，可从 GitHub Release 下载
`dsh-wfxm-<version>-runtime.tar.gz`。它包含编译产物和生产依赖，但仍需 Node 24 与 dsh
`0.2.1-rc.2`，并需校验同 Release 的 `SHA256SUMS`。解包后执行同一条引导命令即可，
无需 `pnpm install` 或 `pnpm build`：

```bash
./dsh-wfxm setup
```

尚未配置飞书时，它会停在该阶段并打印下一条 `setup-feishu` 命令；也可用单次命令环境变量
`DSH_WFXM_CHANNEL=loopback DSH_WFXM_FOREGROUND=rule node scripts/doctor.mjs --fix --env-file …`
做离线检查。正式启动前仍需完成下面的模型与飞书配置。`serve --check` 自身会强制
loopback/rule，不建立飞书长连接、不调用模型，但会迁移并恢复指定数据库。

完整下载、校验、解包与升级步骤见 [部署手册 §1.2 和 §六](docs/16-部署与运行.md)。
runtime 包按 linux/x64 与构建时 Node ABI 提供；其他平台请使用源码部署。

## 正式使用：用户级部署 + 飞书

### 1. 创建用户目录与配置

```bash
unset DSH_WFXM_DATA_DIR DSH_WFXM_CHANNEL DSH_WFXM_FOREGROUND
node scripts/deploy-user.mjs
```

生成：

- `~/.config/dsh-wfxm/serve.env`（`0600`）；
- `~/.config/dsh-wfxm/credentials/`；
- `~/.local/share/dsh-wfxm/data/`（`0700`）。

已有 `serve.env` 不会被覆盖。可用 `--home`、`--config`、`--data` 改变位置，`--dry-run` 只预览。

### 2. 配置模型与飞书

推荐直接运行引导命令，它会把前台/任务模型、飞书和可选的图片/语音能力一次问清：

```bash
./dsh-wfxm setup
```

- 前台（管家）模型写 dsh `sdk` profile，任务模型写 `headless` profile；任务缺省与前台相同。
- 图片/视觉与语音是可选项，不配置不会阻塞核心收发；对应工具会明确提示未配置。
- 飞书 App Secret 只从隐藏输入或 stdin 读取，不进入命令行参数；模型 key 只写
  `credentials.yaml` 的 refs，不写入 `wfxm.yaml`。
- 只想配置飞书时仍可用：

```bash
./dsh-wfxm setup-feishu --app-id cli_你的AppID \
  --env-file ~/.config/dsh-wfxm/serve.env
# 按提示粘贴 App Secret（输入不回显）；自动化管道使用 --app-secret-stdin
```

飞书应用创建与权限要求见 [飞书接入方案](docs/14-飞书接入方案.md)。它会合并而不是覆盖
`credentials.yaml` 中的模型供应商 key，已有 bot 默认拒绝覆盖（更新需 `--replace`）。
也可以按 [飞书接入方案 §二](docs/14-飞书接入方案.md) 手工创建 `feishu.json` 与 `credentials.yaml`。
最终 `serve.env` 至少包含：

```dotenv
DSH_WFXM_FEISHU_CONFIG=/home/YOU/.config/dsh-wfxm/credentials/feishu.json
DSH_WFXM_CREDENTIALS=/home/YOU/.config/dsh-wfxm/credentials/credentials.yaml
DSH_WFXM_FEISHU_APP_ID=cli_你的AppID
```

不要把 app secret、API key 或整个凭据文件提交到 Git，也不要把它们写进 `DSH_WFXM_*` 环境变量。
`DSH_WFXM_CREDENTIALS` 是飞书 `secretRef` 使用的 refs 文件；dsh 自身的模型凭据仍由 `DSH_HOME`
（默认 `~/.dsh`）管理，两者可以是同一文件，但 setup 不会替你创建模型供应商账号。

### 3. 启动与停止

```bash
./dsh-wfxm doctor --fix --env-file ~/.config/dsh-wfxm/serve.env
# 可选但推荐：只读校验 App ID/Secret 和 bot info；不启动长连接、不发消息
./dsh-wfxm doctor --probe-feishu --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm start --supervise --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm status --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm logs --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm restart --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm stop --env-file ~/.config/dsh-wfxm/serve.env
```

`start` 不加 `--supervise` 时是普通后台进程；生产长期运行建议加 `--supervise`。
**不需要 root、系统级 systemd、Docker 或公网入站端口。** 开机自启只是可选项，见
[部署手册 §1.3](docs/16-部署与运行.md)；未配置 cron/systemd 时，服务器重启后需手工 `start`。

`doctor` 会读取 headless profile 实际生效的 provider/model，并在 `$DSH_HOME/.credentials.yaml`
的 refs 中解析对应 key：已知 provider 缺 key 时 `model-credential` 直接 FAIL，不会等到第一条
任务才报 `MISSING_CREDENTIAL`。模型 key 仍需在 dsh 的 Models 页面配置；`setup` 只写角色，
不收集供应商密钥。

supervisor 会在异常退出后退避重启；退出码 3（已有实例持锁）不会反复重试。需要开机自启时，
按 [部署手册 §1.3](docs/16-部署与运行.md) 配置用户级 cron。基础部署不安装系统级服务、
journald 配置或备份 timer；备份可用用户 cron 或外部调度器执行。

### 4. 绑定第一个飞书用户

未绑定身份的消息会被静默拒绝。首次启动且尚无绑定时，`status` 会提示执行 `pair`，启动日志也会
输出一次性 `/bind <code>`。在飞书私聊中发送该命令；配对码默认 5 分钟有效，只保存哈希。

```bash
./dsh-wfxm pair status --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm pair code --env-file ~/.config/dsh-wfxm/serve.env
# 将输出的 /bind <code> 发到机器人私聊；过期后重新执行 pair code
```

已有多个 owner 时用 `--actor <actorId>` 指定。底层
`plugins/gateway/scripts/pairing-mint.mjs` 仍保留给自动化/高级用户。

### 5. 安装后的真实验收

至少完成：

1. 发送一条中文多行文本，确认收到回复；
2. 提交一个最小只读任务，确认 ack、执行结果和完成回执；
3. 触发一次审批，检查手机/桌面卡片并验证批准与重复点击；
4. 如使用日报/提醒，确认对应定时任务真实到达；
5. 如执行过升级、迁移或重启，再验证重启后的收发与任务恢复。

自动化矩阵（会向配置的真实测试会话发消息）：

```bash
node scripts/verify-live.mjs --matrix
```

`--dry-run` 只使用假 Feishu client 走 host/outbox/transport 路径，不能替代真实消息和人工观感。
固定回归项与改动面映射见 [发布验收模型](docs/06-风险与待验证.md) §六。

## 备份、升级与 Release

```bash
# 显式指定数据目录与输出目录；先执行 --help 可查看全部参数。
node scripts/backup.mjs \
  --data-dir ~/.local/share/dsh-wfxm/data \
  --out ~/.local/share/dsh-wfxm/backups

node scripts/restore-drill.mjs --archive <backup.tar.gz>
```

- 升级前必须停服并备份；Release 部署先解压到新的版本目录，再对新目录执行 doctor 和八步检查。
- 含迁移的版本**不能只靠切回旧代码回滚**；旧版本无法接受新 schema 时，需要恢复匹配的升级前备份。
- 已安装 Release（`<prefix>/releases/<version>` + `current` 软链）用一条命令升级：
  `dsh-wfxm update`（只读检查，退出码 2 表示有新版）、`dsh-wfxm update --yes`（校验→备份→停服→
  切换→自检→启动）；失败会自动切回旧代码，数据库只做升级前备份，不自动降级。完整说明见
  [部署手册 §6.2](docs/16-部署与运行.md)。
- 源码 checkout 与需要人工控制的场景仍按 §六手工升级；`upgrade.mjs` 只做预检、停服、备份和恢复演练。
- 维护者可用 `release-artifact.mjs` 生成源码包、含生产依赖的 runtime 包、SHA256 和 manifest；
  推送 `vYYYY.MM.DD-N` tag 后由 GitHub Actions 构建并上传 Release 资产。详见
  [部署手册 §6.1](docs/16-部署与运行.md)。
- 应用备份不是完整的用户目录镜像；dsh profile/凭据、workspace 等需另行做停服后的目录级备份。

## 开发与验证

```bash
node scripts/check-style.mjs
node scripts/verify-docs.mjs
node scripts/build.mjs --noEmit
node scripts/verify-all.mjs --ci
```

需要完整本机能力时运行 `node scripts/verify-all.mjs`；`live` 仅在显式设置
`DSH_WFXM_VERIFY_LIVE=1` 时执行。新验证脚本必须注册到 `scripts/verify-all.mjs`。

项目结构、架构契约和历史决策：

- [文档索引](docs/README.md)
- [部署与运行](docs/16-部署与运行.md)
- [数据与契约](docs/15-数据与契约.md)
- [Agent 侧设计](docs/17-Agent侧设计.md)
- [开源部署与首次安装方案](docs/30-开源部署与首次安装方案.md)

## 许可证与贡献

根目录尚未提供 `LICENSE`，GitHub 也尚未识别开源许可证；在 owner 确定 MIT、Apache-2.0 或
AGPL-3.0 之前，不应把本项目视为已经完成标准开源授权。贡献规则与协议将随许可证一并补齐。
