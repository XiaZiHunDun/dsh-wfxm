#!/bin/sh
# dsh-wfxm one-command installer (docs/31 §4.4).
#
#   ./install.sh                     # 首次会生成 ~/.config/dsh-wfxm/deploy.env
#   ./install.sh --no-start          # 只安装配置，不启动服务
#
# 这里只做两件用户不该手工做的事：找到 Node >= 24，并在进入 Node 之前清掉
# LD_LIBRARY_PATH（部分环境下会让原生模块加载到错误版本的 libstdc++）。
# 其余全部交给 scripts/install.mjs；用户不需要 export/unset 任何变量。
set -eu

unset LD_LIBRARY_PATH

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

node_ok() {
  [ -n "${1:-}" ] || return 1
  [ -x "$1" ] || return 1
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=9)?0:1)' \
    >/dev/null 2>&1
}

NODE=""
for candidate in \
  "${DSH_WFXM_NODE_BIN:-}" \
  "$(command -v node 2>/dev/null || true)" \
  /usr/local/bin/node \
  /usr/bin/node
do
  if node_ok "$candidate"; then NODE=$candidate; break; fi
done

if [ -z "$NODE" ]; then
  # nvm / fnm / volta 常见位置；glob 按版本升序，最后一次命中即最高版本。
  for candidate in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$HOME"/.volta/bin/node \
    /opt/nodejs/*/bin/node
  do
    if node_ok "$candidate"; then NODE=$candidate; fi
  done
fi

if [ -z "$NODE" ]; then
  cat >&2 <<'MSG'
install: 需要 Node.js >= 24.9，但当前 PATH 与常见安装目录里都没有可用版本。

任选一种方式装上 Node 24，然后重新执行 ./install.sh：
  - nvm:      nvm install 24 && nvm use 24
  - 发行版包: sudo apt install -y nodejs   (确认 node -v >= 24.9)
  - 官方包:   https://nodejs.org/en/download

已经装在非标准路径时，用环境变量指一次即可：
  DSH_WFXM_NODE_BIN=/absolute/path/to/node ./install.sh
MSG
  exit 1
fi

exec "$NODE" "$ROOT/scripts/install.mjs" "$@"
