package ngssl

import (
	"fmt"
	"strings"
)

// All remote shell scripts are built exclusively from validated, single-quoted
// values (ShellQuote) and base64 payloads delivered via stdin. Config and
// private-key content never touches the shell command line.

const shSudoCheck = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
`

// b64Line emits a shell snippet that prints "NAME=<base64 of $VAR>" on one line.
func b64Marker(name, varName string) string {
	return fmt.Sprintf("printf '%%s=%%s\\n' %s \"$(printf '%%s' \"$%s\" | base64 -w0)\"\n", ShellQuote(name), varName)
}

// overviewDumpScript lists sites-enabled links and dumps every nginx site
// config (sites-available, conf.d, nginx.conf) as base64.
const overviewDumpScript = `SUDO=''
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
if [ -f /etc/nginx/nginx.conf ]; then
  sz=$(stat -c '%s' -- /etc/nginx/nginx.conf 2>/dev/null || echo 0)
  echo "NEBULA_FILE|nginx.conf|nginx.conf|$sz|0"
  if [ "$sz" -le 262144 ]; then
    $SUDO cat -- /etc/nginx/nginx.conf 2>/dev/null | base64 | tr -d '\n'
  fi
  echo
  echo "NEBULA_FILE_END"
fi
`

// certInspectScript inspects certificates (openssl x509), tests nginx config,
// and probes certbot / acme.sh / certbot.timer in one round trip.
func certInspectScript(certPaths []string) string {
	var b strings.Builder
	b.WriteString(shSudoCheck)
	b.WriteString(`echo "NEBULA_TEST_BEGIN"
TOUT=$($SUDO nginx -t 2>&1); TRC=$?
echo "NEBULA_TEST_RC=$TRC"
printf 'NEBULA_TEST_OUT_B64=%s\n' "$(printf '%s' "$TOUT" | base64 -w0)"
echo "NEBULA_TEST_END"
`)
	b.WriteString(`
if command -v certbot >/dev/null 2>&1; then
  CV=$(certbot --version 2>&1 | head -n 1)
  echo "NEBULA_CERTBOT=1"
  printf 'NEBULA_CERTBOT_VERSION_B64=%s\n' "$(printf '%s' "$CV" | base64 -w0)"
else
  echo "NEBULA_CERTBOT=0"
fi
TIMER_EN=$(systemctl is-enabled certbot.timer 2>/dev/null | head -n 1 || true)
TIMER_ACT=$(systemctl is-active certbot.timer 2>/dev/null | head -n 1 || true)
echo "NEBULA_TIMER_ENABLED=$(printf '%s' "${TIMER_EN:-unknown}" | tr -d '\n')"
echo "NEBULA_TIMER_ACTIVE=$(printf '%s' "${TIMER_ACT:-unknown}" | tr -d '\n')"
if command -v acme.sh >/dev/null 2>&1 || [ -x /root/.acme.sh/acme.sh ] || [ -x "$HOME/.acme.sh/acme.sh" ]; then
  echo "NEBULA_ACME=1"
else
  echo "NEBULA_ACME=0"
fi
`)
	for _, p := range certPaths {
		if !ValidateCertPath(p) {
			continue
		}
		q := ShellQuote(p)
		fmt.Fprintf(&b, `if ! $SUDO test -e %s; then
  echo "NEBULA_CERT|%s|MISSING"
elif ! $SUDO test -r %s; then
  echo "NEBULA_CERT|%s|UNREADABLE"
else
  COUT=$($SUDO openssl x509 -in %s -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null); CRC=$?
  if [ "$CRC" != "0" ] || [ -z "$COUT" ]; then
    echo "NEBULA_CERT|%s|INVALID"
  else
    printf 'NEBULA_CERT|%s|OK|%%s\n' "$(printf '%%s' "$COUT" | base64 -w0)"
  fi
fi
`, q, p, q, p, q, q, p)
	}
	return b.String()
}

// buildSelfSignedIssueScript generates a self-signed certificate into
// sslDir/{cert.pem,privkey.pem}, installs the rewritten site config (from
// stdin) with backup, nginx -t and rollback, then reloads nginx.
type selfSignedParams struct {
	SitePath string
	SSLDir   string
	CertPath string
	KeyPath  string
	Subject  string // e.g. /CN=example.com
	SAN      string // e.g. DNS:example.com,DNS:www.example.com
	Days     int
	Reload   bool
}

func buildSelfSignedIssueScript(p selfSignedParams) string {
	reload := "0"
	if p.Reload {
		reload = "1"
	}
	days := p.Days
	if days <= 0 {
		days = 365
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, `SITE_PATH=%s
SSL_DIR=%s
CERT_PATH=%s
KEY_PATH=%s
SUBJ=%s
SAN=%s
DAYS=%d
RELOAD=%s
BACKUP_DIR=/etc/nginx/.nebula-backups
`,
		ShellQuote(p.SitePath), ShellQuote(p.SSLDir), ShellQuote(p.CertPath), ShellQuote(p.KeyPath),
		ShellQuote(p.Subject), ShellQuote(p.SAN), days, reload)
	b.WriteString(`MKTMP=$(mktemp -d /tmp/nebula-ngssl.XXXXXX) || { echo NEBULA_TMP_FAIL; exit 13; }
chmod 700 "$MKTMP"
trap 'rm -rf -- "$MKTMP"' EXIT
umask 077
cat > "$MKTMP/conf"
if [ ! -s "$MKTMP/conf" ]; then echo NEBULA_EMPTY_CONF; exit 14; fi
if ! $SUDO test -f "$SITE_PATH"; then echo NEBULA_SITE_MISSING; exit 10; fi
$SUDO mkdir -p "$BACKUP_DIR" || { echo NEBULA_MKDIR_FAIL; exit 13; }
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
BACKUP="$BACKUP_DIR/$TS-$(basename "$SITE_PATH")"
$SUDO cp -a -- "$SITE_PATH" "$BACKUP" || { echo NEBULA_BACKUP_FAIL; exit 13; }
SSL_DIR_EXISTED=0; $SUDO test -d "$SSL_DIR" && SSL_DIR_EXISTED=1
HAD_OLD_CERT=0; HAD_OLD_KEY=0
if $SUDO test -f "$CERT_PATH"; then $SUDO cp -a -- "$CERT_PATH" "$MKTMP/old-cert.pem" >/dev/null 2>&1 && HAD_OLD_CERT=1; fi
if $SUDO test -f "$KEY_PATH"; then $SUDO cp -a -- "$KEY_PATH" "$MKTMP/old-key.pem" >/dev/null 2>&1 && HAD_OLD_KEY=1; fi
rollback() {
  $SUDO cp -a -- "$BACKUP" "$SITE_PATH" >/dev/null 2>&1 || true
  if [ "$HAD_OLD_CERT" = "1" ]; then $SUDO cp -a -- "$MKTMP/old-cert.pem" "$CERT_PATH" >/dev/null 2>&1 || true; fi
  if [ "$HAD_OLD_KEY" = "1" ]; then $SUDO cp -a -- "$MKTMP/old-key.pem" "$KEY_PATH" >/dev/null 2>&1 || true; fi
  if [ "$SSL_DIR_EXISTED" = "0" ]; then $SUDO rm -rf -- "$SSL_DIR" >/dev/null 2>&1 || true; fi
}
$SUDO mkdir -p "$SSL_DIR" || { echo NEBULA_SSL_DIR_FAIL; exit 15; }
$SUDO chmod 700 "$SSL_DIR" || true
GEN_OUT=$($SUDO openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days "$DAYS" -subj "$SUBJ" -addext "subjectAltName=$SAN" -keyout "$KEY_PATH" -out "$CERT_PATH" 2>&1); GEN_RC=$?
if [ "$GEN_RC" != "0" ] || ! $SUDO test -s "$CERT_PATH" || ! $SUDO test -s "$KEY_PATH"; then
  echo NEBULA_CERTGEN_FAIL
  printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$GEN_OUT" | base64 -w0)"
  rollback
  exit 16
fi
$SUDO chmod 600 "$KEY_PATH" || true
$SUDO chmod 644 "$CERT_PATH" || true
$SUDO install -m 644 -- "$MKTMP/conf" "$SITE_PATH" || { echo NEBULA_WRITE_FAIL; rollback; exit 17; }
TEST_OUT=$($SUDO nginx -t 2>&1); TEST_RC=$?
if [ "$TEST_RC" != "0" ]; then
  rollback
  echo NEBULA_TEST_FAIL
  echo "NEBULA_TEST_RC=$TEST_RC"
  printf 'NEBULA_TEST_OUT_B64=%s\n' "$(printf '%s' "$TEST_OUT" | base64 -w0)"
  exit 11
fi
echo "NEBULA_BACKUP=$BACKUP"
RELOADED=0
ACT=$($SUDO systemctl is-active nginx 2>/dev/null | head -n 1 || true)
if [ "$RELOAD" = "1" ] && { [ "$ACT" = "active" ] || [ "$ACT" = "reloading" ]; }; then
  ROUT=$($SUDO systemctl reload nginx 2>&1); RRC=$?
  if [ "$RRC" != "0" ]; then
    rollback
    echo NEBULA_RELOAD_FAIL
    printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$ROUT" | base64 -w0)"
    exit 12
  fi
  RELOADED=1
fi
echo "NEBULA_RELOADED=$RELOADED"
CINFO=$($SUDO openssl x509 -in "$CERT_PATH" -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null | base64 -w0)
echo "NEBULA_CERT_INFO_B64=$CINFO"
echo NEBULA_OK=1
`)
	return b.String()
}

// buildUploadCertScript validates an uploaded cert/key pair (openssl), writes
// fullchain.pem / privkey.pem (0600), installs the rewritten config and
// rolls back on nginx -t failure.
// stdin: line1=b64(fullchain) line2=b64(privkey) line3=b64(config)
type uploadCertParams struct {
	SitePath string
	SSLDir   string
	CertPath string // fullchain.pem
	KeyPath  string // privkey.pem
	Reload   bool
}

func buildUploadCertScript(p uploadCertParams) string {
	reload := "0"
	if p.Reload {
		reload = "1"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, `SITE_PATH=%s
SSL_DIR=%s
CERT_PATH=%s
KEY_PATH=%s
RELOAD=%s
BACKUP_DIR=/etc/nginx/.nebula-backups
`,
		ShellQuote(p.SitePath), ShellQuote(p.SSLDir), ShellQuote(p.CertPath), ShellQuote(p.KeyPath), reload)
	b.WriteString(`MKTMP=$(mktemp -d /tmp/nebula-ngssl.XXXXXX) || { echo NEBULA_TMP_FAIL; exit 13; }
chmod 700 "$MKTMP"
trap 'rm -rf -- "$MKTMP"' EXIT
umask 077
cat > "$MKTMP/in"
sed -n '1p' "$MKTMP/in" | base64 -d > "$MKTMP/fullchain.pem" 2>/dev/null || { echo NEBULA_DECODE_FAIL; exit 18; }
sed -n '2p' "$MKTMP/in" | base64 -d > "$MKTMP/privkey.pem" 2>/dev/null || { echo NEBULA_DECODE_FAIL; exit 18; }
sed -n '3p' "$MKTMP/in" | base64 -d > "$MKTMP/conf" 2>/dev/null || { echo NEBULA_DECODE_FAIL; exit 18; }
if [ ! -s "$MKTMP/fullchain.pem" ] || [ ! -s "$MKTMP/privkey.pem" ] || [ ! -s "$MKTMP/conf" ]; then echo NEBULA_EMPTY_INPUT; exit 14; fi
if ! $SUDO test -f "$SITE_PATH"; then echo NEBULA_SITE_MISSING; exit 10; fi
C_OUT=$($SUDO openssl x509 -in "$MKTMP/fullchain.pem" -noout -subject 2>&1); C_RC=$?
if [ "$C_RC" != "0" ]; then
  echo NEBULA_BAD_CERT
  printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$C_OUT" | base64 -w0)"
  exit 20
fi
K_OUT=$($SUDO openssl pkey -in "$MKTMP/privkey.pem" -noout -passin pass: 2>&1); K_RC=$?
if [ "$K_RC" != "0" ]; then
  echo NEBULA_BAD_KEY
  printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$K_OUT" | base64 -w0)"
  exit 21
fi
CPUB=$($SUDO openssl x509 -in "$MKTMP/fullchain.pem" -pubkey -noout 2>/dev/null | sha256sum | awk '{print $1}')
KPUB=$($SUDO openssl pkey -in "$MKTMP/privkey.pem" -pubout -passin pass: 2>/dev/null | sha256sum | awk '{print $1}')
if [ -z "$CPUB" ] || [ "$CPUB" != "$KPUB" ]; then
  echo NEBULA_KEY_MISMATCH
  exit 22
fi
CINFO=$($SUDO openssl x509 -in "$MKTMP/fullchain.pem" -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null | base64 -w0)
echo "NEBULA_CERT_INFO_B64=$CINFO"
$SUDO mkdir -p "$BACKUP_DIR" || { echo NEBULA_MKDIR_FAIL; exit 13; }
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
BACKUP="$BACKUP_DIR/$TS-$(basename "$SITE_PATH")"
$SUDO cp -a -- "$SITE_PATH" "$BACKUP" || { echo NEBULA_BACKUP_FAIL; exit 13; }
SSL_DIR_EXISTED=0; $SUDO test -d "$SSL_DIR" && SSL_DIR_EXISTED=1
HAD_OLD_CERT=0; HAD_OLD_KEY=0
if $SUDO test -f "$CERT_PATH"; then $SUDO cp -a -- "$CERT_PATH" "$MKTMP/old-cert.pem" >/dev/null 2>&1 && HAD_OLD_CERT=1; fi
if $SUDO test -f "$KEY_PATH"; then $SUDO cp -a -- "$KEY_PATH" "$MKTMP/old-key.pem" >/dev/null 2>&1 && HAD_OLD_KEY=1; fi
rollback() {
  $SUDO cp -a -- "$BACKUP" "$SITE_PATH" >/dev/null 2>&1 || true
  if [ "$HAD_OLD_CERT" = "1" ]; then $SUDO cp -a -- "$MKTMP/old-cert.pem" "$CERT_PATH" >/dev/null 2>&1 || true; fi
  if [ "$HAD_OLD_KEY" = "1" ]; then $SUDO cp -a -- "$MKTMP/old-key.pem" "$KEY_PATH" >/dev/null 2>&1 || true; fi
  if [ "$SSL_DIR_EXISTED" = "0" ]; then $SUDO rm -rf -- "$SSL_DIR" >/dev/null 2>&1 || true; fi
}
$SUDO mkdir -p "$SSL_DIR" || { echo NEBULA_SSL_DIR_FAIL; exit 15; }
$SUDO chmod 700 "$SSL_DIR" || true
$SUDO install -m 644 -- "$MKTMP/fullchain.pem" "$CERT_PATH" || { echo NEBULA_WRITE_FAIL; rollback; exit 17; }
$SUDO install -m 600 -- "$MKTMP/privkey.pem" "$KEY_PATH" || { echo NEBULA_WRITE_FAIL; rollback; exit 17; }
$SUDO install -m 644 -- "$MKTMP/conf" "$SITE_PATH" || { echo NEBULA_WRITE_FAIL; rollback; exit 17; }
TEST_OUT=$($SUDO nginx -t 2>&1); TEST_RC=$?
if [ "$TEST_RC" != "0" ]; then
  rollback
  echo NEBULA_TEST_FAIL
  echo "NEBULA_TEST_RC=$TEST_RC"
  printf 'NEBULA_TEST_OUT_B64=%s\n' "$(printf '%s' "$TEST_OUT" | base64 -w0)"
  exit 11
fi
echo "NEBULA_BACKUP=$BACKUP"
RELOADED=0
ACT=$($SUDO systemctl is-active nginx 2>/dev/null | head -n 1 || true)
if [ "$RELOAD" = "1" ] && { [ "$ACT" = "active" ] || [ "$ACT" = "reloading" ]; }; then
  ROUT=$($SUDO systemctl reload nginx 2>&1); RRC=$?
  if [ "$RRC" != "0" ]; then
    rollback
    echo NEBULA_RELOAD_FAIL
    printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$ROUT" | base64 -w0)"
    exit 12
  fi
  RELOADED=1
fi
echo "NEBULA_RELOADED=$RELOADED"
echo NEBULA_OK=1
`)
	return b.String()
}

// applyConfigParams is used for force-https toggles and removing SSL config.
type applyConfigParams struct {
	SitePath  string
	Reload    bool
	RemoveDir string // optional /etc/nginx/ssl/<name> dir to delete after success
}

// buildApplyConfigScript installs a rewritten site config read from stdin with
// backup, nginx -t validation, rollback and reload.
func buildApplyConfigScript(p applyConfigParams) string {
	reload := "0"
	if p.Reload {
		reload = "1"
	}
	removeDirExpr := "REMOVE_DIR=''"
	if p.RemoveDir != "" {
		removeDirExpr = "REMOVE_DIR=" + ShellQuote(p.RemoveDir)
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "SITE_PATH=%s\nRELOAD=%s\n%s\nBACKUP_DIR=/etc/nginx/.nebula-backups\n",
		ShellQuote(p.SitePath), reload, removeDirExpr)
	b.WriteString(`MKTMP=$(mktemp -d /tmp/nebula-ngssl.XXXXXX) || { echo NEBULA_TMP_FAIL; exit 13; }
chmod 700 "$MKTMP"
trap 'rm -rf -- "$MKTMP"' EXIT
umask 077
cat > "$MKTMP/conf"
if [ ! -s "$MKTMP/conf" ]; then echo NEBULA_EMPTY_CONF; exit 14; fi
if ! $SUDO test -f "$SITE_PATH"; then echo NEBULA_SITE_MISSING; exit 10; fi
$SUDO mkdir -p "$BACKUP_DIR" || { echo NEBULA_MKDIR_FAIL; exit 13; }
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
BACKUP="$BACKUP_DIR/$TS-$(basename "$SITE_PATH")"
$SUDO cp -a -- "$SITE_PATH" "$BACKUP" || { echo NEBULA_BACKUP_FAIL; exit 13; }
rollback() {
  $SUDO cp -a -- "$BACKUP" "$SITE_PATH" >/dev/null 2>&1 || true
}
$SUDO install -m 644 -- "$MKTMP/conf" "$SITE_PATH" || { echo NEBULA_WRITE_FAIL; rollback; exit 17; }
TEST_OUT=$($SUDO nginx -t 2>&1); TEST_RC=$?
if [ "$TEST_RC" != "0" ]; then
  rollback
  echo NEBULA_TEST_FAIL
  echo "NEBULA_TEST_RC=$TEST_RC"
  printf 'NEBULA_TEST_OUT_B64=%s\n' "$(printf '%s' "$TEST_OUT" | base64 -w0)"
  exit 11
fi
echo "NEBULA_BACKUP=$BACKUP"
RELOADED=0
ACT=$($SUDO systemctl is-active nginx 2>/dev/null | head -n 1 || true)
if [ "$RELOAD" = "1" ] && { [ "$ACT" = "active" ] || [ "$ACT" = "reloading" ]; }; then
  ROUT=$($SUDO systemctl reload nginx 2>&1); RRC=$?
  if [ "$RRC" != "0" ]; then
    rollback
    echo NEBULA_RELOAD_FAIL
    printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$ROUT" | base64 -w0)"
    exit 12
  fi
  RELOADED=1
fi
echo "NEBULA_RELOADED=$RELOADED"
if [ -n "$REMOVE_DIR" ]; then
  case "$REMOVE_DIR" in
    /etc/nginx/ssl/*) $SUDO rm -rf -- "$REMOVE_DIR" && echo NEBULA_DIR_REMOVED=1 ;;
    *) echo NEBULA_DIR_REMOVED=0 ;;
  esac
fi
echo NEBULA_OK=1
`)
	return b.String()
}

/* ------------------------------ certbot scripts ------------------------------ */

const certbotProbeScript = `SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
if command -v certbot >/dev/null 2>&1; then
  echo "NEBULA_CERTBOT=1"
  CV=$(certbot --version 2>&1 | head -n 1)
  printf 'NEBULA_CERTBOT_VERSION_B64=%s\n' "$(printf '%s' "$CV" | base64 -w0)"
else
  echo "NEBULA_CERTBOT=0"
fi
`

const certbotInstallScript = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
if command -v certbot >/dev/null 2>&1; then
  echo "NEBULA_CERTBOT=1"
  CV=$(certbot --version 2>&1 | head -n 1)
  printf 'NEBULA_CERTBOT_VERSION_B64=%s\n' "$(printf '%s' "$CV" | base64 -w0)"
  echo "NEBULA_ALREADY=1"
  exit 0
fi
echo NEBULA_INSTALLING=1
IOUT=$($SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y certbot 2>&1); IRC=$?
if [ "$IRC" != "0" ]; then
  # apt lists may be stale; refresh once and retry.
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  IOUT2=$($SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y certbot 2>&1); IRC=$?
  IOUT="$IOUT
$IOUT2"
fi
printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$IOUT" | tail -c 12000 | base64 -w0)"
if [ "$IRC" != "0" ]; then
  echo "NEBULA_INSTALL_RC=$IRC"
  exit 30
fi
if command -v certbot >/dev/null 2>&1; then
  echo "NEBULA_CERTBOT=1"
  CV=$(certbot --version 2>&1 | head -n 1)
  printf 'NEBULA_CERTBOT_VERSION_B64=%s\n' "$(printf '%s' "$CV" | base64 -w0)"
else
  echo "NEBULA_CERTBOT=0"
  exit 31
fi
`

type webrootParams struct {
	Email    string
	Webroot  string
	Domains  []string
	Staging  bool
	CertName string
}

// buildWebrootIssueScript runs `certbot certonly --webroot` non-interactively.
func buildWebrootIssueScript(p webrootParams) string {
	domains := make([]string, 0, len(p.Domains)*2)
	for _, d := range p.Domains {
		domains = append(domains, "-d", ShellQuote(d))
	}
	staging := ""
	if p.Staging {
		staging = " --staging"
	}
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, `if ! command -v certbot >/dev/null 2>&1; then echo NEBULA_CERTBOT_MISSING; exit 32; fi
CERT_NAME=%s
EMAIL=%s
WEBROOT=%s
if [ ! -d "$WEBROOT" ]; then $SUDO mkdir -p "$WEBROOT" 2>/dev/null || true; fi
COUT=$($SUDO certbot certonly --non-interactive --agree-tos -m "$EMAIL" --webroot -w "$WEBROOT" --cert-name "$CERT_NAME"%s %s 2>&1); CRC=$?
echo "NEBULA_CERTBOT_RC=$CRC"
printf 'NEBULA_OUT_B64=%%s\n' "$(printf '%%s' "$COUT" | base64 -w0)"
if [ "$CRC" != "0" ]; then echo NEBULA_CERTBOT_FAIL; exit 33; fi
LIVE="/etc/letsencrypt/live/$CERT_NAME"
if [ ! -f "$LIVE/fullchain.pem" ] || [ ! -f "$LIVE/privkey.pem" ]; then echo NEBULA_CERTBOT_NOFILES; exit 34; fi
CINFO=$($SUDO openssl x509 -in "$LIVE/fullchain.pem" -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null | base64 -w0)
echo "NEBULA_CERT_INFO_B64=$CINFO"
echo 'NEBULA_LIVE_DIR=/etc/letsencrypt/live/'"$CERT_NAME"
echo NEBULA_OK=1
`, ShellQuote(p.CertName), ShellQuote(p.Email), ShellQuote(p.Webroot), staging, strings.Join(domains, " "))
	return b.String()
}

// buildCertbotRenewScript renews one lineage or all lineages.
func buildCertbotRenewScript(certName string) string {
	var b strings.Builder
	b.WriteString(shSudoCheck)
	b.WriteString(`if ! command -v certbot >/dev/null 2>&1; then echo NEBULA_CERTBOT_MISSING; exit 32; fi
`)
	if certName != "" {
		fmt.Fprintf(&b, "CERT_NAME=%s\n", ShellQuote(certName))
		b.WriteString(`COUT=$($SUDO certbot renew --non-interactive --cert-name "$CERT_NAME" 2>&1); CRC=$?
`)
	} else {
		b.WriteString(`COUT=$($SUDO certbot renew --non-interactive 2>&1); CRC=$?
`)
	}
	b.WriteString(`echo "NEBULA_CERTBOT_RC=$CRC"
printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$COUT" | base64 -w0)"
if [ "$CRC" != "0" ]; then echo NEBULA_CERTBOT_FAIL; exit 33; fi
echo NEBULA_OK=1
`)
	return b.String()
}

// buildAutoRenewScript enables/disables certbot.timer.
func buildAutoRenewScript(enable bool) string {
	act := "enable"
	if !enable {
		act = "disable"
	}
	return shSudoCheck + `if ! command -v certbot >/dev/null 2>&1 && [ ! -f /lib/systemd/system/certbot.timer ] && [ ! -f /usr/lib/systemd/system/certbot.timer ]; then echo NEBULA_CERTBOT_MISSING; exit 32; fi
OUT=$($SUDO systemctl ` + act + ` --now certbot.timer 2>&1); RC=$?
echo "NEBULA_RC=$RC"
printf 'NEBULA_OUT_B64=%s\n' "$(printf '%s' "$OUT" | base64 -w0)"
EN=$(systemctl is-enabled certbot.timer 2>/dev/null | head -n 1 || true)
AC=$(systemctl is-active certbot.timer 2>/dev/null | head -n 1 || true)
echo "NEBULA_TIMER_ENABLED=$(printf '%s' "${EN:-unknown}" | tr -d '\n')"
echo "NEBULA_TIMER_ACTIVE=$(printf '%s' "${AC:-unknown}" | tr -d '\n')"
if [ "$RC" != "0" ]; then echo NEBULA_TIMER_FAIL; exit 35; fi
echo NEBULA_OK=1
`
}
