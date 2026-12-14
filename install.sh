#!/bin/sh
# dsh-wfxm one-command installer — source checkout and Release runtime (docs/31 §4.4).
#
#   ./install.sh                          # 首次生成 ~/.config/dsh-wfxm/deploy.env
#   ./install.sh --no-start               # 只安装配置，不启动服务
#   ./install.sh --release v2026.12.11-6  # 下载/校验/解包 Release，再走同一安装流程
#   ./install.sh --release latest         # 取 GitHub 最新 Release
#   ./install.sh --archive ./dsh-wfxm-<v>-runtime.tar.gz
#
# 两件用户不该手工做的事都在这里：找到 Node >= 24（PATH/nvm/fnm/volta），
# 进入 Node 之前清掉 LD_LIBRARY_PATH（部分环境会让原生模块加载到错误版本的
# libstdc++）。其余全部交给 scripts/install.mjs；用户不需要 export/unset。
set -eu

unset LD_LIBRARY_PATH

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

usage() {
  cat <<'MSG'
usage: ./install.sh [options]
       curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/dsh-wfxm/main/install.sh \
         | sh -s -- --release latest

Source mode:
  ./install.sh                     首次生成 ~/.config/dsh-wfxm/deploy.env（0600）并退出 2
  ./install.sh --no-start          只装配置，不启动服务
  ./install.sh --dry-run           只校验并打印计划，不写文件
  ./install.sh --json              机器可读结果
  ./install.sh --env-file <path>   换配置文件位置

Release mode（无需 git / pnpm / 构建工具）:
  --release <tag|latest>           下载 dsh-wfxm-<ver>-runtime.tar.gz + SHA256SUMS 并校验
  --archive <path>                 用本地 runtime 包（同目录有 SHA256SUMS 或 <pkg>.sha256 时校验）
  --app-dir <dir>                  解包根目录（默认 ~/.local/share/dsh-wfxm/app）
  --repo <owner/name>              Release 仓库（默认 XiaZiHunDun/dsh-wfxm）
  --force                          目标版本已存在时仍重新解包

镜像/内网下载（与 GitHub Release 目录同构）:
  DSH_WFXM_RELEASE_BASE=https://mirror.example/dsh-wfxm/releases/download ./install.sh --release latest
  该目录需包含 <tag>/dsh-wfxm-<ver>-runtime.tar.gz、<tag>/SHA256SUMS 与 latest（纯文本 tag）。

解包后会在 <app-dir>/current 建立指向该版本的软链，并把其余参数转发给包内 install.sh。
MSG
}

# ---------------------------------------------------------------- arguments
RELEASE=""
REPO="${DSH_WFXM_RELEASE_REPO:-XiaZiHunDun/dsh-wfxm}"
# 镜像/内网：指向与 GitHub 同构的目录（其下有 <tag>/<pkg> 与 latest 文件）。
RELEASE_BASE="${DSH_WFXM_RELEASE_BASE:-}"
ARCHIVE=""
APP_DIR=""
FORCE=0
FORWARD=""

while [ $# -gt 0 ]; do
  case "$1" in
    --release|--repo|--archive|--app-dir)
      [ $# -ge 2 ] || { echo "install: $1 需要一个值" >&2; exit 2; }
      case "$1" in
        --release) RELEASE=$2 ;;
        --repo) REPO=$2 ;;
        --archive) ARCHIVE=$2 ;;
        --app-dir) APP_DIR=$2 ;;
      esac
      shift 2
      ;;
    --release=*) RELEASE=${1#*=}; shift ;;
    --repo=*) REPO=${1#*=}; shift ;;
    --archive=*) ARCHIVE=${1#*=}; shift ;;
    --app-dir=*) APP_DIR=${1#*=}; shift ;;
    --force) FORCE=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) FORWARD="$FORWARD
$1"; shift ;;
  esac
done

# 转发参数重建（$FORWARD 用换行分隔，IFS 只按换行切分，路径中的空格得以保留）
set --
if [ -n "$FORWARD" ]; then
  old_ifs=$IFS
  IFS='
'
  for arg in $FORWARD; do set -- "$@" "$arg"; done
  IFS=$old_ifs
fi

RELEASE_ENDPOINT="${RELEASE_BASE%/}"
if [ -z "$RELEASE_ENDPOINT" ]; then
  RELEASE_ENDPOINT="https://github.com/$REPO/releases/download"
fi

# --------------------------------------------------------------------- node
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

# 让子进程（dsh、pnpm、包内 install.sh）也用同一个 Node 24，而不是用户
# shell 里默认的旧版本。原始 PATH 仍保留在后面。
case "$NODE" in
  /*)
    PATH="$(dirname "$NODE"):$PATH"
    export PATH
    ;;
esac

# ------------------------------------------------------------------- release
fetch_text() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O - "$1"
  else
    echo "install: 需要 curl 或 wget 才能下载 Release" >&2
    return 1
  fi
}

fetch_file() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    echo "install: 需要 curl 或 wget 才能下载 Release" >&2
    return 1
  fi
}

resolve_tag() {
  case "$RELEASE" in
    latest)
      if [ -n "$RELEASE_BASE" ]; then
        # 镜像只需提供一个最新 tag 的纯文本文件。
        fetch_text "$RELEASE_ENDPOINT/latest" | head -n 1
      else
        tag=$(fetch_text "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null \
          | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
          | head -n 1)
        # 未认证的 API 有 60 次/小时限额，超额返回 403/空。此时退回到
        # `releases/latest` 的 302 跳转地址，它不需要 API 配额。
        if [ -z "$tag" ] && command -v curl >/dev/null 2>&1; then
          effective=$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
            "https://github.com/$REPO/releases/latest" 2>/dev/null || true)
          case "$effective" in
            */tag/*) tag=${effective##*/} ;;
          esac
        fi
        printf '%s\n' "$tag"
      fi
      ;;
    v*) printf '%s\n' "$RELEASE" ;;
    *) printf 'v%s\n' "$RELEASE" ;;
  esac
}

verify_archive() { # <archive> <sums-file>
  arc=$1
  sums=$2
  name=$(basename "$arc")
  dir=$(dirname "$sums")
  # Release 的 SHA256SUMS 用 `sha256sum` 生成，文件名可能带 `./` 前缀。
  if command -v sha256sum >/dev/null 2>&1; then
    if ! ( cd "$dir" && grep -E "  (\./)?$name\$" "$(basename "$sums")" | sha256sum -c - ) >/dev/null 2>&1; then
      echo "install: SHA256 校验失败：$name" >&2
      return 1
    fi
    echo "sha256 ok  $name"
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    if ! ( cd "$dir" && grep -E "  (\./)?$name\$" "$(basename "$sums")" | shasum -a 256 -c - ) >/dev/null 2>&1; then
      echo "install: SHA256 校验失败：$name" >&2
      return 1
    fi
    echo "sha256 ok  $name"
    return 0
  fi
  echo "install: 没有 sha256sum/shasum，跳过校验（仅建议用于 --archive 本地包）" >&2
  return 0
}

bootstrap_release() {
  app_dir=${APP_DIR:-${DSH_WFXM_APP_DIR:-$HOME/.local/share/dsh-wfxm/app}}
  work=$(mktemp -d "${TMPDIR:-/tmp}/dsh-wfxm-release.XXXXXX")
  trap 'rm -rf "$work"' EXIT INT TERM

  base=""
  arc=""
  sums=""
  if [ -n "$ARCHIVE" ]; then
    [ -f "$ARCHIVE" ] || { echo "install: --archive 不存在：$ARCHIVE" >&2; exit 1; }
    arc=$ARCHIVE
    name=$(basename "$arc")
    if [ -f "$(dirname "$arc")/SHA256SUMS" ]; then
      sums="$(dirname "$arc")/SHA256SUMS"
    elif [ -f "$arc.sha256" ]; then
      sums="$arc.sha256"
    else
      echo "install: 未找到校验文件，跳过 SHA256（本地包）" >&2
    fi
  else
    tag=$(resolve_tag)
    [ -n "$tag" ] || { echo "install: 解析不到 Release tag（$RELEASE）" >&2; exit 1; }
    base="$RELEASE_ENDPOINT/$tag"
    echo "release     $tag"
    fetch_file "$base/SHA256SUMS" "$work/SHA256SUMS" || { echo "install: 取不到 $base/SHA256SUMS" >&2; exit 1; }
    # 文件名以 SHA256SUMS 为准（可能是 ./dsh-wfxm-…-runtime.tar.gz）。
    name=$(grep -E "  (\./)?dsh-wfxm-.*-runtime\.tar\.gz$" "$work/SHA256SUMS" | head -n 1 | awk '{print $2}')
    name=${name#./}
    [ -n "$name" ] || { echo "install: SHA256SUMS 里没有 runtime 包" >&2; exit 1; }
    sums="$work/SHA256SUMS"
  fi

  version=$(printf '%s' "$name" | sed -n 's/^dsh-wfxm-\(.*\)-runtime\.tar\.gz$/\1/p')
  [ -n "$version" ] || { echo "install: 无法从 $name 推断版本" >&2; exit 1; }
  target="$app_dir/dsh-wfxm-$version"

  if [ -d "$target" ] && [ "$FORCE" -eq 0 ]; then
    echo "reuse       $target"
  else
    # 只有确实要解包时才下载几十 MB 的 runtime 包。
    if [ -z "$arc" ]; then
      echo "download    $name"
      fetch_file "$base/$name" "$work/$name" || { echo "install: 下载失败 $base/$name" >&2; exit 1; }
      arc="$work/$name"
    fi
    if [ -n "$sums" ]; then verify_archive "$arc" "$sums" || exit 1; fi
    if tar -tzf "$arc" | grep -E '^/|(^|/)\.\.(/|$)' >/dev/null 2>&1; then
      echo "install: 压缩包含绝对路径或 ..，拒绝解包" >&2
      exit 1
    fi
    mkdir -p "$app_dir"
    stage="$app_dir/.staging-$$"
    rm -rf "$stage"
    mkdir -p "$stage"
    tar -xzf "$arc" -C "$stage"
    top=$(ls -A "$stage")
    if [ "$top" != "dsh-wfxm-$version" ]; then
      echo "install: 压缩包顶层目录应为 dsh-wfxm-$version，实际：$top" >&2
      rm -rf "$stage"
      exit 1
    fi
    rm -rf "$target"
    mv "$stage/dsh-wfxm-$version" "$target"
    rmdir "$stage"
    echo "unpacked    $target"
  fi

  link="$app_dir/current"
  tmp_link="$app_dir/.current.$$"
  rm -f "$tmp_link"
  ln -s "dsh-wfxm-$version" "$tmp_link"
  mv -f "$tmp_link" "$link"
  echo "current     $link -> dsh-wfxm-$version"

  rm -rf "$work"
  trap - EXIT INT TERM

  if [ -x "$target/install.sh" ]; then
    exec "$target/install.sh" "$@"
  fi
  if [ -f "$target/scripts/install.mjs" ]; then
    # `--` keeps Node from swallowing our own `--env-file <path>`.
    exec "$NODE" -- "$target/scripts/install.mjs" "$@"
  fi
  if [ -f "$target/scripts/setup.mjs" ]; then
    # Releases published before the installer existed only ship `setup`, which
    # is the same staged path underneath install.mjs. Flags it does not know
    # (`--no-start` …) are ignored, so say what still has to be run.
    echo "note: $version 早于 install.sh，改用包内 setup.mjs（缺 --no-start 等参数）" >&2
    echo "note: 装完用 ./dsh-wfxm start|pair；升级到含 install.sh 的 Release 可恢复一键安装" >&2
    exec "$NODE" -- "$target/scripts/setup.mjs" "$@"
  fi
  echo "install: $target 里没有 install.sh / scripts/setup.mjs，Release 包不完整" >&2
  exit 1
}

if [ -n "$RELEASE" ] || [ -n "$ARCHIVE" ]; then
  bootstrap_release "$@"
fi

exec "$NODE" -- "$ROOT/scripts/install.mjs" "$@"
