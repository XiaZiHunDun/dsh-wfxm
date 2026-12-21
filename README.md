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
| 模型 | 任意 dsh 支持的 provider/model（见下文「模型与供应商支持」）；预检不验证模型调用 |
| 可选能力 | svcops 的 systemd/Docker 查询、浏览器、LSP、邮件、日历、RAG 等需各自额外配置，不是基础部署前提 |

**已验证环境**（2026-12-21，随 `v2026.12.21-4`）：Linux x86_64 + Node `24.11.0` + pnpm `11.28.5` +
dsh `0.2.1-rc.2`；源码安装、Release runtime 安装（空 HOME）、`-3`→`-4` 升级演练、飞书长连接、
任务执行与回执均真机通过（证据见 [docs/16 §12.256](docs/16-部署与运行.md)）。

**未验证**：Linux ARM64、Debian 系衍生发行版、macOS、Windows、Node 22/25、dsh 其他版本、
非 x86_64 的 Release 包。这些平台**没有支持结论**，报错不代表本仓承诺的路径。

## 快速开始：一条命令

前置只有两项，都不需要 root：Node `>=24.9` 与 dsh `0.2.1-rc.2`。Node 版本由安装脚本自己挑
（会查 PATH、nvm、fnm、volta），你不需要 `export`/`unset` 任何变量。

```bash
# 源码形态
git clone https://github.com/XiaZiHunDun/dsh-wfxm.git
cd dsh-wfxm
./install.sh

# Release 形态：连下载、校验、解包一起做（见下文「Release 一条命令」）
curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/dsh-wfxm/main/install.sh | sh -s -- --release latest
```

首次运行的行为取决于有没有终端：

- **有 TTY（日常安装）**：直接进入交互向导，依次问 5 个问题（飞书 App ID、App Secret、
  前台模型、工具/任务模型、要不要图片能力）。密钥输入不回显；答案写进
  `~/.config/dsh-wfxm/wfxm.yaml` 与 `~/.config/dsh-wfxm/credentials/`（0600），
  **不需要**先准备任何 env 文件。
  向导不要求你背 provider id：模型服务商是编号菜单（DeepSeek 官方、OpenAI、Anthropic Claude、
  Google Gemini、MiniMax 国际/国内、Kimi、智谱 GLM、xAI Grok、OpenRouter、其他自定义），
  选中后列出该家的推荐模型，最后一项可手填；协议差异（如 MiniMax 走 Anthropic 兼容端点）
  由 dsh 内置处理，不需要你选。已知服务商不问 baseUrl，只有「其他 / 自定义」才问 provider id、
  baseUrl 和模型名。图片 provider 同理，端点内置，只有自建网关才问 baseUrl。API key 在选完
  模型后隐藏输入，并提示到哪个控制台申请。
- **无 TTY（CI / 容器 / 批量部署）**：生成 `~/.config/dsh-wfxm/deploy.env` 模板并退出 2，
  填好后再跑同一条命令。也可以主动用 `--env-file <path>` 指定自己的配置文件。

两个入口都自带环境处理，**不需要**先 `export PATH` 或 `unset` 任何变量：`./install.sh` 会自己
找到 Node ≥ 24.9（PATH/nvm/fnm/volta）并在进入 Node 前清掉 `LD_LIBRARY_PATH`，`./dsh-wfxm`
（status/doctor/logs/start）做同样处理，并把选中的 Node 传给 dsh/pnpm 子进程。

env 文件只是「不想交互」时的覆盖入口，变量名一律通用（不绑定厂商）：

```dotenv
# 1) 飞书（必填）
DSH_WFXM_FEISHU_APP_ID=cli_你的AppID
DSH_WFXM_FEISHU_SECRET=你的AppSecret

# 2) 前台（管家）模型（必填）：对话、决策、工具编排
DSH_WFXM_MODEL_PROVIDER=deepseek-official
DSH_WFXM_MODEL=deepseek-flash

# 3) 任务模型（可选，留空=沿用前台）：长任务跑在 headless profile
DSH_WFXM_TASK_PROVIDER=deepseek-official
DSH_WFXM_TASK_MODEL=deepseek-v4-pro

# 4) 图片能力（可选，留空=关闭）：provider 可选 minimax / openai / google / openai-compatible
DSH_WFXM_IMAGE_PROVIDER=minimax
DSH_WFXM_IMAGE_API_KEY=你的图片Key
# 模型名留空用该 provider 的默认值；也可分别指定生成与理解模型
DSH_WFXM_IMAGE_MODEL=
DSH_WFXM_IMAGE_UNDERSTAND_MODEL=
```

三组模型彼此独立：前台（管家）决定对话与工具编排，任务模型只跑后台任务，图片能力单独选
provider（MiniMax、OpenAI 兼容网关或 Gemini）；每组可以填不同的 provider 与 model。
旧变量名（`FEISHU_APP_SECRET`、`DSH_WFXM_FRONTDESK_*`、`MINIMAX_*`）仍可读一个版本，
重跑安装会提示改成上面的通用名。

再执行一次同一条命令，安装就完成了：

```bash
./install.sh
```

它按顺序做完下面这些事，全部幂等：定位 Node 24 →（源码形态）按需 `pnpm install` 与构建 →
初始化并接线 dsh `sdk`/`headless` profile → 写入飞书 bot 与 `secretRef` → 按角色写
`agent-default-model` → 渲染 `serve.env` → 启动 supervisor → 打印一次性 `/bind <码>`。

把 `/bind <码>` 发到机器人私聊即完成首次绑定（60 分钟有效，只保存哈希）。之后改配置：
编辑 `~/.config/dsh-wfxm/wfxm.yaml`（非交互安装也可改 `deploy.env` 后重跑一次 `./install.sh`），
然后运行 `./dsh-wfxm restart` 即可生效。

常用参数：`--no-start`（只装配置）、`--no-pair`（不生成配对码）、`--dry-run`（只校验并打印
计划，不写文件）、`--json`（机器可读）、`--non-interactive`（CI / 容器，缺配置退出 2）、
`--env-file <path>`（换配置文件位置）。

**配置载体**：`wfxm.yaml` 是非密钥配置的唯一事实来源，密钥只进
`~/.config/dsh-wfxm/credentials/`（0600）与 `$DSH_HOME/.credentials.yaml` 的 `refs`；
`serve.env` 由 `wfxm config render` 生成，不要手工维护；`deploy.env` 只是非交互安装的
批量覆盖入口。优先级固定为 `env > wfxm.yaml > 默认值`。

改完配置一键生效（校验 → 渲染 → 重启 → 就绪 → doctor；`restart` 也会先做同样的事）：

```bash
./dsh-wfxm apply
./dsh-wfxm restart          # 等价的“我改了 wfxm.yaml”入口（含 models.*）
```

换模型或服务商同样只是配置变更：改 `wfxm.yaml` 的 `models.frontdesk/task`（key 放
`$DSH_HOME/.credentials.yaml`），然后 `./dsh-wfxm restart`。升级命令只切换 dsh-wfxm 版本，
不读取也不修改模型配置。

`update`/`service`/`config` 会自动按安装布局找 `serve.env`（含
`<app>/../config/serve.env`），非默认安装也不需要 `export` 或每次手写 `--env-file`。

### 安装后自检（可选，不调用模型）

```bash
./dsh-wfxm status
./dsh-wfxm doctor --probe-feishu --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm logs --lines 100
```

`doctor` 只读；`--probe-feishu` 用 App ID/Secret 换 tenant token 并读 bot info，不建立长连接、
不发消息。需要在任意目录直接使用 `dsh-wfxm` 时执行一次 `./dsh-wfxm install-cli`：默认链接到
`~/.local/bin`，不需要 root，`--dir` 可换位置。

### 手工预检（分步排查用）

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

### 无飞书八步自检（不接飞书、不调用模型）

```bash
DSH_WFXM_DATA_DIR="$PWD/.wfxm/first-run" DSH_WFXM_CHANNEL=loopback DSH_WFXM_FOREGROUND=rule \
  node scripts/doctor.mjs --fix
DSH_WFXM_DATA_DIR="$PWD/.wfxm/first-run" DSH_WFXM_CHANNEL=loopback DSH_WFXM_FOREGROUND=rule \
  node scripts/serve.mjs --check
```

变量只对这一条命令生效，不需要 `export`，也不会污染后面的 shell。看到八步自检通过，说明源码、
插件模块、数据库迁移、目录和 dsh 可执行文件已具备启动条件。`loopback` 没有真实入站、`rule`
不调用模型，因此这**不是**“飞书收发和 AI 任务已验收”。

### Release 一条命令（无需 git / pnpm / 编译工具）

Release 的 runtime 包已包含编译产物与生产依赖，安装入口和源码完全相同：

```bash
# 直接装最新 Release：下载 → 校验 SHA256 → 解包 → 安装
curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/dsh-wfxm/main/install.sh \
  | sh -s -- --release latest

# 指定版本；或内网/离线用本地包
./install.sh --release v2026.12.11-6
./install.sh --archive ./dsh-wfxm-2026.12.11-6-runtime.tar.gz

# 镜像/内网：与 GitHub 同构的目录（其下有 <tag>/ 与 latest 纯文本文件）
DSH_WFXM_RELEASE_BASE=https://mirror.example/dsh-wfxm/releases/download \
  ./install.sh --release latest
```

- 下载 `dsh-wfxm-<ver>-runtime.tar.gz` 与同 Release 的 `SHA256SUMS`，校验通过才解包；
  含绝对路径或 `..` 的成员会被拒绝。
- 解包到 `~/.local/share/dsh-wfxm/app/dsh-wfxm-<ver>`，并把 `current` 软链指向它；
  `--app-dir` 可换位置，`--repo` 可换仓库，`--force` 强制重新解包。
- 随后执行包内的 `install.sh`，与源码安装走同一条流程（TTY 进向导；`--env-file` 则按文件
  批量安装）→ 启动 supervisor → 打印 `/bind`。其余参数（`--no-start`/`--dry-run`/`--json`/
  `--non-interactive`/`--env-file`）原样转发。
- 仍需目标机有 Node 24 与 dsh `0.2.1-rc.2`（包内不含它们）；归档按 linux/x64 与构建时
  Node ABI 提供，其他平台请用源码。升级用 `./dsh-wfxm update`，或重跑 `--release`。

完整下载、校验、解包与升级步骤见 [部署手册 §1.2 和 §六](docs/16-部署与运行.md)。

## 正式使用：手工路径与运维命令

`./install.sh` 覆盖常规安装。下面这些命令用于分步排查、自动化或不能跑一键安装的环境；
它们只修改当前用户的 `~/.config/dsh-wfxm/`、`~/.dsh/profiles/` 与数据目录。

```bash
# 1) 目录与 serve.env（幂等，已有文件不覆盖）
node scripts/deploy-user.mjs

# 2) 分阶段引导（一键安装的主体，可单独跑到某一步）
./dsh-wfxm setup                              # 交互：逐项询问缺失配置
./dsh-wfxm setup --stage models               # 只改模型角色
./dsh-wfxm setup --non-interactive --answers setup.json --json

# 3) 只配置飞书（secret 走隐藏输入或 stdin，不进 argv）
./dsh-wfxm setup-feishu --app-id cli_你的AppID --env-file ~/.config/dsh-wfxm/serve.env
```

分阶段引导会创建 `~/.config/dsh-wfxm/serve.env`（`0600`）、`credentials/` 与
`~/.local/share/dsh-wfxm/data/`（`0700`）；`setup` 只写角色，不收集供应商密钥。

`--answers` 是 JSON/YAML 映射；密钥只接受文件路径、隐藏输入或 env 文件：

```json
{
  "feishu": { "appId": "cli_xxx", "appSecretEnv": "DSH_WFXM_FEISHU_SECRET" },
  "models": {
    "frontdesk": { "provider": "deepseek-official", "model": "deepseek-flash" },
    "task": { "provider": "deepseek-official", "model": "deepseek-v4-pro" }
  },
  "media": { "provider": "minimax", "imageModel": "MiniMax-H3-Image" }
}
```

`install.sh` 生成的就是这样的 answers 文件：App Secret 由 `appSecretEnv` 指向的变量注入，
不写入 answers、不进入 argv，所以一键安装与 `setup` 走的是同一条代码路径。

### 启动与停止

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
任务才报 `MISSING_CREDENTIAL`。安装时填了 `DSH_WFXM_MODEL_API_KEY`（或在向导里输入）会写入这份 refs；
留空则沿用你在 dsh Models 页面已有的凭据。

supervisor 会在异常退出后退避重启；退出码 3（已有实例持锁）不会反复重试。需要开机自启时，
按 [部署手册 §1.3](docs/16-部署与运行.md) 配置用户级 cron。基础部署不安装系统级服务、
journald 配置或备份 timer；备份可用用户 cron 或外部调度器执行。

### 绑定第一个飞书用户

未绑定身份的消息会被静默拒绝。`install.sh` 在启动后直接打印一次性 `/bind <code>`；
手工启动时 `status` 会提示执行 `pair`，启动日志也会输出该码。在飞书私聊中发送该命令；
配对码默认 5 分钟有效，只保存哈希。

```bash
./dsh-wfxm pair status --env-file ~/.config/dsh-wfxm/serve.env
./dsh-wfxm pair code --env-file ~/.config/dsh-wfxm/serve.env
# 将输出的 /bind <code> 发到机器人私聊；过期后重新执行 pair code
```

已有多个 owner 时用 `--actor <actorId>` 指定。底层
`plugins/gateway/scripts/pairing-mint.mjs` 仍保留给自动化/高级用户。

### 安装后的真实验收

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

## 模型与供应商支持

wfxm 不限制供应商：`deploy.env`/`wfxm.yaml` 里的 `provider`/`model` 原样透传给 dsh，凡是 dsh
（`@earendil-works/pi-ai` 目录）注册的 provider 都能用，重试、限流与凭据解析都在 dsh 内完成。
前台/管家模型写 `sdk` profile，任务模型写 `headless` profile；任务留空即沿用前台。

| 类别 | provider |
|---|---|
| 直连/官方 | `deepseek-official`、`deepseek`、`openai`、`anthropic`、`google`、`google-vertex`、`xai`、`mistral`、`minimax`、`minimax-cn`、`moonshotai`、`moonshotai-cn`、`zai`、`zai-coding-cn`、`xiaomi`、`meta`、`ant-ling`、`nvidia`、`groq`、`cerebras`、`huggingface`、`together`、`baseten`、`fireworks` |
| 云平台/订阅 | `azure`、`amazon-bedrock`、`github-copilot`、`openai-codex`、`kimi-coding`、`qwen-token-plan`、`qwen-token-plan-cn` |
| 聚合/网关 | `openrouter`、`vercel-ai-gateway`、`cloudflare-ai-gateway`、`cloudflare-workers-ai`、`opencode`、`opencode-go`、`radius` |

- 模型名必须属于所选 provider（例如 `deepseek-official` 用 `deepseek-flash`/`deepseek-v4-pro`，
  `openai` 用 `gpt-5.x`）。不确定时看 dsh Web 的 Models 页面（列出本机注册的 provider 与模型），
  或 `dsh --profile sdk --dump-config` 看当前生效的角色。
- 自建/代理网关：给对应角色填 `DSH_WFXM_MODEL_BASE_URL`（任务用 `DSH_WFXM_TASK_BASE_URL`）。
- 凭据：`DSH_WFXM_MODEL_API_KEY` + `DSH_WFXM_MODEL_API_KEY_REF` 写入
  `$DSH_HOME/.credentials.yaml` 的 refs。已知 provider 自动推导 ref 名（deepseek* →
  `DEEPSEEK_API_KEY`、openai → `OPENAI_API_KEY`、anthropic → `ANTHROPIC_API_KEY`），其他
  provider 必须显式填 ref 名，安装脚本会提前报错而不是等到第一条任务。
- 图片生成/理解与对话模型完全独立：`DSH_WFXM_IMAGE_PROVIDER` 选 `minimax` / `openai` /
  `google` / `openai-compatible`，key 写进 credentials 的 `IMAGE_API_KEY`（旧
  `MINIMAX_API_KEY` 仍可读）；留空即关闭。自建网关需同时填 `DSH_WFXM_IMAGE_BASE_URL`。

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
- 已安装 Release 用 `update` 一条命令升级：`dsh-wfxm update`（只读检查并打印计划，退出码 10
  表示有新版；断网时自动回退到上次检查缓存，也可加 `--offline`）、`dsh-wfxm update --yes`
  （TTY 下会再确认一次，`--no-confirm` 跳过；校验→备份→停服→切换→自检→启动）；失败会自动
  切回旧代码，数据库只做升级前备份，不自动降级。完整说明见
  [部署手册 §6.2](docs/16-部署与运行.md)。
- `upgrade` 用于源码 checkout 或离线目录替换：默认只读预检，`--apply --yes` 会跑
  停服→备份→restore-drill→目标目录 doctor→启动→健康，失败回滚旧目录；`--stop-after-backup`
  停在“备份 + 清单”，迁移和启动手工做。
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

部署路径由 `ci.yml` 的 `deploy` job 单独守：构建 runtime 归档 → 安装 → 安装布局 `doctor`
→ 服务起停 → `config apply` 改 `dataDir`（不许双活）→ 备份/恢复 → 用上一版已发布 runtime
做升级演练（push/PR 都跑；没有已发布资产时 warning 跳过）。每天一次的 `schedule` 只跑这个
job，用来发现 runner 镜像、pinned dsh 与 pnpm 的漂移。详见
[部署手册 §12.194](docs/16-部署与运行.md)。

项目结构、架构契约和历史决策：

- [文档索引](docs/README.md)
- [部署与运行](docs/16-部署与运行.md)
- [数据与契约](docs/15-数据与契约.md)
- [Agent 侧设计](docs/17-Agent侧设计.md)
- [开源部署与首次安装方案](docs/30-开源部署与首次安装方案.md)

## 许可证与贡献

根目录尚未提供 `LICENSE`，GitHub 也尚未识别开源许可证；在 owner 确定 MIT、Apache-2.0 或
AGPL-3.0 之前，不应把本项目视为已经完成标准开源授权。贡献规则与协议将随许可证一并补齐。
