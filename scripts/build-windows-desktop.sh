#!/usr/bin/env bash
# NEBULA Console — Windows 原生桌面端（WebView2）构建脚本（在 Linux 上交叉编译）
#
# 产出真正的 Windows 桌面应用（不是浏览器/网页版）：
#   dist/bin/nebula-console-windows-amd64.exe   原生 WebView2 窗口版（CGO + -tags desktop + mingw-w64）
#   dist/bin/NEBULA-Console-Windows-x64.exe     同上（对外分发名）
#   dist/desktop/NEBULA-Console-Setup-1.0.0-amd64.exe   NSIS 安装包（开始菜单/桌面快捷方式/卸载器）
#   dist/desktop/nebula-console_1.0.0_windows_amd64.zip 便携包（桌面版 + server + README + 图标）
#
# 依赖（Ubuntu）：
#   sudo apt-get install -y gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 nsis zip unzip
#   go module github.com/webview/webview_go（已带 WebView2 头文件；MinGW 缺 EventToken.h，
#   由 packaging/windows/mingw-include/EventToken.h 补齐）
#
# 用法：scripts/build-windows-desktop.sh [--skip-web] [--version 1.0.0] [--no-installer]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SKIP_WEB=0; VERSION="1.0.0"; NO_INSTALLER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-web) SKIP_WEB=1; shift ;;
    --version) VERSION="${2:?}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --no-installer) NO_INSTALLER=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

CC_BIN="${MINGW_CC:-x86_64-w64-mingw32-gcc}"
CXX_BIN="${MINGW_CXX:-x86_64-w64-mingw32-g++}"
RES_BIN="${MINGW_WINDRES:-x86_64-w64-mingw32-windres}"
for t in "$CC_BIN" "$CXX_BIN" "$RES_BIN"; do
  command -v "$t" >/dev/null 2>&1 || { echo "缺少交叉编译工具 $t（apt-get install gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64）" >&2; exit 2; }
done

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
BIN_DIR="$ROOT/dist/bin"; OUT_DIR="$ROOT/dist/desktop"
mkdir -p "$BIN_DIR" "$OUT_DIR"

if [ "$SKIP_WEB" -eq 0 ]; then
  log "构建前端并同步到内嵌目录"
  npm run build:web
  node scripts/sync-desktop-web.mjs
fi
if [ ! -f cmd/nebula/webui_dist/index.html ]; then
  echo "缺少 cmd/nebula/webui_dist/index.html，请先构建前端（去掉 --skip-web）" >&2
  exit 1
fi
[ -f cmd/nebula/webui_dist/placeholder.txt ] || echo "placeholder" > cmd/nebula/webui_dist/placeholder.txt

log "编译 Windows 资源（图标 / 版本信息 / Per-Monitor V2 DPI 清单）"
"$RES_BIN" -i packaging/windows/nebula-console.rc -O coff -o cmd/nebula-desktop/rsrc_windows_amd64.syso

MINGW_INC="$ROOT/packaging/windows/mingw-include"
log "编译 Windows 原生桌面端（WebView2，CGO + -tags desktop）"
CGO_ENABLED=1 GOOS=windows GOARCH=amd64 \
  CC="$CC_BIN" CXX="$CXX_BIN -I$MINGW_INC" \
  go build -trimpath -tags desktop \
    -ldflags "-H=windowsgui -s -w -X main.version=$VERSION" \
    -o "$BIN_DIR/nebula-console-windows-amd64.exe" ./cmd/nebula-desktop

log "编译 Windows 服务端（纯 Go，headless 可选）"
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o "$BIN_DIR/nebula-windows-amd64.exe" ./cmd/nebula

cp "$BIN_DIR/nebula-console-windows-amd64.exe" "$BIN_DIR/NEBULA-Console-Windows-x64.exe"
ls -la "$BIN_DIR/nebula-console-windows-amd64.exe" "$BIN_DIR/nebula-windows-amd64.exe"

# 便携 zip
log "打包便携 zip"
work="$(mktemp -d)"
pdir="$work/nebula-console-windows-amd64"
mkdir -p "$pdir"
cp "$BIN_DIR/nebula-console-windows-amd64.exe" "$pdir/nebula-console.exe"
cp "$BIN_DIR/nebula-windows-amd64.exe" "$pdir/nebula-server.exe"
cp packaging/windows/README-WINDOWS.txt "$pdir/README.txt"
cp packaging/icons/nebula.ico "$pdir/nebula.ico"
(cd "$work" && find nebula-console-windows-amd64 -exec touch -d "2026-01-01 00:00:00 UTC" {} + && zip -qrX "$OUT_DIR/nebula-console_${VERSION}_windows_amd64.zip" "nebula-console-windows-amd64")
rm -rf "$work"
echo "    -> $OUT_DIR/nebula-console_${VERSION}_windows_amd64.zip"

# NSIS 安装包
if [ "$NO_INSTALLER" -eq 0 ] && command -v makensis >/dev/null 2>&1; then
  log "生成 NSIS 安装包（NEBULA-Console-Setup-${VERSION}-amd64.exe）"
  isdir="$ROOT/dist/nsis"
  mkdir -p "$isdir"
  cp "$BIN_DIR/nebula-console-windows-amd64.exe" "$isdir/nebula-console.exe"
  cp packaging/icons/nebula.ico "$isdir/nebula.ico"
  cp packaging/windows/README-WINDOWS.txt "$isdir/README-WINDOWS.txt"
  cat > "$isdir/installer.nsi" <<NSI
Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!define APP_NAME "NEBULA Console"
!define APP_VERSION "${VERSION}"
!define APP_EXE "nebula-console.exe"
!define APP_PUBLISHER "NEBULA Console"
!define APP_ID "{{7C3B5E1A-2F4D-4A8E-9B6C-5D1E8F0A3B72}"
Name "\${APP_NAME} \${APP_VERSION}"
OutFile "$OUT_DIR/NEBULA-Console-Setup-${VERSION}-amd64.exe"
InstallDir "\$LOCALAPPDATA\\Programs\\NEBULA Console"
InstallDirRegKey HKCU "Software\\NEBULA Console" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Icon "nebula.ico"
UninstallIcon "nebula.ico"
VIProductVersion "1.0.0.0"
VIAddVersionKey "ProductName" "\${APP_NAME}"
VIAddVersionKey "FileDescription" "\${APP_NAME} 安装程序"
VIAddVersionKey "FileVersion" "\${APP_VERSION}"
VIAddVersionKey "ProductVersion" "\${APP_VERSION}"
VIAddVersionKey "CompanyName" "\${APP_PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Copyright (c) NEBULA Console"
!define MUI_ICON "nebula.ico"
!define MUI_UNICON "nebula.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "\$INSTDIR\\\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 \${APP_NAME}"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Function .onInit
  ; 旧版本先卸载（保留用户数据 %AppData%\\nebula-console）
  ReadRegStr \$0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "UninstallString"
  StrCmp \$0 "" done
  ExecWait '\$0 /S _?=\$INSTDIR'
done:
FunctionEnd
Section "Install"
  SetOutPath "\$INSTDIR"
  File "nebula-console.exe"
  File "nebula.ico"
  File "README-WINDOWS.txt"
  WriteUninstaller "\$INSTDIR\\uninstall.exe"
  CreateShortcut "\$SMPROGRAMS\\NEBULA Console.lnk" "\$INSTDIR\\\${APP_EXE}" "" "\$INSTDIR\\nebula.ico" 0
  CreateShortcut "\$DESKTOP\\NEBULA Console.lnk" "\$INSTDIR\\\${APP_EXE}" "" "\$INSTDIR\\nebula.ico" 0
  WriteRegStr HKCU "Software\\NEBULA Console" "InstallDir" "\$INSTDIR"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "DisplayName" "\${APP_NAME}"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "DisplayVersion" "\${APP_VERSION}"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "Publisher" "\${APP_PUBLISHER}"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "DisplayIcon" "\$INSTDIR\\nebula.ico"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "InstallLocation" "\$INSTDIR"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "UninstallString" '\$INSTDIR\\uninstall.exe'
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "NoModify" 1
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console" "NoRepair" 1
  WriteUninstaller "\$INSTDIR\\uninstall.exe"
SectionEnd
Section "Uninstall"
  Delete "\$SMPROGRAMS\\NEBULA Console.lnk"
  Delete "\$DESKTOP\\NEBULA Console.lnk"
  RMDir /r "\$INSTDIR"
  DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NEBULA Console"
  DeleteRegKey HKCU "Software\\NEBULA Console"
  ; 用户数据目录 %AppData%\\nebula-console 保留（如需清除请手动删除）
SectionEnd
NSI
  # 固定内部文件时间（zip 条目 / 安装包内时间），使重复构建产出相同 hash
  (cd "$isdir" && touch -d "2026-01-01 00:00:00 UTC" nebula-console.exe nebula.ico README-WINDOWS.txt)
  (cd "$isdir" && makensis -V2 -INPUTCHARSET UTF8 installer.nsi | tail -4)
  rm -rf "$isdir"
elif [ "$NO_INSTALLER" -eq 0 ]; then
  echo "    提示: 未找到 makensis，跳过安装包（apt-get install nsis）" >&2
fi

log "完成"
ls -lh "$OUT_DIR"/NEBULA-Console-Setup-* "$OUT_DIR"/nebula-console_*_windows_amd64.zip "$BIN_DIR/NEBULA-Console-Windows-x64.exe" 2>/dev/null | sed 's/^/    /'
sha256sum "$BIN_DIR/NEBULA-Console-Windows-x64.exe" 2>/dev/null
