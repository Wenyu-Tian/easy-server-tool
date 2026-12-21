package nginx

import (
	"fmt"
	"strings"
)

// All remote shell scripts are built exclusively from validated, single-quoted
// values (see ValidateSiteName / ShellQuote) and base64 payloads. File content
// never touches the shell command line except as base64 inside single quotes.

const shSudoCheck = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
`

const shReloadSnippet = `
RELOADED=0
if [ "$RELOAD" = "1" ]; then
  ACT=$($SUDO systemctl is-active nginx 2>/dev/null | head -n 1 || true)
  if [ "$ACT" = "active" ] || [ "$ACT" = "reloading" ]; then
    ROUT=$($SUDO systemctl reload nginx 2>&1); RRC=$?
    if [ "$RRC" != "0" ]; then
      printf '%s\n' "$ROUT"
      echo 'NEBULA_RELOAD_FAIL'
      exit 12
    fi
    RELOADED=1
  fi
fi
echo "NEBULA_RELOADED=$RELOADED"
`

// statusScript collects installed/version/systemd state, nginx -t result and
// site count in a single SSH round trip.
const statusScript = `if command -v nginx >/dev/null 2>&1; then
  echo "NEBULA_INSTALLED=1"
  echo "NEBULA_VERSION=$(nginx -v 2>&1 | head -n 1)"
else
  echo "NEBULA_INSTALLED=0"
  exit 0
fi
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo "NEBULA_NO_SUDO=1"; fi
fi
ACTIVE=$(systemctl is-active nginx 2>/dev/null | head -n 1 || true)
echo "NEBULA_ACTIVE=$ACTIVE"
PID=$(systemctl show -p MainPID --value nginx 2>/dev/null | head -n 1 || true)
echo "NEBULA_PID=$PID"
if [ "$(id -u)" != "0" ] && [ -z "$SUDO" ]; then
  echo "NEBULA_TEST_SKIP=1"
else
  OUT=$($SUDO nginx -t 2>&1); RC=$?
  echo "NEBULA_TEST_RC=$RC"
  echo "NEBULA_TEST_OUT_BEGIN"
  printf '%s\n' "$OUT"
  echo "NEBULA_TEST_OUT_END"
fi
SC=0
for f in /etc/nginx/sites-enabled/*; do [ -e "$f" ] && SC=$((SC+1)); done 2>/dev/null
for f in /etc/nginx/conf.d/*.conf; do [ -e "$f" ] && SC=$((SC+1)); done 2>/dev/null
echo "NEBULA_SITE_COUNT=$SC"
`

// siteDumpScript lists sites-enabled symlinks and dumps every config file in
// sites-available and conf.d as base64 (bounded in count and total size).
const siteDumpScript = `SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; fi
fi
echo "NEBULA_LINKS_BEGIN"
for l in /etc/nginx/sites-enabled/*; do
  [ -e "$l" ] || [ -L "$l" ] || continue
  bn=$(basename "$l")
  tgt=$(readlink -f "$l" 2>/dev/null || true)
  echo "$bn|$tgt"
done 2>/dev/null
echo "NEBULA_LINKS_END"
emit() {
  scope="$1"; f="$2"; bn="$3"
  [ -f "$f" ] || return 0
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  mt=$(stat -c '%Y' -- "$f" 2>/dev/null || echo 0)
  echo "NEBULA_FILE|$scope|$bn|$sz|$mt"
  if [ "$sz" -le 262144 ]; then
    $SUDO cat -- "$f" 2>/dev/null | base64 | tr -d '\n'
  fi
  echo
  echo "NEBULA_FILE_END"
}
CNT=0
TOT=0
for f in /etc/nginx/sites-available/*; do
  [ -f "$f" ] || continue
  CNT=$((CNT+1)); [ "$CNT" -gt 200 ] && break
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  TOT=$((TOT+sz)); [ "$TOT" -gt 4194304 ] && break
  emit "sites-available" "$f" "$(basename "$f")"
done
for f in /etc/nginx/conf.d/*.conf /etc/nginx/conf.d/*.conf.disabled; do
  [ -f "$f" ] || continue
  CNT=$((CNT+1)); [ "$CNT" -gt 200 ] && break
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  TOT=$((TOT+sz)); [ "$TOT" -gt 4194304 ] && break
  emit "conf.d" "$f" "$(basename "$f")"
done
`

// buildTempWriteScript decodes a base64 payload into tmpPath (0600).
func buildTempWriteScript(tmpPath, content string) string {
	b64 := encodeBase64(content)
	return fmt.Sprintf("printf '%%s' %s | base64 -d > %s && chmod 600 %s && echo NEBULA_TMP_OK",
		ShellQuote(b64), ShellQuote(tmpPath), ShellQuote(tmpPath))
}

func buildTempCleanupScript(tmpPath string) string {
	return "rm -f -- " + ShellQuote(tmpPath)
}

type siteSaveParams struct {
	Scope     string
	Name      string
	TmpPath   string
	Create    bool
	Overwrite bool
	Enabled   *bool
	Reload    bool
}

// buildSiteSaveScript writes a site config with backup, nginx -t validation
// and automatic rollback on failure.
func buildSiteSaveScript(p siteSaveParams) string {
	enabledSet, enabledVal := "0", "0"
	if p.Enabled != nil {
		enabledSet = "1"
		if *p.Enabled {
			enabledVal = "1"
		}
	}
	create, overwrite, reload := "0", "0", "0"
	if p.Create {
		create = "1"
	}
	if p.Overwrite {
		overwrite = "1"
	}
	if p.Reload {
		reload = "1"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "SCOPE=%s\nNAME=%s\nTMP=%s\nCREATE=%s\nOVERWRITE=%s\nENABLED_SET=%s\nENABLED_V=%s\nRELOAD=%s\n",
		ShellQuote(p.Scope), ShellQuote(p.Name), ShellQuote(p.TmpPath),
		create, overwrite, enabledSet, enabledVal, reload)
	b.WriteString(`SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
BACKUP_DIR=/etc/nginx/.nebula-backups
TARGET=''
LINK=''
ENABLED_PATH="$CONF_D/$NAME.conf"
DISABLED_PATH="$CONF_D/$NAME.conf.disabled"
if [ "$SCOPE" = "sites-available" ]; then
  TARGET="$SITES_AVAIL/$NAME"
  LINK="$SITES_ENABLED/$NAME"
  EXISTS=0; [ -f "$TARGET" ] && EXISTS=1
else
  if [ "$ENABLED_SET" = "1" ]; then
    if [ "$ENABLED_V" = "1" ]; then TARGET="$ENABLED_PATH"; else TARGET="$DISABLED_PATH"; fi
  else
    if [ -f "$DISABLED_PATH" ] && [ ! -f "$ENABLED_PATH" ]; then TARGET="$DISABLED_PATH"; else TARGET="$ENABLED_PATH"; fi
  fi
  EXISTS=0; { [ -f "$ENABLED_PATH" ] || [ -f "$DISABLED_PATH" ]; } && EXISTS=1
fi
if [ "$CREATE" = "1" ] && [ "$OVERWRITE" != "1" ] && [ "$EXISTS" = "1" ]; then
  echo 'NEBULA_EXISTS'
  rm -f -- "$TMP"
  exit 10
fi
$SUDO mkdir -p "$SITES_AVAIL" "$SITES_ENABLED" "$CONF_D" "$BACKUP_DIR" || { rm -f -- "$TMP"; echo 'NEBULA_MKDIR_FAIL'; exit 13; }
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
BACKUP=''
HAD_OLD=0
LINK_OLD=''
LINK_OLD_EXISTS=0
HAD_EN=0; BACKUP_EN=''
HAD_DIS=0; BACKUP_DIS=''
if [ "$SCOPE" = "sites-available" ]; then
  if [ -f "$TARGET" ]; then
    BACKUP="$BACKUP_DIR/$TS-$NAME"
    $SUDO cp -a -- "$TARGET" "$BACKUP" || { rm -f -- "$TMP"; echo 'NEBULA_BACKUP_FAIL'; exit 13; }
    HAD_OLD=1
  fi
  if [ -L "$LINK" ]; then
    LINK_OLD=$(readlink "$LINK" 2>/dev/null || true)
    LINK_OLD_EXISTS=1
  fi
else
  if [ -f "$ENABLED_PATH" ]; then
    BACKUP_EN="$BACKUP_DIR/$TS-$NAME.conf"
    $SUDO cp -a -- "$ENABLED_PATH" "$BACKUP_EN" || { rm -f -- "$TMP"; echo 'NEBULA_BACKUP_FAIL'; exit 13; }
    HAD_EN=1
  fi
  if [ -f "$DISABLED_PATH" ]; then
    BACKUP_DIS="$BACKUP_DIR/$TS-$NAME.conf.disabled"
    $SUDO cp -a -- "$DISABLED_PATH" "$BACKUP_DIS" || { rm -f -- "$TMP"; echo 'NEBULA_BACKUP_FAIL'; exit 13; }
    HAD_DIS=1
  fi
fi
$SUDO install -m 644 -- "$TMP" "$TARGET" || { rm -f -- "$TMP"; echo 'NEBULA_INSTALL_FAIL'; exit 13; }
rm -f -- "$TMP"
if [ "$SCOPE" = "conf.d" ]; then
  if [ "$TARGET" = "$ENABLED_PATH" ] && [ -f "$DISABLED_PATH" ]; then
    $SUDO rm -f -- "$DISABLED_PATH"
    if [ "$HAD_DIS" = "1" ]; then HAD_DIS_BACKUP="$BACKUP_DIS"; fi
    HAD_DIS=1
  fi
  if [ "$TARGET" = "$DISABLED_PATH" ] && [ -f "$ENABLED_PATH" ]; then
    $SUDO rm -f -- "$ENABLED_PATH"
    if [ "$HAD_EN" = "1" ]; then HAD_EN_BACKUP="$BACKUP_EN"; fi
    HAD_EN=1
  fi
  BACKUP="$BACKUP_EN"
  [ -z "$BACKUP" ] && BACKUP="$BACKUP_DIS"
else
  if [ "$ENABLED_SET" = "1" ]; then
    if [ "$ENABLED_V" = "1" ]; then
      $SUDO ln -sfn -- "$TARGET" "$LINK" || { echo 'NEBULA_LINK_FAIL'; exit 13; }
    else
      $SUDO rm -f -- "$LINK"
    fi
  fi
fi
OUT=$($SUDO nginx -t 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  if [ "$SCOPE" = "sites-available" ]; then
    if [ "$HAD_OLD" = "1" ]; then $SUDO cp -a -- "$BACKUP" "$TARGET"; else $SUDO rm -f -- "$TARGET"; fi
    if [ "$LINK_OLD_EXISTS" = "1" ]; then $SUDO ln -sfn -- "$LINK_OLD" "$LINK"; else $SUDO rm -f -- "$LINK"; fi
  else
    if [ "$HAD_EN" = "1" ] && [ -n "$BACKUP_EN" ]; then $SUDO cp -a -- "$BACKUP_EN" "$ENABLED_PATH"; else $SUDO rm -f -- "$ENABLED_PATH"; fi
    if [ "$HAD_DIS" = "1" ] && [ -n "$BACKUP_DIS" ]; then $SUDO cp -a -- "$BACKUP_DIS" "$DISABLED_PATH"; else $SUDO rm -f -- "$DISABLED_PATH"; fi
  fi
  printf '%s\n' "$OUT"
  echo 'NEBULA_TEST_FAIL'
  exit 11
fi
`)
	b.WriteString(shReloadSnippet)
	b.WriteString(`echo "NEBULA_BACKUP=$BACKUP"
echo 'NEBULA_OK=1'
`)
	return b.String()
}

type siteToggleParams struct {
	Scope   string
	Name    string
	Enabled bool
	Reload  bool
}

// buildSiteToggleScript enables/disables a site (sites-enabled symlink for
// sites-available, .conf <-> .conf.disabled rename for conf.d) with rollback.
func buildSiteToggleScript(p siteToggleParams) string {
	enabled, reload := "0", "0"
	if p.Enabled {
		enabled = "1"
	}
	if p.Reload {
		reload = "1"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "SCOPE=%s\nNAME=%s\nENABLED=%s\nRELOAD=%s\n", ShellQuote(p.Scope), ShellQuote(p.Name), enabled, reload)
	b.WriteString(`SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
if [ "$SCOPE" = "sites-available" ]; then
  TARGET="$SITES_AVAIL/$NAME"
  LINK="$SITES_ENABLED/$NAME"
  if [ ! -f "$TARGET" ]; then echo 'NEBULA_NOTFOUND'; exit 10; fi
  $SUDO mkdir -p "$SITES_ENABLED" || exit 13
  LINK_OLD_EXISTS=0; LINK_OLD=''
  if [ -L "$LINK" ]; then LINK_OLD=$(readlink "$LINK" 2>/dev/null || true); LINK_OLD_EXISTS=1; fi
  if [ "$ENABLED" = "1" ]; then
    $SUDO ln -sfn -- "$TARGET" "$LINK" || { echo 'NEBULA_LINK_FAIL'; exit 13; }
  else
    $SUDO rm -f -- "$LINK"
  fi
  OUT=$($SUDO nginx -t 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    if [ "$LINK_OLD_EXISTS" = "1" ]; then $SUDO ln -sfn -- "$LINK_OLD" "$LINK"; else $SUDO rm -f -- "$LINK"; fi
    printf '%s\n' "$OUT"
    echo 'NEBULA_TEST_FAIL'
    exit 11
  fi
else
  EN="$CONF_D/$NAME.conf"
  DIS="$CONF_D/$NAME.conf.disabled"
  if [ "$ENABLED" = "1" ]; then
    if [ -f "$EN" ]; then
      :
    elif [ -f "$DIS" ]; then
      $SUDO mv -- "$DIS" "$EN" || { echo 'NEBULA_MOVE_FAIL'; exit 13; }
    else
      echo 'NEBULA_NOTFOUND'; exit 10
    fi
  else
    if [ -f "$DIS" ]; then
      :
    elif [ -f "$EN" ]; then
      $SUDO mv -- "$EN" "$DIS" || { echo 'NEBULA_MOVE_FAIL'; exit 13; }
    else
      echo 'NEBULA_NOTFOUND'; exit 10
    fi
  fi
  OUT=$($SUDO nginx -t 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    if [ "$ENABLED" = "1" ]; then
      [ -f "$DIS" ] || $SUDO mv -- "$EN" "$DIS"
    else
      [ -f "$EN" ] || $SUDO mv -- "$DIS" "$EN"
    fi
    printf '%s\n' "$OUT"
    echo 'NEBULA_TEST_FAIL'
    exit 11
  fi
fi
`)
	b.WriteString(shReloadSnippet)
	b.WriteString("echo 'NEBULA_OK=1'\n")
	return b.String()
}

type siteDeleteParams struct {
	Scope  string
	Name   string
	Reload bool
}

// buildSiteDeleteScript backs up and deletes a site with rollback on nginx -t
// failure. The backup copy is always created before removal.
func buildSiteDeleteScript(p siteDeleteParams) string {
	reload := "0"
	if p.Reload {
		reload = "1"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "SCOPE=%s\nNAME=%s\nRELOAD=%s\n", ShellQuote(p.Scope), ShellQuote(p.Name), reload)
	b.WriteString(`SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
BACKUP_DIR=/etc/nginx/.nebula-backups
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
$SUDO mkdir -p "$BACKUP_DIR" || exit 13
if [ "$SCOPE" = "sites-available" ]; then
  TARGET="$SITES_AVAIL/$NAME"
  LINK="$SITES_ENABLED/$NAME"
  LINK_OLD_EXISTS=0; LINK_OLD=''
  if [ -L "$LINK" ]; then LINK_OLD=$(readlink "$LINK" 2>/dev/null || true); LINK_OLD_EXISTS=1; fi
  if [ ! -f "$TARGET" ] && [ "$LINK_OLD_EXISTS" = "0" ]; then echo 'NEBULA_NOTFOUND'; exit 10; fi
  BACKUP=''
  if [ -f "$TARGET" ]; then
    BACKUP="$BACKUP_DIR/$TS-$NAME"
    $SUDO cp -a -- "$TARGET" "$BACKUP" || { echo 'NEBULA_BACKUP_FAIL'; exit 13; }
  fi
  $SUDO rm -f -- "$LINK"
  $SUDO rm -f -- "$TARGET"
  OUT=$($SUDO nginx -t 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    if [ "$LINK_OLD_EXISTS" = "1" ]; then $SUDO ln -sfn -- "$LINK_OLD" "$LINK"; fi
    if [ -f "$BACKUP" ]; then $SUDO cp -a -- "$BACKUP" "$TARGET"; fi
    printf '%s\n' "$OUT"
    echo 'NEBULA_TEST_FAIL'
    exit 11
  fi
else
  EN="$CONF_D/$NAME.conf"
  DIS="$CONF_D/$NAME.conf.disabled"
  if [ ! -f "$EN" ] && [ ! -f "$DIS" ]; then echo 'NEBULA_NOTFOUND'; exit 10; fi
  BACKUP=''
  if [ -f "$EN" ]; then
    BACKUP="$BACKUP_DIR/$TS-$NAME.conf"
    $SUDO cp -a -- "$EN" "$BACKUP" || { echo 'NEBULA_BACKUP_FAIL'; exit 13; }
  fi
  if [ -f "$DIS" ]; then
    if [ -z "$BACKUP" ]; then BACKUP="$BACKUP_DIR/$TS-$NAME.conf.disabled"; fi
    $SUDO cp -a -- "$DIS" "$BACKUP_DIR/$TS-$NAME.conf.disabled" || { echo 'NEBULA_BACKUP_FAIL'; exit 13; }
  fi
  $SUDO rm -f -- "$EN"
  $SUDO rm -f -- "$DIS"
  OUT=$($SUDO nginx -t 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    if [ -f "$BACKUP_DIR/$TS-$NAME.conf" ]; then $SUDO cp -a -- "$BACKUP_DIR/$TS-$NAME.conf" "$EN"; fi
    if [ -f "$BACKUP_DIR/$TS-$NAME.conf.disabled" ]; then $SUDO cp -a -- "$BACKUP_DIR/$TS-$NAME.conf.disabled" "$DIS"; fi
    printf '%s\n' "$OUT"
    echo 'NEBULA_TEST_FAIL'
    exit 11
  fi
fi
`)
	b.WriteString(shReloadSnippet)
	b.WriteString(`echo "NEBULA_BACKUP=$BACKUP"
echo 'NEBULA_OK=1'
`)
	return b.String()
}

// buildConfigReadScript reads nginx.conf and lists the latest backups.
const configReadScript = shSudoCheck + `if [ ! -f /etc/nginx/nginx.conf ]; then echo 'NEBULA_NOTFOUND'; exit 0; fi
echo 'NEBULA_CONTENT_BEGIN'
$SUDO cat -- /etc/nginx/nginx.conf | base64 | tr -d '\n'
echo
echo 'NEBULA_CONTENT_END'
echo 'NEBULA_BACKUPS_BEGIN'
$SUDO ls -1t /etc/nginx/.nebula-backups 2>/dev/null | head -n 40
echo 'NEBULA_BACKUPS_END'
`

// buildConfigSaveScript saves nginx.conf with backup, test and rollback.
func buildConfigSaveScript(tmpPath string, reload bool) string {
	r := "0"
	if reload {
		r = "1"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "TMP=%s\nRELOAD=%s\n", ShellQuote(tmpPath), r)
	b.WriteString(`TARGET=/etc/nginx/nginx.conf
BACKUP_DIR=/etc/nginx/.nebula-backups
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
$SUDO mkdir -p "$BACKUP_DIR" || { rm -f -- "$TMP"; echo 'NEBULA_BACKUP_FAIL'; exit 13; }
BACKUP="$BACKUP_DIR/$TS-nginx.conf"
$SUDO cp -a -- "$TARGET" "$BACKUP" || { rm -f -- "$TMP"; echo 'NEBULA_BACKUP_FAIL'; exit 13; }
$SUDO install -m 644 -- "$TMP" "$TARGET" || { rm -f -- "$TMP"; echo 'NEBULA_INSTALL_FAIL'; exit 13; }
rm -f -- "$TMP"
OUT=$($SUDO nginx -t 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  $SUDO cp -a -- "$BACKUP" "$TARGET"
  printf '%s\n' "$OUT"
  echo 'NEBULA_TEST_FAIL'
  exit 11
fi
`)
	b.WriteString(shReloadSnippet)
	b.WriteString(`echo "NEBULA_BACKUP=$BACKUP"
echo 'NEBULA_OK=1'
`)
	return b.String()
}

// buildLogsScript tails a log file. path is validated to be an absolute path
// without newlines and is single-quoted before interpolation.
func buildLogsScript(path string, lines int) string {
	return shSudoCheck + fmt.Sprintf(`P=%s
if ! $SUDO test -f "$P"; then echo 'NEBULA_LOG_MISSING'; exit 0; fi
echo 'NEBULA_LOG_PATH_BEGIN'
printf '%%s\n' "$P"
echo 'NEBULA_LOG_PATH_END'
$SUDO tail -n %d -- "$P"
`, ShellQuote(path), lines)
}

// serviceScript runs a systemctl action (or nginx -t) capturing combined output.
func serviceScript(action string) string {
	var cmd string
	switch action {
	case "test":
		cmd = `$SUDO nginx -t`
	default:
		cmd = `$SUDO systemctl ` + action + ` nginx`
	}
	return shSudoCheck + fmt.Sprintf("OUT=$(%s 2>&1); RC=$?\necho 'NEBULA_OUT_BEGIN'\nprintf '%%s\\n' \"$OUT\"\necho 'NEBULA_OUT_END'\necho \"NEBULA_RC=$RC\"\nexit $RC\n", cmd)
}
