#!/usr/bin/env bash
# NEBULA Deploy — 在本机配置 AI 工具（Claude Code / Codex / WorkBuddy）使用 NEBULA Deploy。
#
# 用法：
#   scripts/install-deploy-ai.sh --server URL --token ndt_... [选项]
#
# 选项：
#   --server URL           NEBULA Console 服务器地址（如 https://console.example.com）
#   --token TOKEN          NEBULA Deploy 部署令牌（ndt_ 开头；在 Console → NEBULA Deploy → 令牌 创建）
#   --admin-token TOKEN    可选：主机 API 令牌（nb_ 开头；用于 token/webhook/batch 等 Console 管理命令与 MCP 管理工具）
#   --targets LIST         目标 AI 工具，逗号分隔：claude,codex,workbuddy（默认自动探测）
#   --skill-only           只写入 Skill（SKILL.md），不写 MCP 配置（二进制可用时由 nebula install-ai 完成）
#   --mcp-only             只写 MCP 配置，不写 Skill（二进制不可用时在脚本内直接完成）
#   --binary PATH          指定 nebula 二进制（优先于 NEBULA_BIN / PATH / ./dist/bin / ./nebula）
#   --project-skill        额外把 Skill 写入当前项目 .claude/skills/（Claude Code）
#   --dry-run              只打印计划，不实际写入（不修改任何文件）
#   --skip-doctor          跳过检查 node >= 18 与配置自检
#   -h, --help             显示本帮助
#
# 行为说明：
#   1. 写入 ~/.nebula/deploy.json（0600，保留已有 defaultAppId）；环境变量
#      NEBULA_DEPLOY_SERVER / NEBULA_DEPLOY_TOKEN / NEBULA_DEPLOY_CONFIG 可覆盖。
#   2. 找到 nebula 二进制时运行 `nebula install-ai --server ... --token ... --targets ...`
#      （--dry-run 透传）；未找到二进制时由本脚本直接写入 Skill 与 MCP 配置（保留已有键，
#      修改前备份为 *.bak-nebula-deploy-<时间戳>）。
#   3. 写入位置：
#        Skill: ~/.claude/skills/nebula-deploy/SKILL.md、~/.codex/skills/nebula-deploy/SKILL.md、
#               ~/.workbuddy/skills/nebula-deploy/SKILL.md
#        MCP:   ~/.claude.json（mcpServers.nebula-deploy）、
#               ~/.codex/config.toml（[mcp_servers.nebula-deploy]）、
#               ~/.workbuddy/mcp.json（mcpServers.nebula-deploy）
#   4. MCP 入口指向 packaging/deploy/mcp/nebula-deploy-mcp.mjs（仓库内或 /opt/nebula/deploy/）。
#
# 示例：
#   scripts/install-deploy-ai.sh --server https://console.example.com --token ndt_xxx
#   scripts/install-deploy-ai.sh --server http://127.0.0.1:3000 --token ndt_xxx --targets claude --dry-run
#   scripts/install-deploy-ai.sh --skill-only --targets claude,codex
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SKILL_SRC="${NEBULA_DEPLOY_SKILL_PATH:-$REPO_ROOT/packaging/deploy/skill/nebula-deploy/SKILL.md}"
MCP_SRC="${NEBULA_DEPLOY_MCP_PATH:-$REPO_ROOT/packaging/deploy/mcp/nebula-deploy-mcp.mjs}"
if [ ! -f "$MCP_SRC" ] && [ -f "/opt/nebula/deploy/nebula-deploy-mcp.mjs" ]; then
  MCP_SRC="/opt/nebula/deploy/nebula-deploy-mcp.mjs"
fi
TS="$(date +%Y%m%d-%H%M%S)"

OPT_SERVER="${NEBULA_DEPLOY_SERVER:-}"
OPT_TOKEN="${NEBULA_DEPLOY_TOKEN:-}"
OPT_ADMIN_TOKEN="${NEBULA_DEPLOY_ADMIN_TOKEN:-}"
OPT_TARGETS=""
OPT_SKILL_ONLY=0
OPT_MCP_ONLY=0
OPT_DRY_RUN=0
OPT_BINARY="${NEBULA_BIN:-}"
OPT_PROJECT_SKILL=0
OPT_SKIP_DOCTOR=0

log()  { printf '[nebula-deploy-ai] %s\n' "$*"; }
warn() { printf '[nebula-deploy-ai] 警告: %s\n' "$*" >&2; }
die()  { local code="${2:-1}"; printf '[nebula-deploy-ai] 错误: %s\n' "$1" >&2; exit "$code"; }
usage_err() { printf '[nebula-deploy-ai] 错误: %s\n' "$1" >&2; printf '[nebula-deploy-ai] 使用 --help 查看用法\n' >&2; exit 2; }
need_val() { [ $# -ge 2 ] && [ -n "$2" ] || usage_err "选项 $1 需要一个参数"; }

usage() { sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --server)        need_val "$@"; OPT_SERVER="$2"; shift 2 ;;
    --server=*)      OPT_SERVER="${1#*=}"; shift ;;
    --token)         need_val "$@"; OPT_TOKEN="$2"; shift 2 ;;
    --token=*)       OPT_TOKEN="${1#*=}"; shift ;;
    --admin-token)   need_val "$@"; OPT_ADMIN_TOKEN="$2"; shift 2 ;;
    --admin-token=*) OPT_ADMIN_TOKEN="${1#*=}"; shift ;;
    --targets)       need_val "$@"; OPT_TARGETS="$2"; shift 2 ;;
    --targets=*)     OPT_TARGETS="${1#*=}"; shift ;;
    --skill-only)    OPT_SKILL_ONLY=1; shift ;;
    --mcp-only)      OPT_MCP_ONLY=1; shift ;;
    --dry-run)       OPT_DRY_RUN=1; shift ;;
    --binary)        need_val "$@"; OPT_BINARY="$2"; shift 2 ;;
    --binary=*)      OPT_BINARY="${1#*=}"; shift ;;
    --project-skill) OPT_PROJECT_SKILL=1; shift ;;
    --skip-doctor)   OPT_SKIP_DOCTOR=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               usage_err "未知参数：$1" ;;
  esac
done

if [ "$OPT_SKILL_ONLY" -eq 1 ] && [ "$OPT_MCP_ONLY" -eq 1 ]; then
  usage_err "--skill-only 与 --mcp-only 不能同时使用"
fi
if [ -n "$OPT_TARGETS" ]; then
  IFS=',' read -r -a _targets <<< "$OPT_TARGETS"
  _clean_targets=""
  for _t in "${_targets[@]}"; do
    _t="${_t//[[:space:]]/}"
    [ -n "$_t" ] || continue
    case "$_t" in
      claude|codex|workbuddy) ;;
      *) usage_err "--targets 只支持 claude,codex,workbuddy（未知：${_t}）" ;;
    esac
    _clean_targets="${_clean_targets:+$_clean_targets,}$_t"
  done
  [ -n "$_clean_targets" ] || usage_err "--targets 不能为空"
  OPT_TARGETS="$_clean_targets"
  unset _targets _t _clean_targets
fi

HOME_DIR="${HOME:-}"
if [ -z "$HOME_DIR" ]; then
  HOME_DIR="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
fi
[ -n "$HOME_DIR" ] || die "无法确定用户主目录（HOME 未设置）"

# 清理尾部斜杠（serverUrl 规范化）
if [ -n "$OPT_SERVER" ]; then
  OPT_SERVER="${OPT_SERVER%/}"
  case "$OPT_SERVER" in
    http://*|https://*) ;;
    *) usage_err "--server 必须是 http:// 或 https:// 开头的地址（实际：$OPT_SERVER）" ;;
  esac
fi
if [ -n "$OPT_TOKEN" ]; then
  case "$OPT_TOKEN" in
    ndt_*) ;;
    *) warn "令牌不以 ndt_ 开头，请确认是从 NEBULA Console → NEBULA Deploy → 令牌 复制的部署令牌" ;;
  esac
fi

# config path（与 CLI / 本地 MCP 一致）
DEPLOY_CONFIG="${NEBULA_DEPLOY_CONFIG:-$HOME_DIR/.nebula/deploy.json}"

# 若未传 --server/--token，尝试从已有配置读取（使其可直接用于重新写入 Skill/MCP）
if [ -z "$OPT_SERVER" ] || [ -z "$OPT_TOKEN" ]; then
  if [ -f "$DEPLOY_CONFIG" ]; then
    _line=""
    if command -v python3 >/dev/null 2>&1; then
      _line="$(python3 - "$DEPLOY_CONFIG" <<'PY' 2>/dev/null || true
import json,sys
try:
    d=json.load(open(sys.argv[1]))
    print(str(d.get("serverUrl","")).strip()+"\t"+str(d.get("token","")).strip())
except Exception:
    pass
PY
)"
      IFS=$'\t' read -r _cfg_server _cfg_token <<< "$_line" || true
    else
      _cfg_server="$(sed -n 's/.*"serverUrl"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DEPLOY_CONFIG" | head -n 1)"
      _cfg_token="$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DEPLOY_CONFIG" | head -n 1)"
    fi
    if [ -z "$OPT_SERVER" ] && [ -n "${_cfg_server:-}" ]; then OPT_SERVER="${_cfg_server%/}"; fi
    if [ -z "$OPT_TOKEN" ] && [ -n "${_cfg_token:-}" ]; then OPT_TOKEN="${_cfg_token}"; fi
    unset _line _cfg_server _cfg_token
  fi
  if [ -z "$OPT_ADMIN_TOKEN" ] && [ -f "$DEPLOY_CONFIG" ]; then
    if command -v python3 >/dev/null 2>&1; then
      OPT_ADMIN_TOKEN="$(python3 - "$DEPLOY_CONFIG" <<'PYADMIN' 2>/dev/null || true
import json,sys
try:
    d=json.load(open(sys.argv[1]))
    print(str(d.get("adminToken","")).strip())
except Exception:
    pass
PYADMIN
)"
    fi
  fi
fi

if [ -z "$OPT_SERVER" ] && [ -z "$OPT_TOKEN" ]; then
  die "缺少 --server 与 --token：请提供 --server URL --token ndt_...（在 Console → NEBULA Deploy → 令牌 创建）" 2
fi
if [ -z "$OPT_SERVER" ] || [ -z "$OPT_TOKEN" ]; then
  die "缺少 --server 或 --token（两者都需要，或先运行 nebula login）" 2
fi
if [ -n "$OPT_ADMIN_TOKEN" ]; then
  case "$OPT_ADMIN_TOKEN" in
    nb_*) ;;
    *) warn "管理员令牌通常以 nb_ 开头（NEBULA Console → API 令牌 创建），请确认" ;;
  esac
fi

# ---------- 查找 nebula 二进制 ----------
nebula_supports_install_ai() {
  # 检查二进制是否是包含 Deploy CLI 的版本（旧版 nebula 不识别 install-ai，
  # 会把它当服务器启动参数而阻塞等待）。
  local bin="$1" out
  [ -x "$bin" ] || return 1
  # 先做快速字符串检查，避免把旧版二进制当服务器启动（它会阻塞等待）。
  if command -v grep >/dev/null 2>&1 && ! grep -aq "install-ai" "$bin" 2>/dev/null; then
    return 1
  fi
  if command -v timeout >/dev/null 2>&1; then
    out="$(timeout 3 "$bin" install-ai --help 2>&1 </dev/null)" || true
  else
    out="$("$bin" install-ai --help 2>&1 </dev/null)" || true
  fi
  case "$out" in
    *"install-ai"*|*"写入 Skill"*|*"AI 工具"*) return 0 ;;
    *) return 1 ;;
  esac
}

find_nebula_bin() {
  if [ -n "$OPT_BINARY" ]; then
    if [ ! -f "$OPT_BINARY" ]; then
      warn "指定的 --binary 不存在：$OPT_BINARY"
      return 1
    fi
    if [ ! -x "$OPT_BINARY" ]; then
      warn "指定的 --binary 不可执行：$OPT_BINARY"
      return 1
    fi
    if ! nebula_supports_install_ai "$OPT_BINARY"; then
      warn "指定的 nebula 二进制不支持 install-ai 子命令：$OPT_BINARY（将改用脚本内置写入）"
      return 1
    fi
    printf '%s\n' "$OPT_BINARY"
    return 0
  fi
  local c m arch
  if c="$(command -v nebula 2>/dev/null)" && [ -n "$c" ]; then
    if nebula_supports_install_ai "$c"; then printf '%s\n' "$c"; return 0; fi
    warn "PATH 中的 nebula 不支持 install-ai 子命令（版本较旧？）：$c，继续查找其它候选"
  fi
  m="$(uname -m 2>/dev/null || echo unknown)"
  case "$m" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l|armhf) arch="arm" ;;
    *) arch="$m" ;;
  esac
  for c in \
    "$PWD/dist/bin/nebula-linux-${arch}" \
    "$REPO_ROOT/dist/bin/nebula-linux-${arch}" \
    "$PWD/nebula" \
    "$REPO_ROOT/nebula" \
    "/opt/nebula/bin/nebula"; do
    if [ -f "$c" ] && [ -x "$c" ] && nebula_supports_install_ai "$c"; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

# ---------- 目标解析 ----------
normalize_targets() {
  local raw="$1" t out=""
  local has_claude=0 has_codex=0 has_workbuddy=0
  if [ -n "$raw" ]; then
    IFS=',' read -r -a _arr <<< "$raw"
    for t in "${_arr[@]}"; do
      [ -n "$out" ] && out="$out,"
      out="$out$t"
    done
    printf '%s\n' "$out"
    return 0
  fi
  [ -d "$HOME_DIR/.claude" ] && has_claude=1
  [ -d "$HOME_DIR/.codex" ] && has_codex=1
  if [ -d "$HOME_DIR/.workbuddy" ] || [ -d "$HOME_DIR/.config/workbuddy" ]; then has_workbuddy=1; fi
  command -v claude >/dev/null 2>&1 && has_claude=1
  command -v codex >/dev/null 2>&1 && has_codex=1
  command -v workbuddy >/dev/null 2>&1 && has_workbuddy=1
  [ "$has_claude" -eq 1 ] && out="${out:+$out,}claude"
  [ "$has_codex" -eq 1 ] && out="${out:+$out,}codex"
  [ "$has_workbuddy" -eq 1 ] && out="${out:+$out,}workbuddy"
  if [ -z "$out" ]; then
    printf '%s\n' "claude"
  fi
}

TARGETS="$(normalize_targets "$OPT_TARGETS")"

# ---------- doctor：node >= 18 检查 ----------
check_node() {
  if ! command -v node >/dev/null 2>&1; then
    warn "未检测到 node：本地 MCP 服务器需要 Node.js >= 18（AI 工具仍可使用 nebula CLI / Skill）"
    return 1
  fi
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  case "$major" in ''|*[!0-9]*) major=0 ;; esac
  if [ "$major" -lt 18 ]; then
    warn "检测到 Node.js $(node --version 2>/dev/null || echo unknown)，本地 MCP 服务器需要 >= 18，请升级 Node.js"
    return 1
  fi
  log "node 检查通过：$(node --version 2>/dev/null)"
  return 0
}

if [ "$OPT_SKIP_DOCTOR" -eq 0 ]; then
  check_node || true
fi

# ---------- 写入 ~/.nebula/deploy.json（0600）----------
write_deploy_config() {
  local cfg="$DEPLOY_CONFIG"
  if [ "$OPT_DRY_RUN" -eq 1 ]; then
    log "[dry-run] 将写入本地配置：$cfg（0600，serverUrl=$OPT_SERVER）"
    return 0
  fi
  mkdir -p "$(dirname "$cfg")"
  chmod 0700 "$(dirname "$cfg")" 2>/dev/null || true
  if [ -f "$cfg" ]; then
    cp -p "$cfg" "${cfg}.bak-nebula-deploy-${TS}" 2>/dev/null || true
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$cfg" "$OPT_SERVER" "$OPT_TOKEN" "$OPT_ADMIN_TOKEN" <<'PY'
import json, os, sys, tempfile
path, server, token = sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3]
admin = sys.argv[4] if len(sys.argv) > 4 else ""
doc = {}
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if raw:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                doc = parsed
    except Exception:
        doc = {}
doc["version"] = 1
doc["serverUrl"] = server
doc["token"] = token
if admin:
    doc["adminToken"] = admin
elif "adminToken" in doc and not isinstance(doc["adminToken"], str):
    doc.pop("adminToken", None)
if "defaultAppId" in doc and not isinstance(doc["defaultAppId"], str):
    doc.pop("defaultAppId", None)
d = os.path.dirname(path) or "."
os.makedirs(d, mode=0o700, exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=".deploy.json.", dir=d)
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
os.chmod(path, 0o600)
PY
  else
    local default_app="" tmp
    if [ -f "$cfg" ]; then
      default_app="$(sed -n 's/.*"defaultAppId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$cfg" | head -n 1)"
    fi
    tmp="$(mktemp)"
    if [ -n "$default_app" ]; then
      printf '{\n  "version": 1,\n  "serverUrl": "%s",\n  "token": "%s",\n  "defaultAppId": "%s"\n}\n' \
        "$OPT_SERVER" "$OPT_TOKEN" "$default_app" > "$tmp"
    else
      printf '{\n  "version": 1,\n  "serverUrl": "%s",\n  "token": "%s"\n}\n' \
        "$OPT_SERVER" "$OPT_TOKEN" > "$tmp"
    fi
    chmod 0600 "$tmp"
    mv "$tmp" "$cfg"
  fi
  chmod 0600 "$cfg" 2>/dev/null || true
  log "已写入本地配置：$cfg（0600）"
}

# ---------- 兜底实现（二进制不可用时由 bash 直接写入）----------
skill_dest_path() {
  case "$1" in
    claude)    printf '%s\n' "$HOME_DIR/.claude/skills/nebula-deploy/SKILL.md" ;;
    codex)     printf '%s\n' "$HOME_DIR/.codex/skills/nebula-deploy/SKILL.md" ;;
    workbuddy) printf '%s\n' "$HOME_DIR/.workbuddy/skills/nebula-deploy/SKILL.md" ;;
  esac
}

backup_file() {
  # $1 = 文件路径；存在时备份为 *.bak-nebula-deploy-<ts>
  local f="$1"
  if [ -f "$f" ]; then
    cp -p "$f" "${f}.bak-nebula-deploy-${TS}" 2>/dev/null || warn "备份失败：$f -> ${f}.bak-nebula-deploy-${TS}"
  fi
}

write_one_file() {
  # $1=目标 $2=动作(created|updated|would-write) $3=路径 $4=源文件 $5=权限
  local target="$1" action="$2" dest="$3" src="$4" mode="$5"
  if [ "$OPT_DRY_RUN" -eq 1 ]; then
    log "[dry-run] [$action] $target → $dest"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  backup_file "$dest"
  cp "$src" "$dest"
  chmod "$mode" "$dest" 2>/dev/null || true
  log "[$action] $target → $dest"
}

file_action() {
  if [ -f "$1" ]; then printf '%s\n' "updated"; else printf '%s\n' "created"; fi
}

write_skill_fallback() {
  local t dest
  for t in $(printf '%s' "$TARGETS" | tr ',' ' '); do
    dest="$(skill_dest_path "$t")"
    [ -n "$dest" ] || continue
    write_one_file "$t" "$(file_action "$dest")" "$dest" "$SKILL_SRC" 0644
  done
}

merge_json_mcp() {
  # $1 = 配置文件路径；合并 {"mcpServers":{"nebula-deploy":{command,args,env}}}，保留已有键
  # 需要 python3；不是合法 JSON 时返回非 0 且不修改原文件
  python3 - "$1" "$MCP_SRC" "$OPT_SERVER" "$OPT_TOKEN" <<'PY'
import json, os, sys
path, mcp, server, token = sys.argv[1], sys.argv[2], sys.argv[3].rstrip("/"), sys.argv[4]
doc = {}
if os.path.exists(path):
    try:
        raw = open(path, "r", encoding="utf-8").read().strip()
        if raw:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("顶层不是 JSON 对象")
            doc = parsed
    except Exception as e:
        sys.stderr.write(f"错误：{path} 不是合法 JSON，未修改（{e}）\n")
        sys.exit(3)
servers = doc.get("mcpServers")
if not isinstance(servers, dict):
    servers = {}
servers["nebula-deploy"] = {
    "command": "node",
    "args": [mcp],
    "env": {"NEBULA_DEPLOY_SERVER": server, "NEBULA_DEPLOY_TOKEN": token},
}
doc["mcpServers"] = servers
d = os.path.dirname(path) or "."
os.makedirs(d, exist_ok=True)
tmp = path + ".tmp-nebula-deploy"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(doc, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
}

write_mcp_fallback() {
  local t cfg action
  for t in $(printf '%s' "$TARGETS" | tr ',' ' '); do
    case "$t" in
      claude)
        cfg="$HOME_DIR/.claude.json"
        action="$(file_action "$cfg")"
        if [ "$OPT_DRY_RUN" -eq 1 ]; then
          log "[dry-run] [$action] claude → $cfg（mcpServers.nebula-deploy，command=node，args=[$MCP_SRC]）"
          continue
        fi
        backup_file "$cfg"
        if command -v python3 >/dev/null 2>&1; then
          if merge_json_mcp "$cfg"; then
            log "[$action] claude → $cfg（mcpServers.nebula-deploy）"
          else
            warn "合并 Claude Code MCP 配置失败（$cfg 不是合法 JSON？已保留备份）；未修改原文件"
          fi
        else
          warn "未找到 python3，无法安全合并 Claude Code 的 JSON 配置：$cfg；请安装 python3 或使用 nebula 二进制执行 install-ai"
        fi
        ;;
      workbuddy)
        cfg="$HOME_DIR/.workbuddy/mcp.json"
        action="$(file_action "$cfg")"
        if [ "$OPT_DRY_RUN" -eq 1 ]; then
          log "[dry-run] [$action] workbuddy → $cfg（mcpServers.nebula-deploy，command=node，args=[$MCP_SRC]）"
          continue
        fi
        backup_file "$cfg"
        if command -v python3 >/dev/null 2>&1; then
          if merge_json_mcp "$cfg"; then
            log "[$action] workbuddy → $cfg（mcpServers.nebula-deploy）"
          else
            warn "合并 WorkBuddy MCP 配置失败（$cfg 不是合法 JSON？已保留备份）；未修改原文件"
          fi
        else
          warn "未找到 python3，无法安全合并 WorkBuddy 的 JSON 配置：$cfg；请安装 python3 或使用 nebula 二进制执行 install-ai"
        fi
        ;;
      codex)
        cfg="$HOME_DIR/.codex/config.toml"
        action="$(file_action "$cfg")"
        if [ "$OPT_DRY_RUN" -eq 1 ]; then
          log "[dry-run] [$action] codex → $cfg（[mcp_servers.nebula-deploy]，command=node，args=[$MCP_SRC]）"
          continue
        fi
        backup_file "$cfg"
        mkdir -p "$(dirname "$cfg")"
        local tmp section
        tmp="$(mktemp)"
        section="$(cat <<EOF
[mcp_servers.nebula-deploy]
command = "node"
args = ["$MCP_SRC"]

[mcp_servers.nebula-deploy.env]
NEBULA_DEPLOY_SERVER = "$OPT_SERVER"
NEBULA_DEPLOY_TOKEN = "$OPT_TOKEN"
EOF
)"
        if [ -f "$cfg" ]; then
          # 删除已有的 [mcp_servers.nebula-deploy] / [mcp_servers.nebula-deploy.env] 段，保留其它内容
          awk '
            /^[[:space:]]*\[mcp_servers\.nebula-deploy(\.[^]]*)?\][[:space:]]*$/ { skip=1; next }
            /^[[:space:]]*\[/ { skip=0 }
            !skip { print }
          ' "$cfg" > "$tmp"
          # 去掉文件末尾多余空行（保留表内空行）
          awk 'NF { last=NR } { lines[NR]=$0 } END { for (i=1;i<=last;i++) print lines[i] }' "$tmp" > "${tmp}.trim"
          mv "${tmp}.trim" "$tmp"
        fi
        if [ -s "$tmp" ]; then
          printf '\n' >> "$tmp"
        fi
        printf '%s\n' "$section" >> "$tmp"
        chmod 0600 "$tmp"
        mv "$tmp" "$cfg"
        log "[$action] codex → $cfg（[mcp_servers.nebula-deploy]）"
        ;;
    esac
  done
}

fallback_install() {
  log "未找到 nebula 二进制，改用脚本内置写入（目标：$TARGETS）"
  if [ ! -f "$SKILL_SRC" ]; then
    if [ "$OPT_MCP_ONLY" -eq 1 ]; then
      : # mcp-only 不需要 Skill 源文件
    else
      warn "未找到 Skill 源文件：$SKILL_SRC（跳过 Skill 写入）；可设置 NEBULA_DEPLOY_SKILL_PATH 指定路径"
    fi
  fi
  if [ ! -f "$MCP_SRC" ]; then
    warn "未找到 MCP 脚本：$MCP_SRC（MCP 配置仍会引用该路径，请确认文件存在或设置 NEBULA_DEPLOY_MCP_PATH）"
  fi
  if [ "$OPT_MCP_ONLY" -eq 0 ] && [ -f "$SKILL_SRC" ]; then
    write_skill_fallback
  fi
  if [ "$OPT_SKILL_ONLY" -eq 0 ]; then
    if [ "$OPT_DRY_RUN" -eq 1 ]; then
      log "[dry-run] 将合并 MCP 配置（保留已有键，修改前备份 *.bak-nebula-deploy-${TS}）"
    fi
    write_mcp_fallback
  fi
}

# ---------- 主流程 ----------
log "NEBULA Deploy AI 工具配置"
log "  服务器：$OPT_SERVER"
log "  目标工具：$TARGETS"
log "  MCP 脚本：$MCP_SRC"
log "  Skill 源：$SKILL_SRC"
[ "$OPT_DRY_RUN" -eq 1 ] && log "  （--dry-run：不会修改任何文件）"

write_deploy_config

NEBULA_BIN_PATH="$(find_nebula_bin || true)"
if [ -n "$NEBULA_BIN_PATH" ]; then
  log "使用 nebula 二进制：$NEBULA_BIN_PATH"
  ai_args=(install-ai --server "$OPT_SERVER" --token "$OPT_TOKEN" --targets "$TARGETS")
  [ "$OPT_DRY_RUN" -eq 1 ] && ai_args+=(--dry-run)
  [ "$OPT_PROJECT_SKILL" -eq 1 ] && ai_args+=(--project-skill)
  [ -n "$OPT_ADMIN_TOKEN" ] && ai_args+=(--admin-token "$OPT_ADMIN_TOKEN")
  if [ "$OPT_SKILL_ONLY" -eq 1 ] || [ "$OPT_MCP_ONLY" -eq 1 ]; then
    # nebula install-ai 不支持 skill-only / mcp-only，改用脚本内置写入
    if [ "$OPT_SKILL_ONLY" -eq 1 ]; then
      log "脚本内置写入模式：仅 Skill（不写 MCP 配置）"
    else
      log "脚本内置写入模式：仅 MCP 配置（不写 Skill）"
    fi
    fallback_install
  else
    set +e
    HOME="$HOME_DIR" NEBULA_DEPLOY_SERVER="$OPT_SERVER" NEBULA_DEPLOY_TOKEN="$OPT_TOKEN" \
      NEBULA_DEPLOY_MCP_PATH="$MCP_SRC" NEBULA_DEPLOY_ADMIN_TOKEN="$OPT_ADMIN_TOKEN" "$NEBULA_BIN_PATH" "${ai_args[@]}"
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      warn "nebula install-ai 失败（退出码 $rc），改用脚本内置写入兜底"
      fallback_install
    fi
  fi
else
  fallback_install
fi

if [ "$OPT_DRY_RUN" -eq 0 ] && [ "$OPT_SKIP_DOCTOR" -eq 0 ] && [ -f "$MCP_SRC" ] && command -v node >/dev/null 2>&1; then
  log "自检本地 MCP（node nebula-deploy-mcp.mjs --check）..."
  set +e
  HOME="$HOME_DIR" NEBULA_DEPLOY_CONFIG="$DEPLOY_CONFIG" NEBULA_DEPLOY_SERVER="$OPT_SERVER" NEBULA_DEPLOY_TOKEN="$OPT_TOKEN" \
    node "$MCP_SRC" --check
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    log "本地 MCP 自检通过 ✓"
  else
    warn "本地 MCP 自检未通过（退出码 $rc）：请检查服务器地址 / 令牌 / 网络；配置已写入，修复后可重新运行本脚本"
  fi
fi

log "完成 ✓"
if [ "$OPT_DRY_RUN" -eq 1 ]; then
  log "（--dry-run：未实际写入；去掉该参数后重新运行即可生效）"
else
  log "现在可以在 Claude Code / Codex / WorkBuddy 里直接说「帮我把这个项目发布上线」"
  if [ "$OPT_SKILL_ONLY" -eq 1 ]; then
    log "提示：令牌明文已写入 $DEPLOY_CONFIG（0600），请勿提交到版本库"
  else
    log "提示：令牌明文已写入 $DEPLOY_CONFIG（0600）与各工具 MCP 配置（0600），请勿提交到版本库"
  fi
fi
