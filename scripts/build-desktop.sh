#!/usr/bin/env bash
# NEBULA Console — desktop & cross-platform packaging build script
#
# Usage:
#   scripts/build-desktop.sh [--skip-web] [--no-webview] [--version X.Y.Z] [--arches "amd64 arm64"]
#
# Steps:
#   1. Build the Vite web UI (npm run build:web, auto-detected) and sync it into
#      cmd/nebula/webui_dist and cmd/nebula-desktop/webui_dist (placeholders kept).
#   2. Cross-compile pure-Go (CGO_ENABLED=0) binaries for linux / windows / darwin:
#        dist/bin/nebula-<os>-<arch>[.exe]           core server (embedded UI + SQLite)
#        dist/bin/nebula-console-<os>-<arch>[.exe]   desktop launcher (browser fallback)
#   3. On Linux, if WebKitGTK/GTK dev libs are present, also build the native
#      webview desktop launcher (-tags desktop, CGO_ENABLED=1):
#        dist/bin/nebula-console-linux-<arch>-webview
#   4. Package:
#        dist/desktop/nebula-console_<ver>_<arch>.deb   (dpkg-deb + fakeroot if available)
#        dist/desktop/nebula-console_<ver>_linux_<arch>.tar.gz
#        dist/desktop/nebula-console_<ver>_windows_<arch>.zip   (+ .iss for Inno Setup)
#        dist/desktop/nebula-console_<ver>_macos_<arch>.zip     (NEBULA Console.app)
#      (Windows/macOS installers themselves are produced on their native runners
#       by .github/workflows/desktop-release.yml or manually, see docs/DESKTOP.md.)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SKIP_WEB=0
NO_WEBVIEW=0
VERSION=""
ARCHES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-web) SKIP_WEB=1; shift ;;
    --no-webview) NO_WEBVIEW=1; shift ;;
    --version) VERSION="${2:?}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --arches) ARCHES="${2:?}"; shift 2 ;;
    --arches=*) ARCHES="${1#*=}"; shift ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

BIN_DIR="$ROOT/dist/bin"
OUT_DIR="$ROOT/dist/desktop"
mkdir -p "$BIN_DIR" "$OUT_DIR"

if [ -z "$VERSION" ]; then
  VERSION="$(node -e 'try{console.log(require("./package.json").version||"0.0.1")}catch(e){console.log("0.0.1")}' 2>/dev/null || echo 0.0.1)"
fi
if [ -z "$ARCHES" ]; then
  ARCHES="amd64 arm64"
fi
echo "==> NEBULA Console build — version $VERSION, arches: $ARCHES"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

# ---------- 1. Web UI ----------
if [ "$SKIP_WEB" -eq 0 ]; then
  log "Building web UI"
  if [ -f package.json ] && node -e 'const s=require("./package.json").scripts||{}; process.exit(s["build:web"]?0:1)' 2>/dev/null; then
    npm run build:web
  elif [ -f package.json ] && node -e 'const s=require("./package.json").scripts||{}; process.exit((s.build||"").includes("vite")?0:1)' 2>/dev/null; then
    npm run build
  elif [ -f dist/web/index.html ]; then
    echo "    package.json 无 build:web 脚本，沿用已有 dist/web"
  else
    echo "    警告: 无法构建前端（缺 package.json / 依赖），仅使用 placeholder 构建" >&2
  fi
  if [ -f scripts/sync-webui.mjs ] && [ -f dist/web/index.html ]; then
    node scripts/sync-webui.mjs || true
  fi
else
  log "Skipping web UI build (--skip-web)"
fi
if [ -f scripts/sync-desktop-web.mjs ]; then
  node scripts/sync-desktop-web.mjs || true
fi
# go:embed requires at least one file in each webui_dist directory.
[ -f cmd/nebula/webui_dist/placeholder.txt ] || echo "placeholder" > cmd/nebula/webui_dist/placeholder.txt
[ -f cmd/nebula-desktop/webui_dist/placeholder.txt ] || echo "placeholder" > cmd/nebula-desktop/webui_dist/placeholder.txt

# ---------- 2. Pure-Go cross builds ----------
LDFLAGS_DESKTOP="-s -w -X main.version=$VERSION"
LDFLAGS_CORE="-s -w"

log "Cross-compiling core server (CGO_ENABLED=0)"
for os in linux windows darwin; do
  for arch in $ARCHES; do
    ext=""; [ "$os" = windows ] && ext=".exe"
    out="$BIN_DIR/nebula-$os-$arch$ext"
    echo "    $os/$arch -> $(basename "$out")"
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$LDFLAGS_CORE" -o "$out" ./cmd/nebula
  done
done

log "Cross-compiling desktop launcher (CGO_ENABLED=0, browser app-mode fallback)"
for os in linux windows darwin; do
  for arch in $ARCHES; do
    ext=""; [ "$os" = windows ] && ext=".exe"
    out="$BIN_DIR/nebula-console-$os-$arch$ext"
    echo "    $os/$arch -> $(basename "$out")"
    if [ "$os" = windows ]; then
      # Windows desktop launcher: link as GUI subsystem (-H=windowsgui) so no
      # black console window appears when double-clicked. Logs go to
      # %AppData%\nebula-console\data\logs\nebula.log.
      CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "-H=windowsgui $LDFLAGS_DESKTOP" -o "$out" ./cmd/nebula-desktop
    else
      CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$LDFLAGS_DESKTOP" -o "$out" ./cmd/nebula-desktop
    fi
  done
done

# ---------- 3. Native webview build on Linux (optional) ----------
HOST_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in x86_64) HOST_ARCH=amd64 ;; aarch64|arm64) HOST_ARCH=arm64 ;; esac
WEBVIEW_LINUX_OK=0
if [ "$NO_WEBVIEW" -eq 0 ] && [ "$HOST_OS" = "linux" ]; then
  log "Checking Linux native webview build prerequisites (WebKitGTK 4.0 + GTK3, CGO)"
  if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists gtk+-3.0 webkit2gtk-4.0 2>/dev/null && command -v g++ >/dev/null 2>&1; then
    if CGO_ENABLED=1 go build -trimpath -tags desktop -ldflags "$LDFLAGS_DESKTOP" \
         -o "$BIN_DIR/nebula-console-linux-$HOST_ARCH-webview" ./cmd/nebula-desktop; then
      WEBVIEW_LINUX_OK=1
      echo "    -> $(basename "$BIN_DIR/nebula-console-linux-$HOST_ARCH-webview") (native WebKitGTK window)"
    else
      echo "    警告: webview 构建失败，Linux 将使用纯 Go 浏览器回退版本" >&2
    fi
  else
    echo "    未检测到 gtk+-3.0 / webkit2gtk-4.0 开发库（apt install libwebkit2gtk-4.0-dev libgtk-3-dev pkg-config），跳过原生 webview 构建"
  fi
fi

# ---------- helpers ----------
deb_arch() { case "$1" in amd64) echo amd64 ;; arm64) echo arm64 ;; 386) echo i386 ;; *) echo "$1" ;; esac; }

# ---------- 4a. Linux packages (deb + tar.gz) ----------
log "Packaging Linux (tar.gz + deb)"
for arch in $ARCHES; do
  for os in linux; do
    core="$BIN_DIR/nebula-$os-$arch"
    desktop_pure="$BIN_DIR/nebula-console-$os-$arch"
    [ -f "$core" ] || continue
    work="$(mktemp -d)"
    pkg="$work/nebula-console"
    mkdir -p "$pkg"
    cp "$core" "$pkg/nebula-console"
    chmod 755 "$pkg/nebula-console"

    # Native webview launcher (if built for host arch) becomes the default
    # launcher; the pure-Go browser-fallback launcher is always included.
    if [ "$arch" = "$HOST_ARCH" ] && [ "$WEBVIEW_LINUX_OK" -eq 1 ]; then
      cp "$BIN_DIR/nebula-console-$os-$arch-webview" "$pkg/nebula-console"
      cp "$desktop_pure" "$pkg/nebula-console-browser"
      chmod 755 "$pkg/nebula-console" "$pkg/nebula-console-browser"
      LAUNCHER_NOTE="nebula-console (native WebKitGTK webview; fallback: nebula-console-browser)"
      DEB_EXEC="/opt/nebula-console/nebula-console"
    else
      cp "$desktop_pure" "$pkg/nebula-console"
      cp "$desktop_pure" "$pkg/nebula-console-browser"
      chmod 755 "$pkg/nebula-console" "$pkg/nebula-console-browser"
      LAUNCHER_NOTE="nebula-console (pure-Go launcher, opens Chrome/Edge --app window or system browser)"
      DEB_EXEC="/opt/nebula-console/nebula-console"
    fi
    cp packaging/linux/nebula-console.desktop "$pkg/"
    cp packaging/icons/nebula.svg "$pkg/nebula.svg"
    cp packaging/icons/nebula-256.png "$pkg/nebula.png"
    cat > "$pkg/README.txt" <<EOF
NEBULA Console ${VERSION} (linux/${arch})
=========================================
NEBULA Console 星云 SSH 终端管理控制台 — Go 单二进制 + 内嵌 Web UI + SQLite。

启动方式:
  ./nebula-console                 打开桌面窗口（webview 版）或浏览器应用窗口 / 系统浏览器
  ./nebula-console --browser       强制使用浏览器模式
  ./nebula-console-browser         纯 Go 桌面启动器（无需 WebKitGTK，浏览器应用模式）
  ./nebula-console --data-dir DIR --port 3192 --host 127.0.0.1
  ./nebula-console --version       显示版本

服务器模式（核心二进制，无桌面依赖）:
  ./nebula-console --port 3000 --data-dir ./data

数据目录（默认）: ~/.config/nebula-console/data
SQLite:           <data-dir>/nebula.db
环境变量:         PORT, HOST, DATA_DIR, CONSOLE_ENCRYPTION_KEY, NEBULA_WEB_DIR, NEBULA_BROWSER

图标主题: {nebula-console,nebula-256.png,nebula.svg}
EOF
    tar -C "$work" -czf "$OUT_DIR/nebula-console_${VERSION}_linux_${arch}.tar.gz" nebula-console

    # ---- .deb ----
    if command -v dpkg-deb >/dev/null 2>&1; then
      stage="$work/debroot"
      mkdir -p "$stage/DEBIAN" "$stage/opt/nebula-console" \
               "$stage/usr/bin" "$stage/usr/share/applications" \
               "$stage/usr/share/icons/hicolor/scalable/apps" \
               "$stage/usr/share/doc/nebula-console"
      cp "$pkg/nebula-console" "$pkg/nebula-console-browser" "$pkg/README.txt" "$stage/opt/nebula-console/"
      chmod 755 "$stage/opt/nebula-console/nebula-console" "$stage/opt/nebula-console/nebula-console-browser"
      ln -s "$DEB_EXEC" "$stage/usr/bin/nebula-console"
      cp packaging/linux/nebula-console.desktop "$stage/usr/share/applications/nebula-console.desktop"
      cp packaging/icons/nebula.svg "$stage/usr/share/icons/hicolor/scalable/apps/nebula-console.svg"
      for s in 16 32 48 64 128 256 512; do
        d="$stage/usr/share/icons/hicolor/${s}x${s}/apps"
        mkdir -p "$d"
        cp "packaging/icons/nebula-${s}.png" "$d/nebula-console.png"
      done
      cp packaging/linux/deb/postinst packaging/linux/deb/postrm "$stage/DEBIAN/"
      chmod 755 "$stage/DEBIAN/postinst" "$stage/DEBIAN/postrm"
      install_size="$(du -sk "$stage" | cut -f1)"
      sed -e "s/@VERSION@/${VERSION}/g" -e "s/@ARCH@/$(deb_arch "$arch")/g" -e "s/@INSTALL_SIZE@/${install_size}/g" \
        packaging/linux/deb/control.in > "$stage/DEBIAN/control"
      chmod 644 "$stage/DEBIAN/control"
      echo "NEBULA Console - Web SSH terminal, SFTP and operations console" > "$stage/usr/share/doc/nebula-console/README.txt"
      cp "$pkg/README.txt" "$stage/usr/share/doc/nebula-console/README.Debian.txt"
      deb_out="$OUT_DIR/nebula-console_${VERSION}_$(deb_arch "$arch").deb"
      if command -v fakeroot >/dev/null 2>&1; then
        fakeroot dpkg-deb --build "$stage" "$deb_out" >/dev/null
      else
        dpkg-deb --build "$stage" "$deb_out" >/dev/null
      fi
      echo "    -> $(basename "$deb_out")"
    else
      echo "    跳过 .deb: 未找到 dpkg-deb"
    fi

    # ---- Windows portable zip ----
    win_exe="$BIN_DIR/nebula-console-windows-$arch.exe"
    if [ -f "$win_exe" ]; then
      wwork="$work/win/nebula-console-windows-$arch"
      mkdir -p "$wwork"
      cp "$win_exe" "$wwork/nebula-console.exe"
      cp "$BIN_DIR/nebula-windows-$arch.exe" "$wwork/nebula-server.exe"
      cp packaging/windows/README-WINDOWS.txt "$wwork/README.txt"
      cp packaging/icons/nebula.ico "$wwork/nebula.ico"
      cp packaging/windows/nebula.iss "$wwork/nebula.iss"
      (cd "$work/win" && zip -qr "$OUT_DIR/nebula-console_${VERSION}_windows_${arch}.zip" "nebula-console-windows-$arch")
      echo "    -> $(basename "$OUT_DIR/nebula-console_${VERSION}_windows_${arch}.zip")"
    fi

    # ---- macOS .app bundle zip ----
    mac_bin="$BIN_DIR/nebula-console-darwin-$arch"
    if [ -f "$mac_bin" ]; then
      app="$work/mac/NEBULA Console.app"
      mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
      cp "$mac_bin" "$app/Contents/MacOS/nebula-console"
      chmod 755 "$app/Contents/MacOS/nebula-console"
      cp "$BIN_DIR/nebula-darwin-$arch" "$app/Contents/MacOS/nebula-server"
      chmod 755 "$app/Contents/MacOS/nebula-server"
      sed "s/@VERSION@/${VERSION}/g" packaging/macos/Info.plist > "$app/Contents/Info.plist"
      cp packaging/icons/nebula.icns "$app/Contents/Resources/nebula.icns"
      cp packaging/macos/README-MACOS.txt "$app/Contents/Resources/README.txt"
      printf 'APPL????' > "$app/Contents/PkgInfo"
      (cd "$work/mac" && zip -qry "$OUT_DIR/nebula-console_${VERSION}_macos_${arch}.zip" "NEBULA Console.app")
      echo "    -> $(basename "$OUT_DIR/nebula-console_${VERSION}_macos_${arch}.zip")"
    fi
    rm -rf "$work"
  done
done

log "Done. Artifacts:"
ls -lh "$OUT_DIR" | sed 's/^/    /'
echo "    binaries: $BIN_DIR"
