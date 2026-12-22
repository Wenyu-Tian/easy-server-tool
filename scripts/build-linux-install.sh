#!/usr/bin/env bash
# NEBULA Console — Linux server install package builder (with server-shield)
#
# 产出（dist/desktop/）：
#   nebula-console_<ver>_linux_<arch>.tar.gz   便携包：nebula-console/{nebula,install.sh,nebula.service,nebula.env.example,README.txt}
#   nebula-console_<ver>_linux_<arch>.deb      Debian/Ubuntu 包：/opt/nebula/bin/nebula、/lib/systemd/system/nebula.service
#                                              （完整权限 root 单元，安全卫士可用）、/etc/nebula/nebula.env.example；
#                                              postinst 创建 /var/lib/nebula 并 enable --now，prerm 停止服务，postrm 清理
# 同时编译到 dist/bin/nebula-linux-<arch>（CGO_ENABLED=0，内嵌 Web UI）。
#
# 用法：
#   scripts/build-linux-install.sh [--version X.Y.Z] [--arch "amd64 arm64"] [--arch=amd64] [--skip-web]
#
# 选项：
#   --version VER   版本号（默认 package.json version）
#   --arch ARCH     目标架构（amd64 / arm64；默认 "amd64 arm64"）
#   --skip-web      跳过 npm run build:web（要求 cmd/nebula/webui_dist/index.html 已存在）
#   -h, --help      显示帮助
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SKIP_WEB=0
VERSION=""
ARCHES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-web) SKIP_WEB=1; shift ;;
    --version)  VERSION="${2:?--version 需要参数}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --arch)     ARCHES="${2:?--arch 需要参数}"; shift 2 ;;
    --arch=*)   ARCHES="${1#*=}"; shift ;;
    -h|--help)  sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$VERSION" ]; then
  VERSION="$(node -e 'try{console.log(require("./package.json").version||"0.0.1")}catch(e){console.log("0.0.1")}' 2>/dev/null || echo 0.0.1)"
fi
if [ -z "$ARCHES" ]; then
  ARCHES="amd64 arm64"
fi
# 兼容逗号分隔
ARCHES="$(echo "$ARCHES" | tr ',' ' ')"

UNIT_FILE="$ROOT/deploy/systemd/nebula-shield.service"
ENV_EXAMPLE="$ROOT/deploy/systemd/nebula.env.example"
INSTALL_SH="$ROOT/scripts/install-linux.sh"
DEPLOY_MCP="$ROOT/packaging/deploy/mcp/nebula-deploy-mcp.mjs"
DEPLOY_SKILL="$ROOT/packaging/deploy/skill/nebula-deploy/SKILL.md"
BIN_DIR="$ROOT/dist/bin"
OUT_DIR="$ROOT/dist/desktop"
mkdir -p "$BIN_DIR" "$OUT_DIR"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '    警告: %s\n' "$*" >&2; }

log "NEBULA Console Linux 安装包构建 — version $VERSION, arches: $ARCHES"

# ---------- 0. 前置检查 ----------
for f in "$UNIT_FILE" "$ENV_EXAMPLE" "$INSTALL_SH"; do
  [ -f "$f" ] || { echo "缺少必需文件: $f" >&2; exit 1; }
done
command -v go >/dev/null 2>&1 || { echo "未找到 go（需要 Go 1.27+）" >&2; exit 1; }

# ---------- 1. Web UI ----------
if [ "$SKIP_WEB" -eq 0 ]; then
  log "构建前端（npm run build:web）"
  if [ -f package.json ] && node -e 'const s=require("./package.json").scripts||{}; process.exit(s["build:web"]?0:1)' 2>/dev/null; then
    if [ ! -d node_modules ] && [ ! -L node_modules ]; then
      echo "未找到 node_modules，请先执行 npm ci（或使用 --skip-web 复用已有 cmd/nebula/webui_dist/index.html）" >&2
      exit 1
    fi
    npm run build:web
  elif [ -f dist/web/index.html ]; then
    echo "    package.json 无 build:web 脚本，沿用已有 dist/web"
    node scripts/sync-webui.mjs || true
  else
    echo "无法构建前端：package.json 缺少 build:web 且 dist/web 不存在" >&2
    exit 1
  fi
else
  log "跳过前端构建（--skip-web）"
  if [ -f scripts/sync-webui.mjs ] && [ -f dist/web/index.html ]; then
    node scripts/sync-webui.mjs || true
  fi
fi
[ -f cmd/nebula/webui_dist/placeholder.txt ] || echo "placeholder" > cmd/nebula/webui_dist/placeholder.txt
if [ ! -f cmd/nebula/webui_dist/index.html ]; then
  if [ "$SKIP_WEB" -eq 1 ]; then
    warn "cmd/nebula/webui_dist/index.html 不存在：将构建不含前端资源的服务端二进制（运行时需 NEBULA_WEB_DIR=dist/web）"
  else
    echo "前端产物缺失：cmd/nebula/webui_dist/index.html 不存在" >&2
    exit 1
  fi
fi

# ---------- 2. Go 构建 + 打包 ----------
deb_arch() { case "$1" in amd64) echo amd64 ;; arm64) echo arm64 ;; 386) echo i386 ;; *) echo "$1" ;; esac; }

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/nebula-linux-install-XXXXXX")"
trap 'rm -rf "$TMP_WORK"' EXIT

for arch in $ARCHES; do
  case "$arch" in
    amd64|arm64) ;;
    *) echo "不支持的架构: $arch（支持 amd64 / arm64）" >&2; exit 2 ;;
  esac
  log "构建 linux/$arch"
  out_bin="$BIN_DIR/nebula-linux-$arch"
  echo "    CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -o $out_bin ./cmd/nebula"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X main.version=$VERSION" -o "$out_bin" ./cmd/nebula
  chmod 0755 "$out_bin"
  [ -s "$out_bin" ] || { echo "构建产物为空: $out_bin" >&2; exit 1; }

  work="$TMP_WORK/$arch"
  rm -rf "$work"; mkdir -p "$work"

  # ---- tar.gz 便携包 ----
  pkg="$work/tar/nebula-console"
  mkdir -p "$pkg"
  cp "$out_bin" "$pkg/nebula"; chmod 0755 "$pkg/nebula"
  cp "$INSTALL_SH" "$pkg/install.sh"; chmod 0755 "$pkg/install.sh"
  cp "$UNIT_FILE" "$pkg/nebula.service"; chmod 0644 "$pkg/nebula.service"
  cp "$ENV_EXAMPLE" "$pkg/nebula.env.example"; chmod 0644 "$pkg/nebula.env.example"
  if [ -f "$DEPLOY_MCP" ]; then
    mkdir -p "$pkg/deploy"
    cp "$DEPLOY_MCP" "$pkg/deploy/nebula-deploy-mcp.mjs"; chmod 0755 "$pkg/deploy/nebula-deploy-mcp.mjs"
  fi
  if [ -f "$DEPLOY_SKILL" ]; then
    mkdir -p "$pkg/deploy/skill/nebula-deploy"
    cp "$DEPLOY_SKILL" "$pkg/deploy/skill/nebula-deploy/SKILL.md"; chmod 0644 "$pkg/deploy/skill/nebula-deploy/SKILL.md"
  fi
  cat > "$pkg/README.txt" <<EOF
NEBULA Console ${VERSION} (linux/${arch}) — 服务器一键安装包（含安全卫士 server-shield）
================================================================================

本目录包含：
  nebula                  核心服务二进制（单文件：Go + 内嵌 Web UI + SQLite；无需 Node.js）
  install.sh              一键安装/升级/卸载脚本（自动安装为 systemd 服务）
  nebula.service          完整权限 systemd 单元（User=root；内置「安全卫士」宿主机安全防护可用）
  nebula.env.example      环境变量示例（CONSOLE_ENCRYPTION_KEY 等）
  deploy/                 NEBULA Deploy 本地侧资料（MCP 脚本 + AI Skill），安装后位于 /opt/nebula/deploy/

安装（需 root / sudo）：
  sudo ./install.sh --binary ./nebula --port 3000
  # 或由 install.sh 自动查找同目录 nebula：
  sudo ./install.sh
  # 非 root 纯远程模式（安全卫士只读/受限）：
  sudo ./install.sh --unprivileged --binary ./nebula
  # 仅预览（不触碰宿主目录、不调用 systemctl）：
  ./install.sh --dry-run --prefix /tmp/nebula-stage --binary ./nebula

安装后：
  访问地址：http://127.0.0.1:3000（默认仅回环监听；对外请配 HTTPS 反代）
  首次登录：管理员密码见 /var/lib/nebula/initial-admin-password.txt 或 journalctl -u nebula
  服务管理：systemctl status nebula | sudo systemctl restart nebula | journalctl -u nebula -f
  数据目录：/var/lib/nebula（0700）；配置：/etc/nebula/nebula.env（0640）

卸载：
  sudo ./install.sh --uninstall            # 保留数据与配置
  sudo ./install.sh --uninstall --purge    # 同时删除 /var/lib/nebula 与 /etc/nebula（不可恢复）

安全提示：
  完整权限单元以 root 运行，可读写 /etc/ssh、/etc/nginx、/etc/php、/etc/sysctl.d、
  /etc/pam.d 等宿主机配置。请勿将面板直接暴露公网；务必保持登录鉴权 + TOTP + HTTPS 反代。
  详见 docs/GO-server-shield.md 与 docs/DEPLOYMENT.md。

从源码构建：scripts/build-linux-install.sh
EOF
  tar_out="$OUT_DIR/nebula-console_${VERSION}_linux_${arch}.tar.gz"
  tar -C "$work/tar" -czf "$tar_out" nebula-console
  echo "    -> $(basename "$tar_out")"

  # ---- .deb ----
  if command -v dpkg-deb >/dev/null 2>&1; then
    stage="$work/debroot"
    mkdir -p "$stage/DEBIAN" \
             "$stage/opt/nebula/bin" \
             "$stage/lib/systemd/system" \
             "$stage/etc/nebula" \
             "$stage/usr/share/doc/nebula-console"
    cp "$out_bin" "$stage/opt/nebula/bin/nebula"; chmod 0755 "$stage/opt/nebula/bin/nebula"
    cp "$UNIT_FILE" "$stage/lib/systemd/system/nebula.service"; chmod 0644 "$stage/lib/systemd/system/nebula.service"
    cp "$INSTALL_SH" "$stage/opt/nebula/install-linux.sh"; chmod 0755 "$stage/opt/nebula/install-linux.sh"
    cp "$ENV_EXAMPLE" "$stage/etc/nebula/nebula.env.example"; chmod 0640 "$stage/etc/nebula/nebula.env.example"
    cp "$pkg/README.txt" "$stage/usr/share/doc/nebula-console/README.txt"; chmod 0644 "$stage/usr/share/doc/nebula-console/README.txt"
    if [ -d "$pkg/deploy" ]; then
      mkdir -p "$stage/opt/nebula/deploy"
      cp -R "$pkg/deploy/." "$stage/opt/nebula/deploy/"
      find "$stage/opt/nebula/deploy" -type f -exec chmod 0644 {} \; 2>/dev/null || true
      [ -f "$stage/opt/nebula/deploy/nebula-deploy-mcp.mjs" ] && chmod 0755 "$stage/opt/nebula/deploy/nebula-deploy-mcp.mjs"
    fi

    cat > "$stage/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
# NEBULA Console postinst — 首次安装 / 升级后执行
if [ "$1" = "configure" ]; then
  # 数据目录（root 0700）；source 的旧文件保留不动
  mkdir -p /var/lib/nebula
  chmod 0700 /var/lib/nebula
  chown root:root /var/lib/nebula 2>/dev/null || true

  # 环境文件：只在不存在时从示例复制（保留已有 CONSOLE_ENCRYPTION_KEY 与配置）
  if [ ! -f /etc/nebula/nebula.env ]; then
    mkdir -p /etc/nebula
    cp /etc/nebula/nebula.env.example /etc/nebula/nebula.env
    chmod 0640 /etc/nebula/nebula.env
    # 自动生成凭据加密主密钥
    key=""
    if command -v openssl >/dev/null 2>&1; then
      key="$(openssl rand -hex 32 2>/dev/null || true)"
    fi
    if [ -z "$key" ] && [ -r /dev/urandom ]; then
      key="$(od -An -N32 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || true)"
    fi
    if [ -n "$key" ]; then
      if grep -q '^CONSOLE_ENCRYPTION_KEY=' /etc/nebula/nebula.env; then
        sed -i "s|^CONSOLE_ENCRYPTION_KEY=.*|CONSOLE_ENCRYPTION_KEY=${key}|" /etc/nebula/nebula.env
      else
        printf 'CONSOLE_ENCRYPTION_KEY=%s\n' "$key" >> /etc/nebula/nebula.env
      fi
    fi
  fi

  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || true
    systemctl enable --now nebula || systemctl restart nebula || true
  fi
  echo "NEBULA Console 已安装：http://127.0.0.1:3000（首次登录密码见 /var/lib/nebula/initial-admin-password.txt 或 journalctl -u nebula）"
fi
exit 0
POSTINST

    cat > "$stage/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "deconfigure" ] || [ "$1" = "upgrade" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop nebula 2>/dev/null || true
    if [ "$1" = "remove" ] || [ "$1" = "deconfigure" ]; then
      systemctl disable nebula 2>/dev/null || true
    fi
  fi
fi
exit 0
PRERM

    cat > "$stage/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  if [ "$1" = "purge" ]; then
    # 仅在显式 purge 时删除数据与配置（含 CONSOLE_ENCRYPTION_KEY）
    rm -rf /var/lib/nebula /etc/nebula /opt/nebula
  else
    rm -rf /opt/nebula
  fi
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed nebula 2>/dev/null || true
  fi
fi
exit 0
POSTRM
    chmod 0755 "$stage/DEBIAN/postinst" "$stage/DEBIAN/prerm" "$stage/DEBIAN/postrm"

    installed_kb="$(du -sk "$stage" | cut -f1)"
    cat > "$stage/DEBIAN/control" <<EOF
Package: nebula-console
Version: ${VERSION}
Section: admin
Priority: optional
Architecture: $(deb_arch "$arch")
Maintainer: NEBULA Console <noreply@nebula-console.local>
Installed-Size: ${installed_kb}
Depends: libc6
Recommends: curl, openssl
Homepage: https://github.com/nebula-console/nebula
Description: NEBULA Console - server-hosted security center & ops console (server-shield)
 NEBULA Console installed as a Linux host service: Go binary with embedded web UI
 and SQLite, plus the built-in "server-shield" (安全卫士) plugin that manages the
 host itself (firewall, SSH, web/PHP security, hardening, intrusion defense and
 scan detection). Installs a full-privilege systemd unit (nebula.service) under
 /lib/systemd/system, data in /var/lib/nebula (0700) and config in
 /etc/nebula/nebula.env (0640). Defaults to listening on 127.0.0.1:3000.
EOF
    chmod 0644 "$stage/DEBIAN/control"

    deb_out="$OUT_DIR/nebula-console_${VERSION}_linux_${arch}.deb"
    if command -v fakeroot >/dev/null 2>&1; then
      fakeroot dpkg-deb --build "$stage" "$deb_out" >/dev/null
    else
      dpkg-deb --build "$stage" "$deb_out" >/dev/null
    fi
    echo "    -> $(basename "$deb_out")"
  else
    warn "跳过 .deb（$arch）: 未找到 dpkg-deb"
  fi
done

log "完成。产物："
ls -lh "$OUT_DIR"/nebula-console_"${VERSION}"_* 2>/dev/null | sed 's/^/    /' || true
echo "    binaries: $BIN_DIR"
