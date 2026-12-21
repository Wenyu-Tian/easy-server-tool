package nginxwiz

import (
	"fmt"
	"strings"
)

type manifestEntry struct {
	action  string // "always" | "ifmissing"
	path    string
	mode    string
	owner   string
	content string
}

// buildManifestPayload encodes file payloads as pipe-separated lines
// (action | path | mode | owner("" or user) | base64content). Pipe is used
// because it is not whitespace, so empty fields do not collapse in `read`.
func buildManifestPayload(entries []manifestEntry) string {
	var b strings.Builder
	for _, e := range entries {
		owner := e.owner
		if owner == "" {
			owner = "-"
		}
		fmt.Fprintf(&b, "%s|%s|%s|%s|%s\n", e.action, e.path, e.mode, owner, encodeBase64(e.content))
	}
	return b.String()
}

// buildCreateManifest builds the files to deploy for a wizard create.
func buildCreateManifest(s *wizardSpec, rt *RuntimesResult) []manifestEntry {
	entries := []manifestEntry{}
	switch s.Type {
	case "static":
		if s.CreateIndex {
			entries = append(entries, manifestEntry{action: "ifmissing", path: s.Root + "/index.html", mode: "0644", content: s.IndexHTML()})
		}
	case "php":
		if s.CreateIndex {
			entries = append(entries, manifestEntry{action: "ifmissing", path: s.Root + "/index.php", mode: "0644", content: s.IndexPHP()})
		}
	case "node", "java", "go", "python":
		if s.Type == "node" {
			entries = append(entries, manifestEntry{action: "ifmissing", path: s.Cwd + "/package.json", mode: "0644", owner: s.User, content: s.PackageJSON()})
		}
		entries = append(entries, manifestEntry{action: "always", path: s.envFilePath(), mode: "0600", owner: s.User, content: s.EnvFileContent()})
		entries = append(entries, manifestEntry{action: "always", path: s.unitPath(), mode: "0644", content: s.SystemdUnit()})
	}
	// site config last
	entries = append(entries, manifestEntry{action: "site", path: s.siteConfigPath(), mode: "0644", content: s.NginxConfig()})
	return entries
}

// emitStep returns a shell snippet that records a step result.
func shStep(title string, ok bool) string {
	bit := "0"
	if ok {
		bit = "1"
	}
	return fmt.Sprintf("emit_step %s %s \"$OUT\"\n", bit, ShellQuote(title))
}

// buildWizardCreateScript builds the single remote script performing all
// wizard steps with automatic rollback on failure.
func buildWizardCreateScript(s *wizardSpec, rt *RuntimesResult) string {
	var b strings.Builder
	b.WriteString(`SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
emit_step() {
  ok="$1"; title="$2"; out="$3"
  tb=$(printf '%s' "$title" | base64 | tr -d '\n')
  ob=$(printf '%s' "$out" | head -c 4000 | base64 | tr -d '\n')
  printf 'NEBULA_STEP|%s|%s|%s\n' "$ok" "$tb" "$ob"
}
TMPD=$(mktemp -d /tmp/nebula-wizard-XXXXXX) || { echo 'NEBULA_TMP_FAIL'; exit 13; }
cleanup_tmp() { rm -rf "$TMPD" 2>/dev/null; }
trap cleanup_tmp EXIT
cat > "$TMPD/manifest"
`)
	fmt.Fprintf(&b, "TYPE=%s\nNAME=%s\nSCOPE=%s\n", ShellQuote(s.Type), ShellQuote(s.Name), ShellQuote(s.Scope))
	fmt.Fprintf(&b, "SITE_TARGET=%s\nSITE_LINK=%s\n", ShellQuote(s.siteConfigPath()), ShellQuote(s.enabledLinkPath()))
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT_PATH=%s\nENV_PATH=%s\nAPP_USER=%s\nAPP_DIR=%s\n",
		ShellQuote(s.ServiceName), ShellQuote(s.unitPath()), ShellQuote(s.envFilePath()), ShellQuote(s.User), ShellQuote(s.AppDir))
	installPhp := "0"
	if s.InstallPhp {
		installPhp = "1"
	}
	fmt.Fprintf(&b, "INSTALL_PHP=%s\n", installPhp)

	b.WriteString(`
CREATED_SITE=0
CREATED_UNIT=0
CREATED_ENV=0
SERVICE_STARTED=0
SITE_TARGET_TOUCHED=0
CREATED_FILES=''
CREATED_DIRS=''

rollback() {
  set +e
  if [ "$SERVICE_STARTED" = "1" ] && [ -n "$UNIT_NAME" ]; then
    $SUDO systemctl disable --now "$UNIT_NAME" >/dev/null 2>&1
  fi
  if [ "$CREATED_UNIT" = "1" ] && [ -n "$UNIT_PATH" ]; then
    $SUDO rm -f -- "$UNIT_PATH"
    $SUDO systemctl daemon-reload >/dev/null 2>&1
  fi
  if [ "$CREATED_SITE" = "1" ]; then
    if [ "$SCOPE" = "sites-available" ]; then
      $SUDO rm -f -- "$SITE_LINK"
      if [ "$LINK_BACKUP_EXISTED" = "1" ]; then $SUDO ln -sfn -- "$LINK_BACKUP_TARGET" "$SITE_LINK"; fi
    fi
    $SUDO rm -f -- "$SITE_TARGET"
    $SUDO nginx -t >/dev/null 2>&1
  fi
  if [ "$CREATED_ENV" = "1" ] && [ -n "$ENV_PATH" ]; then $SUDO rm -f -- "$ENV_PATH"; fi
  if [ -n "$CREATED_FILES" ]; then
    printf '%s\n' "$CREATED_FILES" | while IFS= read -r p; do [ -n "$p" ] && $SUDO rm -f -- "$p"; done
  fi
  if [ -n "$CREATED_DIRS" ]; then
    printf '%s\n' "$CREATED_DIRS" | while IFS= read -r d; do [ -n "$d" ] && $SUDO rmdir -- "$d" >/dev/null 2>&1; done
  fi
  echo 'NEBULA_ROLLED_BACK'
}

ensure_dir() {
  d="$1"
  if [ ! -d "$d" ]; then
    p="$d"
    while [ -n "$p" ] && [ "$p" != "/" ] && [ ! -d "$p" ]; do
      CREATED_DIRS="$p
$CREATED_DIRS"
      p=$(dirname -- "$p")
    done
    $SUDO mkdir -p -- "$d" || return 1
  fi
  return 0
}

# Step 1: checks
OUT=''
if ! command -v nginx >/dev/null 2>&1; then
  echo 'NEBULA_NONginx'
  exit 15
fi
if [ "$SCOPE" = "sites-available" ]; then
  if [ -f "$SITE_TARGET" ]; then
    echo 'NEBULA_EXISTS'
    exit 10
  fi
else
  if [ -f "/etc/nginx/conf.d/${NAME}.conf" ] || [ -f "/etc/nginx/conf.d/${NAME}.conf.disabled" ]; then
    echo 'NEBULA_EXISTS'
    exit 10
  fi
fi
if [ -n "$APP_USER" ] && [ "$APP_USER" != "root" ]; then
  if ! id -u "$APP_USER" >/dev/null 2>&1; then
    echo "NEBULA_NOUSER:$APP_USER"
    exit 16
  fi
fi
`)

	// Optional PHP install step
	if s.Type == "php" && s.InstallPhp {
		b.WriteString(`
# Optional: install php-fpm
FPM_READY=0
if command -v php-fpm >/dev/null 2>&1 || ls /usr/sbin/php-fpm* /usr/bin/php-fpm* >/dev/null 2>&1; then
  FPM_READY=1
  OUT='PHP-FPM 已安装，跳过安装步骤'
  emit_step 1 '安装 PHP-FPM' "$OUT"
else
  OUT=$(DEBIAN_FRONTEND=noninteractive $SUDO apt-get update -qq 2>&1 && DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y php-fpm 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    emit_step 0 '安装 PHP-FPM' "$OUT"
    echo 'NEBULA_PHP_INSTALL_FAIL'
    exit 17
  fi
  FPM_READY=1
  emit_step 1 '安装 PHP-FPM' "$(printf '%s' "$OUT" | tail -n 20)"
fi
# Detect php version + socket after install (may have been started by package)
PHP_VER=''
for b in php-fpm8.4 php-fpm8.3 php-fpm8.2 php-fpm8.1 php-fpm8.0 php-fpm7.4 php-fpm; do
  if command -v "$b" >/dev/null 2>&1; then
    case "$b" in php-fpm[0-9]*) PHP_VER="${b#php-fpm}" ;; esac
    [ -n "$PHP_VER" ] && break
  fi
done
if [ -z "$PHP_VER" ]; then
  PHP_VER=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)
fi
if [ -n "$PHP_VER" ]; then
  $SUDO systemctl enable --now "php${PHP_VER}-fpm" >/dev/null 2>&1 || $SUDO systemctl start "php${PHP_VER}-fpm" >/dev/null 2>&1 || true
fi
echo "NEBULA_PHP_VER=$PHP_VER"
`)
	}

	// Process manifest entries
	b.WriteString(`
ensure_dir /etc/nginx/sites-available || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }
ensure_dir /etc/nginx/sites-enabled || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }
ensure_dir /etc/nginx/conf.d || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }
`)
	if s.Type == "php" && s.InstallPhp {
		b.WriteString(`
if [ -z "$PHP_VER" ]; then
  echo 'NEBULA_PHP_SOCK_FAIL'
  echo '未能确定 PHP-FPM 版本与 socket（/run/php/php<ver>-fpm.sock）'
  exit 17
fi
PHP_SOCK="/run/php/php${PHP_VER}-fpm.sock"
if [ ! -S "$PHP_SOCK" ]; then
  # give the fpm service a brief moment to create the socket
  for i in 1 2 3 4 5; do [ -S "$PHP_SOCK" ] && break; sleep 1; done
fi
# Rewrite fastcgi_pass socket in the staged site payload later via sed
`)
	}
	if s.Type == "php" {
		b.WriteString(`
# ensure PHP version/socket reflected in config payload
`)
	}

	b.WriteString(`
# Step 2: write files from manifest
SITE_PAYLOAD="$TMPD/site.payload"
while IFS='|' read -r action path mode owner b64; do
  [ -z "$path" ] && continue
  [ "$owner" = "-" ] && owner=''
  printf '%s' "$b64" | base64 -d > "$TMPD/cur.payload" || { echo "NEBULA_DECODE_FAIL:$path"; rollback; exit 13; }
  if [ "$action" = "site" ]; then
    cp "$TMPD/cur.payload" "$SITE_PAYLOAD"
    continue
  fi
  if [ "$action" = "ifmissing" ] && [ -f "$path" ]; then
    continue
  fi
  dir=$(dirname -- "$path")
  ensure_dir "$dir" || { echo "NEBULA_MKDIR_FAIL:$dir"; rollback; exit 13; }
  if ! $SUDO install -m "$mode" "$TMPD/cur.payload" "$path"; then
    echo "NEBULA_INSTALL_FAIL:$path"; rollback; exit 13
  fi
  if [ -n "$owner" ]; then
    $SUDO chown "$owner" "$path" 2>/dev/null || true
  fi
  case "$path" in
    "$ENV_PATH") CREATED_ENV=1 ;;
    "$UNIT_PATH") CREATED_UNIT=1 ;;
    *) CREATED_FILES="$CREATED_FILES$path
" ;;
  esac
done < "$TMPD/manifest"
if [ ! -f "$SITE_PAYLOAD" ]; then
  echo 'NEBULA_NOSITE'; rollback; exit 13
fi
`)

	// Replace placeholder fastcgi_pass with detected PHP version if needed
	if s.Type == "php" {
		b.WriteString(`
if [ -n "${PHP_VER:-}" ]; then
  sed -i "s#fastcgi_pass unix:/run/php/php[^;]*-fpm.sock;#fastcgi_pass unix:/run/php/php${PHP_VER}-fpm.sock;#" "$SITE_PAYLOAD"
fi
`)
	}

	// App dir ownership + unit
	if isAppType(s.Type) {
		b.WriteString(`
ensure_dir "$APP_DIR" || { echo 'NEBULA_MKDIR_FAIL'; rollback; exit 13; }
$SUDO chown "$APP_USER" "$APP_DIR" 2>/dev/null || true
`)
	}

	// Step 3: install site config + symlink
	b.WriteString(`
# Step 3: install nginx config
LINK_BACKUP_EXISTED=0
LINK_BACKUP_TARGET=''
if [ "$SCOPE" = "sites-available" ]; then
  if [ -L "$SITE_LINK" ]; then
    LINK_BACKUP_EXISTED=1
    LINK_BACKUP_TARGET=$(readlink -- "$SITE_LINK" 2>/dev/null || true)
  fi
fi
if ! $SUDO install -m 644 "$SITE_PAYLOAD" "$SITE_TARGET"; then
  echo 'NEBULA_SITE_INSTALL_FAIL'
  rollback
  exit 13
fi
CREATED_SITE=1
if [ "$SCOPE" = "sites-available" ]; then
  if ! $SUDO ln -sfn -- "$SITE_TARGET" "$SITE_LINK"; then
    echo 'NEBULA_LINK_FAIL'
    rollback
    exit 13
  fi
fi

# Step 4: nginx -t
OUT=$($SUDO nginx -t 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  emit_step 0 '校验 Nginx 配置 (nginx -t)' "$OUT"
  rollback
  printf '%s\n' "$OUT"
  echo 'NEBULA_TEST_FAIL'
  exit 11
fi
emit_step 1 '校验 Nginx 配置 (nginx -t)' "$OUT"
`)

	// Step 5: app service
	if isAppType(s.Type) {
		b.WriteString(`
# Step 5: enable and start app service
OUT=$($SUDO systemctl daemon-reload 2>&1 && $SUDO systemctl enable --now "$UNIT_NAME" 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  emit_step 0 '启动应用服务' "$OUT"
  rollback
  printf '%s\n' "$OUT"
  echo 'NEBULA_SVC_FAIL'
  exit 14
fi
SERVICE_STARTED=1
sleep 1
ACT=$($SUDO systemctl is-active "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
STATUS_OUT=$($SUDO systemctl status "$UNIT_NAME" --no-pager -l 2>&1 | head -n 25 || true)
if [ "$ACT" != "active" ] && [ "$ACT" != "activating" ]; then
  JOURNAL=$($SUDO journalctl -u "$UNIT_NAME" -n 20 --no-pager 2>&1 || true)
  OUT="$STATUS_OUT
$JOURNAL"
  emit_step 0 '启动应用服务' "$OUT"
  rollback
  printf '%s\n' "$OUT"
  echo "NEBULA_SVC_NOTACTIVE=$ACT"
  echo 'NEBULA_SVC_FAIL'
  exit 14
fi
emit_step 1 '启动应用服务' "$STATUS_OUT"
echo "NEBULA_SERVICE_ACTIVE=$ACT"
`)
	}

	// Step 6: reload nginx
	b.WriteString(`
# Step 6: reload nginx
OUT=$($SUDO systemctl reload nginx 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  emit_step 0 '重载 Nginx' "$OUT"
  rollback
  printf '%s\n' "$OUT"
  echo 'NEBULA_RELOAD_FAIL'
  exit 12
fi
emit_step 1 '重载 Nginx' "$OUT"
echo 'NEBULA_OK=1'
`)
	return b.String()
}
