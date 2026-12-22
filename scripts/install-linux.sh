#!/usr/bin/env bash
# NEBULA Console — Linux 一键安装 / 升级 / 卸载脚本（含安全卫士 server-shield）
#
# 用法：
#   sudo scripts/install-linux.sh [选项]
#
# 选项：
#   --binary PATH        使用本地已构建的 nebula 二进制（默认自动查找 ./nebula、dist/bin/nebula-linux-<arch>）
#   --base-url URL       从下载地址获取二进制：<URL>/nebula-linux-<arch>（或设置 NEBULA_BASE_URL）
#   --version X.Y.Z      版本号（仅用于下载路径 <URL>/v<版本>/nebula-linux-<arch> 与日志显示）
#   --port PORT          监听端口（默认 3000，写入 /etc/nebula/nebula.env 的 PORT=）
#   --host ADDR          监听地址（默认 127.0.0.1；对外提供服务请配合 HTTPS 反代与登录鉴权）
#   --data-dir DIR       数据目录（默认 /var/lib/nebula；仅写入 nebula.env 的 DATA_DIR 注释提示，
#                        systemd 单元 ExecStart 固定 -data-dir /var/lib/nebula）
#   --unprivileged       安装非 root 的旧单元 deploy/systemd/nebula.service（纯远程模式；
#                        安全卫士只读/受限）。默认安装完整权限单元 nebula-shield.service
#                        为 /etc/systemd/system/nebula.service，宿主机安全写操作可用。
#   --no-start           仅安装并 enable，不重启/启动服务
#   --force              覆盖已存在的 nebula.env（保留原有 CONSOLE_ENCRYPTION_KEY）并强制重装
#   --uninstall          卸载：停止并禁用服务，删除单元与 /opt/nebula/bin/nebula；
#                        默认保留 /var/lib/nebula 与 /etc/nebula
#   --purge              与 --uninstall 连用：同时删除数据目录与配置目录（不可恢复！）
#   --prefix DIR         暂存根目录（默认 /）：所有文件安装到 DIR/opt/...、DIR/etc/...，
#                        不调用 systemctl、不要求 root（供打包测试 / 离线预览）
#   --dry-run            只打印计划并写入 --prefix 指定目录（必须配合 --prefix，不触碰宿主目录）
#   --with-deploy-ai     安装完成后为当前用户配置 NEBULA Deploy AI 工具接入（默认开启，尽力而为、
#                        失败不阻断安装）：安装 MCP/Skill 文件到 /opt/nebula/deploy，生成部署令牌
#                        并运行 nebula install-ai（本地鉴权开启时需手动创建令牌，会打印指引）
#   --no-deploy-ai       跳过 NEBULA Deploy AI 工具接入
#   -h, --help           显示本帮助
#
# 退出码：0 成功；1 运行失败；2 参数错误。
#
# 示例：
#   sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000
#   sudo scripts/install-linux.sh --base-url https://example.com/nebula/releases --version 1.0.0
#   scripts/install-linux.sh --dry-run --prefix /tmp/nebula-stage --binary dist/bin/nebula-linux-amd64
#   sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --no-deploy-ai
#   sudo scripts/install-linux.sh --uninstall
#   sudo scripts/install-linux.sh --uninstall --purge
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"

OPT_BINARY=""
OPT_BASE_URL="${NEBULA_BASE_URL:-}"
OPT_VERSION=""
OPT_PORT="3000"
OPT_HOST="127.0.0.1"
OPT_DATA_DIR="/var/lib/nebula"
OPT_UNPRIVILEGED=0
OPT_NO_START=0
OPT_FORCE=0
OPT_UNINSTALL=0
OPT_PURGE=0
OPT_PREFIX="/"
OPT_DRY_RUN=0
OPT_DEPLOY_AI=1

log()  { printf '[nebula-install] %s\n' "$*"; }
warn() { printf '[nebula-install] 警告: %s\n' "$*" >&2; }
die()  { local code="${2:-1}"; printf '[nebula-install] 错误: %s\n' "$1" >&2; exit "$code"; }
usage_err() { printf '[nebula-install] 错误: %s\n' "$1" >&2; printf '[nebula-install] 使用 --help 查看用法\n' >&2; exit 2; }

need_val() { [ $# -ge 2 ] && [ -n "$2" ] || usage_err "选项 $1 需要一个参数"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --binary)       need_val "$@"; OPT_BINARY="$2"; shift 2 ;;
    --binary=*)     OPT_BINARY="${1#*=}"; shift ;;
    --base-url)     need_val "$@"; OPT_BASE_URL="$2"; shift 2 ;;
    --base-url=*)   OPT_BASE_URL="${1#*=}"; shift ;;
    --version)      need_val "$@"; OPT_VERSION="$2"; shift 2 ;;
    --version=*)    OPT_VERSION="${1#*=}"; shift ;;
    --port)         need_val "$@"; OPT_PORT="$2"; shift 2 ;;
    --port=*)       OPT_PORT="${1#*=}"; shift ;;
    --host)         need_val "$@"; OPT_HOST="$2"; shift 2 ;;
    --host=*)       OPT_HOST="${1#*=}"; shift ;;
    --data-dir)     need_val "$@"; OPT_DATA_DIR="$2"; shift 2 ;;
    --data-dir=*)   OPT_DATA_DIR="${1#*=}"; shift ;;
    --prefix)       need_val "$@"; OPT_PREFIX="$2"; shift 2 ;;
    --prefix=*)     OPT_PREFIX="${1#*=}"; shift ;;
    --unprivileged) OPT_UNPRIVILEGED=1; shift ;;
    --no-start)     OPT_NO_START=1; shift ;;
    --force)        OPT_FORCE=1; shift ;;
    --uninstall)    OPT_UNINSTALL=1; shift ;;
    --purge)        OPT_PURGE=1; shift ;;
    --dry-run)      OPT_DRY_RUN=1; shift ;;
    --with-deploy-ai) OPT_DEPLOY_AI=1; shift ;;
    --no-deploy-ai)   OPT_DEPLOY_AI=0; shift ;;
    -h|--help)      sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)              usage_err "未知参数：$1" ;;
  esac
done

# 参数校验
case "$OPT_PORT" in
  ''|*[!0-9]*) usage_err "--port 必须是 1-65535 的数字（实际：$OPT_PORT）" ;;
esac
if [ "$OPT_PORT" -lt 1 ] || [ "$OPT_PORT" -gt 65535 ]; then
  usage_err "--port 必须是 1-65535 的数字（实际：$OPT_PORT）"
fi
case "$OPT_HOST" in
  *[[:space:]]*) usage_err "--host 不能包含空白" ;;
esac
case "$OPT_DATA_DIR" in
  /*) ;;
  *) usage_err "--data-dir 必须是绝对路径（实际：$OPT_DATA_DIR）" ;;
esac
if [ "$OPT_PURGE" -eq 1 ] && [ "$OPT_UNINSTALL" -eq 0 ]; then
  usage_err "--purge 必须与 --uninstall 一起使用"
fi
if [ "$OPT_DRY_RUN" -eq 1 ] && [ "$OPT_PREFIX" = "/" ]; then
  usage_err "--dry-run 必须配合 --prefix DIR（避免触碰真实宿主目录）"
fi

# 规范化 prefix："/" -> ""，其余去掉末尾 "/" 并转绝对路径
if [ -n "$OPT_PREFIX" ] && [ "$OPT_PREFIX" != "/" ]; then
  case "$OPT_PREFIX" in
    /*) ;;
    *) OPT_PREFIX="$(pwd)/$OPT_PREFIX" ;;
  esac
  OPT_PREFIX="${OPT_PREFIX%/}"
else
  OPT_PREFIX=""
fi

IS_STAGED=0
if [ -n "$OPT_PREFIX" ] || [ "$OPT_DRY_RUN" -eq 1 ]; then
  IS_STAGED=1
fi

# 目标路径（prefix 为空 = 真实宿主根）
BIN_DIR="${OPT_PREFIX}/opt/nebula/bin"
BIN_PATH="${BIN_DIR}/nebula"
DEPLOY_DIR="${OPT_PREFIX}/opt/nebula/deploy"
DEPLOY_MCP_PATH="${DEPLOY_DIR}/nebula-deploy-mcp.mjs"
DEPLOY_SKILL_PATH="${DEPLOY_DIR}/skill/nebula-deploy/SKILL.md"
UNIT_DIR="${OPT_PREFIX}/etc/systemd/system"
UNIT_PATH="${UNIT_DIR}/nebula.service"
ENV_DIR="${OPT_PREFIX}/etc/nebula"
ENV_PATH="${ENV_DIR}/nebula.env"
LIB_DIR="${OPT_PREFIX}/var/lib/nebula"
if [ -n "$OPT_PREFIX" ]; then
  OPT_DATA_DIR_TARGET="${OPT_PREFIX}${OPT_DATA_DIR}"
else
  OPT_DATA_DIR_TARGET="$OPT_DATA_DIR"
fi

# ---------- 环境探测 ----------
detect_os() {
  OS_ID="unknown"; OS_NAME="Linux"; OS_LIKE=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release || true
    OS_ID="${ID:-unknown}"
    OS_NAME="${PRETTY_NAME:-${NAME:-Linux}}"
    OS_LIKE="${ID_LIKE:-}"
  elif [ -r /etc/redhat-release ]; then
    OS_ID="rhel"; OS_NAME="$(cat /etc/redhat-release)"
  fi
  DISTRO_FAMILY="other"
  case " $OS_ID $OS_LIKE " in
    *" debian "*|*" ubuntu "*) DISTRO_FAMILY="debian" ;;
    *" rhel "*|*" fedora "*|*" centos "*|*" rocky "*|*" almalinux "*) DISTRO_FAMILY="rhel" ;;
    *" arch "*) DISTRO_FAMILY="arch" ;;
    *" alpine "*) DISTRO_FAMILY="alpine" ;;
  esac
}

detect_arch() {
  local m
  m="$(uname -m 2>/dev/null || echo unknown)"
  case "$m" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    armv7l|armhf) ARCH="arm" ;;
    *) ARCH="$m" ;;
  esac
  RAW_ARCH="$m"
}

has_systemd() {
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]
}

detect_os
detect_arch
SYSTEMD_OK=0
if has_systemd; then SYSTEMD_OK=1; fi

# ---------- 文件工具 ----------
require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "需要 root 权限：请使用 sudo 运行 $0（或先测试：--dry-run --prefix DIR）" 1
  fi
}

find_unit_file() {
  # $1 = "shield"（完整权限，User=root）| "legacy"（非 root，User=nebula）
  local kind="$1" c marker
  local candidates=()
  if [ "$kind" = "shield" ]; then
    marker="User=root"
    candidates=(
      "$SCRIPT_DIR/nebula-shield.service"
      "$SCRIPT_DIR/../deploy/systemd/nebula-shield.service"
      "$SCRIPT_DIR/nebula.service"
    )
  else
    marker="User=nebula"
    candidates=(
      "$SCRIPT_DIR/nebula-unprivileged.service"
      "$SCRIPT_DIR/nebula-legacy.service"
      "$SCRIPT_DIR/../deploy/systemd/nebula.service"
    )
  fi
  for c in "${candidates[@]}"; do
    if [ -f "$c" ] && grep -q "^${marker}\$" "$c" 2>/dev/null; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

gen_hex_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 2>/dev/null && return 0
  fi
  if [ -r /dev/urandom ]; then
    od -An -N32 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' && printf '\n' && return 0
  fi
  return 1
}

env_template() {
  # $1 = key
  cat <<EOF
# /etc/nebula/nebula.env — NEBULA Console 服务环境（由 scripts/install-linux.sh 生成）
# 本文件包含机密，权限应为 0640（root:root），切勿提交到版本库。
# 修改后执行：sudo systemctl restart nebula

# 监听地址与端口（systemd 单元 ExecStart 使用 -host \${HOST} -port \${PORT}）
HOST=${OPT_HOST}
PORT=${OPT_PORT}

# 数据目录说明：systemd 单元固定使用 -data-dir ${OPT_DATA_DIR}（命令行参数优先于环境变量）。
# DATA_DIR=${OPT_DATA_DIR}

# 凭据加密主密钥（64 位 hex）；丢失后已保存的主机密码/私钥无法解密，请单独备份！
CONSOLE_ENCRYPTION_KEY=$1

# ── 登录鉴权（默认开启）──
# 首次启动会生成随机管理员密码，写入 ${OPT_DATA_DIR}/initial-admin-password.txt 并打印到 journalctl -u nebula。
# NEBULA_AUTH_USER=admin
# NEBULA_AUTH_PASSWORD=
# NEBULA_SESSION_TTL_HOURS=168

# ── 安全卫士 server-shield（宿主机安全防护中心，详见 docs/GO-server-shield.md）──
# 生产环境切勿开启 NEBULA_SHIELD_FAKE；假模式仅用于测试：
# NEBULA_SHIELD_FAKE=0
# NEBULA_SHIELD_ROOT=
EOF
}

env_get_key() {
  # 从已有 env 文件读取 CONSOLE_ENCRYPTION_KEY 的值（可能为空）
  [ -f "$1" ] || return 0
  sed -n 's/^[[:space:]]*CONSOLE_ENCRYPTION_KEY=\(.*\)$/\1/p' "$1" | tail -n 1 | tr -d '\r'
}

env_set_kv() {
  # $1=file $2=key $3=value — 更新或追加 KEY=value（不改变其它行）
  local f="$1" k="$2" v="$3" tmp
  tmp="$(mktemp)"
  if grep -q "^[[:space:]]*${k}=" "$f" 2>/dev/null; then
    awk -v k="$k" -v v="$v" '
      $0 ~ "^[[:space:]]*" k "=" { print k "=" v; next }
      { print }
    ' "$f" > "$tmp"
  else
    cat "$f" > "$tmp"
    printf '%s=%s\n' "$k" "$v" >> "$tmp"
  fi
  cat "$tmp" > "$f"
  rm -f "$tmp"
}

write_env_file() {
  # 幂等写入 /etc/nebula/nebula.env：保留已有密钥；更新 HOST/PORT；--force 时按模板重写
  local existing_key="" key=""
  if [ -f "$ENV_PATH" ]; then
    existing_key="$(env_get_key "$ENV_PATH")"
  fi
  if [ -f "$ENV_PATH" ] && [ "$OPT_FORCE" -eq 0 ]; then
    key="$existing_key"
    if [ -z "$key" ]; then
      key="$(gen_hex_key)" || die "无法生成 CONSOLE_ENCRYPTION_KEY（缺少 openssl 与 /dev/urandom）"
      log "已有 $ENV_PATH 缺少 CONSOLE_ENCRYPTION_KEY，已补充生成（保留其它配置）"
    fi
    env_set_kv "$ENV_PATH" "HOST" "$OPT_HOST"
    env_set_kv "$ENV_PATH" "PORT" "$OPT_PORT"
    chmod 0640 "$ENV_PATH"
    log "保留已有环境文件并更新 HOST/PORT：$ENV_PATH（密钥未变）"
    return 0
  fi
  key="$existing_key"
  if [ -z "$key" ]; then
    key="$(gen_hex_key)" || die "无法生成 CONSOLE_ENCRYPTION_KEY（缺少 openssl 与 /dev/urandom）"
  fi
  mkdir -p "$ENV_DIR"
  local tmp
  tmp="$(mktemp)"
  env_template "$key" > "$tmp"
  cat "$tmp" > "$ENV_PATH"
  rm -f "$tmp"
  chmod 0640 "$ENV_PATH"
  log "已写入环境文件：$ENV_PATH（0640，CONSOLE_ENCRYPTION_KEY 已生成/保留）"
}

# ---------- 卸载 ----------
do_uninstall() {
  log "卸载 NEBULA Console（prefix=${OPT_PREFIX:-/}$([ "$OPT_DRY_RUN" -eq 1 ] && echo '，dry-run' || true)）"
  if [ "$IS_STAGED" -eq 0 ]; then
    require_root
    if [ "$SYSTEMD_OK" -eq 1 ]; then
      log "停止并禁用服务 nebula"
      systemctl stop nebula 2>/dev/null || true
      systemctl disable nebula 2>/dev/null || true
    else
      warn "未检测到运行中的 systemd，跳过 systemctl stop/disable"
    fi
  else
    log "[dry-run/stage] 将执行：systemctl stop nebula; systemctl disable nebula（不实际调用）"
  fi
  if [ -f "$UNIT_PATH" ]; then
    rm -f "$UNIT_PATH"; log "已删除单元：$UNIT_PATH"
  else
    log "单元不存在，跳过：$UNIT_PATH"
  fi
  if [ -f "$BIN_PATH" ]; then
    rm -f "$BIN_PATH" "${BIN_PATH}.bak"; log "已删除二进制：$BIN_PATH"
  else
    log "二进制不存在，跳过：$BIN_PATH"
  fi
  if [ "$IS_STAGED" -eq 0 ] && [ "$SYSTEMD_OK" -eq 1 ]; then
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed nebula 2>/dev/null || true
  fi
  if [ "$OPT_PURGE" -eq 1 ]; then
    if [ -n "$OPT_PREFIX" ]; then
      rm -rf "${OPT_PREFIX}/var/lib/nebula" "${OPT_PREFIX}/etc/nebula" "${OPT_PREFIX}/opt/nebula/deploy"
      rmdir "$OPT_PREFIX/opt/nebula/bin" "$OPT_PREFIX/opt/nebula" 2>/dev/null || true
    else
      rm -rf "/var/lib/nebula" "/etc/nebula" "/opt/nebula/deploy"
      rmdir /opt/nebula/bin /opt/nebula 2>/dev/null || true
    fi
    log "已删除数据目录与配置目录（--purge）：${OPT_PREFIX}/var/lib/nebula、${OPT_PREFIX}/etc/nebula"
  else
    log "已保留数据目录（${OPT_PREFIX}/var/lib/nebula）与配置目录（${OPT_PREFIX}/etc/nebula）；彻底删除请追加 --purge"
  fi
  log "卸载完成"
}

# ---------- 解析二进制 ----------
resolve_binary() {
  if [ -n "$OPT_BINARY" ]; then
    [ -f "$OPT_BINARY" ] || die "指定的二进制不存在：$OPT_BINARY" 1
    BIN_SRC="$OPT_BINARY"
    log "使用指定二进制：$BIN_SRC"
    return 0
  fi
  local arch_name="nebula-linux-${ARCH}"
  if [ -n "$OPT_BASE_URL" ]; then
    local url base
    base="${OPT_BASE_URL%/}"
    if [ -n "$OPT_VERSION" ]; then
      url="${base}/v${OPT_VERSION}/${arch_name}"
    else
      url="${base}/${arch_name}"
    fi
    local dl_dir dl_path
    dl_dir="$(mktemp -d "${TMPDIR:-/tmp}/nebula-download-XXXXXX")"
    dl_path="$dl_dir/$arch_name"
    log "下载二进制：$url"
    if command -v curl >/dev/null 2>&1; then
      curl -fL --retry 2 --connect-timeout 15 -o "$dl_path" "$url" || { rm -rf "$dl_dir"; die "下载失败：$url（请检查网络/--base-url，或改用 --binary 本地文件）" 1; }
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O "$dl_path" "$url" || { rm -rf "$dl_dir"; die "下载失败：$url（请检查网络/--base-url，或改用 --binary 本地文件）" 1; }
    else
      rm -rf "$dl_dir"
      die "缺少 curl/wget，无法下载；请使用 --binary 指定本地二进制" 1
    fi
    BIN_SRC="$dl_path"
    BIN_SRC_TMPDIR="$dl_dir"
    return 0
  fi
  local c
  for c in "$SCRIPT_DIR/nebula" "$SCRIPT_DIR/$arch_name" "$SCRIPT_DIR/../dist/bin/$arch_name" "$PWD/dist/bin/$arch_name" "$PWD/$arch_name"; do
    if [ -f "$c" ]; then
      BIN_SRC="$c"
      log "找到本地二进制：$BIN_SRC"
      return 0
    fi
  done
  die "未找到可安装的 nebula 二进制（架构 ${ARCH}/${RAW_ARCH}）。
  请任选其一：
    1) --binary /path/to/nebula            指定已构建的二进制（例如 dist/bin/${arch_name}）
    2) --base-url URL [--version X.Y.Z]    从发布地址下载
    3) 先执行 scripts/build-linux-install.sh 生成 dist/bin/${arch_name}" 1
}

# ---------- NEBULA Deploy AI 工具接入（尽力而为，失败不影响安装）----------
deploy_ai_err() { printf '[nebula-install] %s\n' "$*" >&2; }
deploy_ai_find_source() {
  # $1 = 相对候选路径列表（每个参数为候选文件相对仓库/安装包根或绝对的路径）
  local c
  for c in "$@"; do
    [ -n "$c" ] || continue
    if [ -f "$c" ]; then
      readlink -f "$c" 2>/dev/null || printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

deploy_ai_copy_assets() {
  # 把 MCP 脚本与 SKILL.md 安装到 ${BIN_DIR%/bin}/deploy（prefix-aware，幂等）
  local mcp_src="" skill_src="" copied=0
  mcp_src="$(deploy_ai_find_source \
    "${SCRIPT_DIR}/../packaging/deploy/mcp/nebula-deploy-mcp.mjs" \
    "${SCRIPT_DIR}/packaging/deploy/mcp/nebula-deploy-mcp.mjs" \
    "${SCRIPT_DIR}/nebula-deploy-mcp.mjs" \
    "$PWD/packaging/deploy/mcp/nebula-deploy-mcp.mjs" \
    "/opt/nebula/deploy/nebula-deploy-mcp.mjs" 2>/dev/null || true)"
  skill_src="$(deploy_ai_find_source \
    "${SCRIPT_DIR}/../packaging/deploy/skill/nebula-deploy/SKILL.md" \
    "${SCRIPT_DIR}/packaging/deploy/skill/nebula-deploy/SKILL.md" \
    "${SCRIPT_DIR}/skill/nebula-deploy/SKILL.md" \
    "$PWD/packaging/deploy/skill/nebula-deploy/SKILL.md" \
    "/opt/nebula/deploy/skill/nebula-deploy/SKILL.md" 2>/dev/null || true)"
  if [ -n "$mcp_src" ]; then
    mkdir -p "$DEPLOY_DIR"
    if [ "$mcp_src" != "$DEPLOY_MCP_PATH" ] && ! cmp -s "$mcp_src" "$DEPLOY_MCP_PATH" 2>/dev/null; then
      install -m 0755 "$mcp_src" "$DEPLOY_MCP_PATH"
      log "安装 MCP 脚本：$mcp_src → $DEPLOY_MCP_PATH（0755）"
    else
      log "MCP 脚本已是最新：$DEPLOY_MCP_PATH"
    fi
    copied=1
  else
    warn "未找到 nebula-deploy-mcp.mjs（packaging/deploy/mcp/）；跳过 MCP 脚本安装"
  fi
  if [ -n "$skill_src" ]; then
    mkdir -p "$(dirname "$DEPLOY_SKILL_PATH")"
    if [ "$skill_src" != "$DEPLOY_SKILL_PATH" ] && ! cmp -s "$skill_src" "$DEPLOY_SKILL_PATH" 2>/dev/null; then
      install -m 0644 "$skill_src" "$DEPLOY_SKILL_PATH"
      log "安装 Skill：$skill_src → $DEPLOY_SKILL_PATH（0644）"
    else
      log "Skill 已是最新：$DEPLOY_SKILL_PATH"
    fi
    copied=1
  else
    warn "未找到 SKILL.md（packaging/deploy/skill/nebula-deploy/）；跳过 Skill 安装"
  fi
  [ "$copied" -eq 1 ]
}

deploy_ai_manual_hint() {
  log "  NEBULA Deploy AI 接入：请手动完成以下步骤（默认开启，失败不影响安装）："
  log "    1) 在 Console 中创建部署令牌：NEBULA Deploy → 令牌 → 新建（权限档 deployer，作用域 *，有效期 90 天）"
  log "    2) 保存令牌并登录：nebula login --server ${access_url} --token ndt_..."
  log "    3) 写入 AI 工具配置：nebula install-ai --server ${access_url} --token ndt_..."
  log "    （也可在服务器外运行 scripts/install-deploy-ai.sh --server <地址> --token ndt_... --admin-token nb_...）"
  log "    提示：NEBULA_DEPLOY_ADMIN_TOKEN=<主机 API 令牌> 可用于 token/webhook/batch 等管理命令与 MCP 管理工具"
}

deploy_ai_target_home() {
  # 调用安装脚本的用户主目录：优先 SUDO_USER，其次当前用户
  local u="${SUDO_USER:-$(id -un 2>/dev/null || echo root)}" h=""
  h="$(getent passwd "$u" 2>/dev/null | cut -d: -f6 || true)"
  if [ -z "$h" ]; then
    h="${HOME:-/root}"
  fi
  printf '%s\t%s\n' "$u" "$h"
}

deploy_ai_try_token() {
  # $1 = 本机访问地址（默认 http://127.0.0.1:${OPT_PORT}）
  # 尝试调用本机 API 创建部署令牌；成功时仅把令牌写入 stdout（诊断信息写 stderr）。
  # 顺序：1) 带 NEBULA_DEPLOY_ADMIN_TOKEN（若设置了主机 API 令牌）
  #       2) 免登录（NEBULA_AUTH_DISABLED 或免鉴权安装）
  #       3) 鉴权开启时：读取首次生成的 ${OPT_DATA_DIR}/initial-admin-password.txt 登录换取会话后再创建
  # 失败返回非 0（调用方打印手动指引）。
  local base="${1:-http://127.0.0.1:${OPT_PORT}}"
  base="${base%/}"
  local url="${base}/api/plugins/nebula-deploy/api/console/tokens"
  local host_raw host_body body tmp code resp tok="" cj="" login_url login_code
  host_raw="$(hostname 2>/dev/null || echo host)"
  host_body="$(printf '%s' "$host_raw" | tr -cd 'A-Za-z0-9._-' | cut -c1-56)"
  [ -n "$host_body" ] || host_body="host"
  body="{\"name\":\"nebula-deploy-${host_body}\",\"tier\":\"deployer\",\"apps\":[\"*\"],\"expiresInDays\":90}"
  tmp="$(mktemp)"
  cj="$(mktemp)"
  # 内部函数：用给定附加参数调用 tokens API，输出 HTTP 状态码（响应体写入 $tmp）
  _post_token() {
    if command -v curl >/dev/null 2>&1; then
      curl -sS --max-time 10 -o "$tmp" -w '%{http_code}' -X POST \
        -H 'Content-Type: application/json' \
        -H 'X-Requested-With: XMLHttpRequest' \
        "$@" -d "$body" "$url" 2>/dev/null || true
    elif command -v wget >/dev/null 2>&1; then
      local extra=()
      local a
      for a in "$@"; do extra+=("$a"); done
      if wget -q -T 10 -O "$tmp" --header='Content-Type: application/json' \
        --header='X-Requested-With: XMLHttpRequest' "${extra[@]}" --post-data="$body" "$url" 2>/dev/null; then
        printf '200'
      else
        printf '000'
      fi
    else
      return 127
    fi
  }
  _extract_tok() {
    if command -v python3 >/dev/null 2>&1; then
      printf '%s' "$(cat "$tmp" 2>/dev/null || true)" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
    t=d.get("token","")
    print(t if isinstance(t,str) and t.startswith("ndt_") else "")
except Exception:
    print("")' 2>/dev/null || true
    else
      sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\(ndt_[^"]*\)".*/\1/p' "$tmp" 2>/dev/null | head -n 1
    fi
  }
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    rm -f "$tmp" "$cj"
    deploy_ai_err "未找到 curl/wget，无法调用本机 API 创建部署令牌"
    return 1
  fi
  # 1) 显式主机 API 令牌
  if [ -n "${NEBULA_DEPLOY_ADMIN_TOKEN:-}" ]; then
    code="$(_post_token -H "Authorization: Bearer ${NEBULA_DEPLOY_ADMIN_TOKEN}")"
    if [ "$code" != "000" ] && [ "${code#2}" != "$code" ]; then
      tok="$(_extract_tok)"
      if [ -n "$tok" ]; then rm -f "$tmp" "$cj"; printf '%s\n' "$tok"; return 0; fi
    fi
  fi
  # 2) 免登录直接创建（鉴权关闭时）
  code="$(_post_token)"
  [ -n "$code" ] || code="000"
  if [ "${code#2}" != "$code" ]; then
    tok="$(_extract_tok)"
    if [ -n "$tok" ]; then rm -f "$tmp" "$cj"; printf '%s\n' "$tok"; return 0; fi
    deploy_ai_err "本机 API 返回成功但无法解析部署令牌"
    rm -f "$tmp" "$cj"
    return 1
  fi
  # 3) 鉴权开启：使用首次启动生成的初始密码登录（文件权限 0600，仅 root 可读）
  case "$code" in
    401|403)
      local pw_file="${OPT_DATA_DIR_TARGET:-${OPT_DATA_DIR}}/initial-admin-password.txt"
      local pw="" user="admin"
      if [ -r "$pw_file" ]; then
        user="$(sed -n 's/^username:[[:space:]]*\(.*\)$/\1/p' "$pw_file" 2>/dev/null | head -n 1)"
        pw="$(sed -n 's/^password:[[:space:]]*\(.*\)$/\1/p' "$pw_file" 2>/dev/null | head -n 1)"
      fi
      [ -n "$user" ] || user="admin"
      if [ -n "$pw" ] && command -v curl >/dev/null 2>&1; then
        login_url="${base}/api/auth/login"
        login_code="$(curl -sS --max-time 10 -c "$cj" -o /dev/null -w '%{http_code}' -X POST \
          -H 'Content-Type: application/json' \
          -H 'X-Requested-With: XMLHttpRequest' \
          --data "$(printf '{"username":"%s","password":"%s"}' "$(printf '%s' "$user" | sed 's/["\\]/\\&/g')" "$(printf '%s' "$pw" | sed 's/["\\]/\\&/g')")" \
          "$login_url" 2>/dev/null || true)"
        if [ "${login_code#2}" = "$login_code" ] && [ -s "$cj" ]; then
          code="$(_post_token -b "$cj")"
          if [ "${code#2}" != "$code" ]; then
            tok="$(_extract_tok)"
            if [ -n "$tok" ]; then
              rm -f "$tmp" "$cj"
              deploy_ai_err "已使用初始管理员密码登录本机控制台并创建部署令牌（请在 Console 修改初始密码）"
              printf '%s\n' "$tok"
              return 0
            fi
          fi
        else
          deploy_ai_err "使用初始管理员密码登录本机控制台失败（HTTP ${login_code}）；可能已修改过密码"
        fi
      fi
      rm -f "$tmp" "$cj"
      deploy_ai_err "本机 API 需要管理员登录态（HTTP ${code}），无法自动创建部署令牌"
      deploy_ai_err "可将主机 API 令牌写入环境变量 NEBULA_DEPLOY_ADMIN_TOKEN 后重新运行，或在 Console → NEBULA Deploy → 令牌 手动创建"
      return 1
      ;;
    000|"")
      rm -f "$tmp" "$cj"
      deploy_ai_err "无法连接本机 API（${url}）创建部署令牌"
      return 1
      ;;
    *)
      rm -f "$tmp" "$cj"
      deploy_ai_err "本机 API 创建部署令牌失败（HTTP ${code}）"
      return 1
      ;;
  esac
}

deploy_ai_setup() {
  # $1 = 是否服务健康（1/0） $2 = 访问地址
  local healthy="${1:-0}"
  local access_url="${2:-http://127.0.0.1:${OPT_PORT}}"
  local token="" target_user="" target_home=""

  log "── NEBULA Deploy AI 工具接入（${access_url}）──"
  if ! deploy_ai_copy_assets; then
    warn "未能安装 MCP/Skill 文件；继续尝试其余步骤"
  fi

  if [ "$IS_STAGED" -eq 1 ]; then
    log "[dry-run/stage] 计划：在真实安装后生成部署令牌并运行 ${BIN_PATH} install-ai --server ${access_url} --token <令牌>"
    log "[dry-run/stage] 不调用本机 API，不修改用户主目录（MCP/Skill 已暂存到 ${DEPLOY_DIR}）"
    return 0
  fi

  if [ "$OPT_UNPRIVILEGED" -eq 1 ] || [ "$SYSTEMD_OK" -eq 0 ]; then
    log "非完整 systemd 模式（unprivileged/无 systemd）：跳过自动令牌创建；MCP/Skill 已安装到 ${DEPLOY_DIR}"
    deploy_ai_manual_hint
    return 0
  fi

  if [ "${NEBULA_DEPLOY_AUTO_TOKEN:-1}" = "0" ]; then
    log "NEBULA_DEPLOY_AUTO_TOKEN=0：跳过自动创建部署令牌；MCP/Skill 已安装到 ${DEPLOY_DIR}"
    deploy_ai_manual_hint
    return 0
  fi

  if [ "$healthy" -ne 1 ]; then
    warn "服务尚未通过健康检查，跳过自动创建部署令牌；MCP/Skill 已安装到 ${DEPLOY_DIR}"
    deploy_ai_manual_hint
    return 0
  fi

  token="$(deploy_ai_try_token "$access_url" || true)"
  if [ -z "$token" ]; then
    deploy_ai_manual_hint
    return 0
  fi

  log "已创建部署令牌（仅显示一次，请妥善保存）："
  log "  令牌：${token}"
  log "  （已写入用户配置，请勿公开分享）"
  IFS=$'\t' read -r target_user target_home <<< "$(deploy_ai_target_home)"

  # 以目标用户身份运行 install-ai（避免在用户主目录留下 root 属主文件）
  local ai_args=(install-ai --server "${access_url}" --token "${token}")
  if [ -x "$BIN_PATH" ]; then
    local rc=0
    if [ "$(id -u)" -eq 0 ] && [ -n "$target_user" ] && [ "$target_user" != "root" ] && command -v runuser >/dev/null 2>&1; then
      runuser -u "$target_user" -- env HOME="$target_home" NEBULA_DEPLOY_MCP_PATH="$DEPLOY_MCP_PATH" \
        "$BIN_PATH" "${ai_args[@]}" || rc=$?
    else
      HOME="$target_home" NEBULA_DEPLOY_MCP_PATH="$DEPLOY_MCP_PATH" \
        "$BIN_PATH" "${ai_args[@]}" || rc=$?
    fi
    if [ "$rc" -eq 0 ]; then
      log "AI 工具配置完成 ✓（用户：${target_user}，主目录：${target_home}）"
      log "  Skill：${target_home}/.claude/skills/nebula-deploy/SKILL.md（以及 .codex / .workbuddy）"
      log "  本地 MCP：${DEPLOY_MCP_PATH}（由各 AI 工具按 stdio 拉起，可 node ${DEPLOY_MCP_PATH} --check 自检）"
      log "  配置文件：${target_home}/.nebula/deploy.json（0600，含部署令牌，请勿提交版本库）"
      log "  在 Claude Code / Codex / WorkBuddy 里直接说「帮我把这个项目发布上线」即可"
    else
      warn "nebula install-ai 失败（退出码 ${rc}）"
      deploy_ai_manual_hint
    fi
  else
    warn "未找到已安装的二进制：${BIN_PATH}"
    deploy_ai_manual_hint
  fi
  return 0
}

# ---------- 安装 ----------
do_install() {
  log "NEBULA Console 安装程序 — 主机：${OS_NAME}（${OS_ID}，${DISTRO_FAMILY}）· 架构：${ARCH}（${RAW_ARCH}）· systemd：$([ "$SYSTEMD_OK" -eq 1 ] && echo 可用 || echo 不可用)"
  if [ "$IS_STAGED" -eq 1 ]; then
    log "模式：$([ "$OPT_DRY_RUN" -eq 1 ] && echo 'dry-run（仅暂存，不调用 systemctl、不触碰宿主目录）' || echo '暂存安装（--prefix）')，前缀：${OPT_PREFIX:-/}"
  else
    require_root
    if [ "$SYSTEMD_OK" -eq 0 ]; then
      warn "未检测到运行中的 systemd（systemctl 不可用或 /run/systemd/system 不存在）：将安装文件但不自动 enable/start；可手动运行 ${BIN_PATH}"
    fi
  fi

  resolve_binary
  BIN_SRC_TMPDIR="${BIN_SRC_TMPDIR:-}"
  cleanup_dl() { [ -n "$BIN_SRC_TMPDIR" ] && rm -rf "$BIN_SRC_TMPDIR" || true; }
  trap cleanup_dl EXIT

  # 单元文件
  local unit_src unit_kind
  if [ "$OPT_UNPRIVILEGED" -eq 1 ]; then
    unit_kind="legacy"
    unit_src="$(find_unit_file legacy || true)"
    [ -n "$unit_src" ] || die "找不到非 root 单元 deploy/systemd/nebula.service（--unprivileged）" 1
    log "单元：非 root 纯远程模式（${unit_src} → nebula.service）"
  else
    unit_kind="shield"
    unit_src="$(find_unit_file shield || true)"
    [ -n "$unit_src" ] || die "找不到完整权限单元 deploy/systemd/nebula-shield.service" 1
    log "单元：完整权限模式（${unit_src} → nebula.service，安全卫士功能可用）"
  fi

  # 目录
  log "创建目录：${BIN_DIR}（0755）、${ENV_DIR}（0755）、${LIB_DIR}（0700）"
  mkdir -p "$BIN_DIR" "$ENV_DIR" "$LIB_DIR"
  chmod 0755 "$BIN_DIR" "$ENV_DIR" 2>/dev/null || true
  chmod 0700 "$LIB_DIR"

  # 二进制（保留 .bak）
  local src_real dst_real
  src_real="$(readlink -f "$BIN_SRC" 2>/dev/null || echo "$BIN_SRC")"
  dst_real="$(readlink -f "$BIN_PATH" 2>/dev/null || echo "$BIN_PATH")"
  if [ -f "$BIN_PATH" ] && [ "$src_real" != "$dst_real" ] && { [ "$OPT_FORCE" -eq 1 ] || ! cmp -s "$BIN_SRC" "$BIN_PATH"; }; then
    cp -p "$BIN_PATH" "${BIN_PATH}.bak"
    log "已备份旧二进制：${BIN_PATH}.bak"
  fi
  if [ -f "$BIN_PATH" ] && { [ "$src_real" = "$dst_real" ] || cmp -s "$BIN_SRC" "$BIN_PATH"; } && [ "$OPT_FORCE" -eq 0 ]; then
    log "二进制已是最新（内容相同）：$BIN_PATH"
    chmod 0755 "$BIN_PATH"
  else
    log "安装二进制：$BIN_SRC → $BIN_PATH（0755）"
    install -m 0755 "$BIN_SRC" "$BIN_PATH"
  fi

  # 单元文件
  mkdir -p "$UNIT_DIR"
  if [ -f "$UNIT_PATH" ] && cmp -s "$unit_src" "$UNIT_PATH"; then
    log "单元文件已是最新：$UNIT_PATH"
  else
    log "安装单元：$unit_src → $UNIT_PATH（0644）"
    install -m 0644 "$unit_src" "$UNIT_PATH"
  fi

  # 环境文件（0640，幂等保留密钥）
  write_env_file

  # 属主（仅真实安装）
  if [ "$IS_STAGED" -eq 0 ]; then
    chown root:root "$BIN_PATH" "$UNIT_PATH" "$ENV_PATH" 2>/dev/null || true
    chown root:root "$LIB_DIR" 2>/dev/null || true
    chmod 0700 "$LIB_DIR"
    if [ "$unit_kind" = "legacy" ]; then
      if id -u nebula >/dev/null 2>&1; then
        chown -R nebula:nebula "$LIB_DIR" 2>/dev/null || true
        chown root:nebula "$ENV_DIR" "$ENV_PATH" 2>/dev/null || true
      else
        warn "未找到 nebula 系统用户；非 root 单元需要：useradd --system --home-dir /var/lib/nebula --shell /usr/sbin/nologin nebula"
      fi
    fi
  fi

  # systemd 操作
  local restart_cmd="systemctl restart nebula"
  if [ "$IS_STAGED" -eq 0 ] && [ "$SYSTEMD_OK" -eq 1 ]; then
    log "执行：systemctl daemon-reload"
    systemctl daemon-reload
    log "执行：systemctl enable nebula"
    systemctl enable nebula >/dev/null 2>&1 || systemctl enable nebula
    if [ "$OPT_NO_START" -eq 0 ]; then
      log "执行：systemctl restart nebula"
      systemctl restart nebula
    else
      log "--no-start：已启用开机自启，但未启动/重启服务（手动启动：sudo systemctl start nebula）"
    fi
  else
    log "[dry-run/stage] 将执行：systemctl daemon-reload; systemctl enable nebula$([ "$OPT_NO_START" -eq 0 ] && echo '; systemctl restart nebula' || echo '（--no-start：不启动）')"
  fi

  # 健康检查
  local probe_host="$OPT_HOST"
  case "$probe_host" in
    0.0.0.0|"") probe_host="127.0.0.1" ;;
    ::|"[::]") probe_host="[::1]" ;;
    *:*) probe_host="[$probe_host]" ;;
  esac
  local health_url="http://${probe_host}:${OPT_PORT}/api/health"
  local access_host="$OPT_HOST"
  case "$access_host" in 0.0.0.0|::|"[::]") access_host="<本机 IP>" ;; esac
  local access_url="http://${access_host}:${OPT_PORT}"

  local healthy=0
  if [ "$IS_STAGED" -eq 0 ] && [ "$SYSTEMD_OK" -eq 1 ] && [ "$OPT_NO_START" -eq 0 ]; then
    log "等待服务就绪：$health_url（最多 15 秒）"
    local i=0
    while [ "$i" -lt 15 ]; do
      if command -v curl >/dev/null 2>&1; then
        if curl -fsS --max-time 2 "$health_url" >/dev/null 2>&1; then healthy=1; break; fi
      elif command -v wget >/dev/null 2>&1; then
        if wget -q -T 2 -O /dev/null "$health_url" 2>/dev/null; then healthy=1; break; fi
      else
        # 无 curl/wget：用 bash /dev/tcp 粗探
        local hp="${probe_host//[\[\]]/}"
        if (exec 3<>"/dev/tcp/${hp}/${OPT_PORT}") 2>/dev/null; then exec 3>&- 2>/dev/null || true; healthy=1; break; fi
      fi
      sleep 1
      i=$((i + 1))
    done
    if [ "$healthy" -eq 1 ]; then
      log "服务已就绪：$health_url"
    else
      warn "15 秒内未收到 $health_url 的正常响应；请检查：journalctl -u nebula -n 50 --no-pager"
    fi
  fi

  # NEBULA Deploy AI 工具接入（默认开启；尽力而为，绝不阻断安装）
  if [ "$OPT_DEPLOY_AI" -eq 1 ]; then
    # 使用本机可达地址（probe_host 已规范化为 127.0.0.1/[::1]/实际地址）
    deploy_ai_setup "$healthy" "http://${probe_host}:${OPT_PORT}" || warn "NEBULA Deploy AI 接入步骤失败（不影响安装）"
  else
    log "已按 --no-deploy-ai 跳过 NEBULA Deploy AI 工具接入"
  fi

  echo
  log "安装完成 ✓"
  log "  访问地址：$access_url"
  log "  数据目录：$OPT_DATA_DIR（权限 0700）"
  log "  环境文件：/etc/nebula/nebula.env（CONSOLE_ENCRYPTION_KEY 已生成，请妥善备份）"
  log "  服务管理：systemctl status nebula | sudo systemctl restart nebula | journalctl -u nebula -f"
  log "  首次登录：管理员密码见 ${OPT_DATA_DIR}/initial-admin-password.txt（0600）或执行 journalctl -u nebula | grep -i '初始\\|initial'"
  if [ "$unit_kind" = "shield" ]; then
    log "  运行模式：root 完整权限（内置「安全卫士 server-shield」宿主机安全防护已启用）"
    log "  安全提示：默认仅监听 127.0.0.1；对外访问请配置 HTTPS 反代并开启登录鉴权/TOTP（docs/GO-server-shield.md）"
  else
    log "  运行模式：--unprivileged 非 root（纯远程模式；安全卫士仅只读/受限）"
  fi
  if [ "$IS_STAGED" -eq 1 ]; then
    log "  [dry-run/stage] 文件已暂存于 ${OPT_PREFIX}；未调用 systemctl，未修改宿主目录"
  fi
}

if [ "$OPT_UNINSTALL" -eq 1 ]; then
  do_uninstall
else
  do_install
fi
