package nginxwiz

import (
	"strings"
	"time"
)

// runtimesScript detects runtimes on the target host in a single SSH round trip.
// Every line is emitted as `NEBULA_RT|key|value`; values never contain `|` or newlines.
const runtimesScript = `
emit() { printf 'NEBULA_RT|%s|%s\n' "$1" "$2"; }
if [ -r /etc/os-release ]; then
  . /etc/os-release 2>/dev/null || true
  emit os "${ID:-$(uname -s | tr '[:upper:]' '[:lower:]')}"
  emit distro "${PRETTY_NAME:-${ID:-}}"
else
  emit os "$(uname -s | tr '[:upper:]' '[:lower:]')"
  emit distro ""
fi
if [ "$(id -u)" = "0" ]; then emit sudo root
elif sudo -n true 2>/dev/null; then emit sudo passwordless
else emit sudo none; fi
if [ -d /run/systemd/system ] || [ "$(ps -p 1 -o comm= 2>/dev/null | head -n 1)" = "systemd" ]; then emit systemd 1; else emit systemd 0; fi

if command -v nginx >/dev/null 2>&1; then
  emit nginx_installed 1
  emit nginx_version "$(nginx -v 2>&1 | head -n 1 | tr '|' ' ')"
  ACT=$(systemctl is-active nginx 2>/dev/null | head -n 1 || true)
  emit nginx_active "$ACT"
else
  emit nginx_installed 0
fi

if command -v node >/dev/null 2>&1; then
  emit node_installed 1
  emit node_bin "$(command -v node)"
  emit node_version "$(node -v 2>&1 | head -n 1)"
else
  emit node_installed 0
fi

if command -v java >/dev/null 2>&1; then
  emit java_installed 1
  emit java_bin "$(command -v java)"
  emit java_version "$(java -version 2>&1 | head -n 1 | tr '|' ' ')"
else
  emit java_installed 0
fi

if command -v go >/dev/null 2>&1; then
  emit go_installed 1
  emit go_bin "$(command -v go)"
  emit go_version "$(go version 2>&1 | head -n 1)"
else
  emit go_installed 0
fi

if command -v python3 >/dev/null 2>&1; then
  emit python3_installed 1
  emit python3_bin "$(command -v python3)"
  emit python3_version "$(python3 --version 2>&1 | head -n 1)"
else
  emit python3_installed 0
fi

if command -v pm2 >/dev/null 2>&1; then emit pm2_installed 1; else emit pm2_installed 0; fi

# PHP-FPM detection
FPM_BIN=''
for b in php-fpm php-fpm8.4 php-fpm8.3 php-fpm8.2 php-fpm8.1 php-fpm8.0 php-fpm7.4 php-fpm7.3; do
  if command -v "$b" >/dev/null 2>&1; then FPM_BIN="$b"; break; fi
done
if [ -z "$FPM_BIN" ]; then
  for f in /usr/sbin/php-fpm /usr/sbin/php-fpm8.* /usr/sbin/php-fpm7.* /usr/bin/php-fpm /usr/bin/php-fpm8.*; do
    if [ -x "$f" ]; then FPM_BIN="$f"; break; fi
  done
fi
FPM_VER=''
if [ -n "$FPM_BIN" ]; then
  emit php_installed 1
  base=$(basename "$FPM_BIN")
  case "$base" in
    php-fpm[0-9]*) FPM_VER="${base#php-fpm}" ;;
  esac
  if [ -z "$FPM_VER" ]; then
    FPM_VER=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)
  fi
  if [ -z "$FPM_VER" ]; then
    FPM_VER=$("$FPM_BIN" -v 2>&1 | head -n 1 | sed -n 's/^PHP \([0-9]*\.[0-9]*\).*/\1/p')
  fi
  emit php_version "$FPM_VER"
else
  emit php_installed 0
fi
# fpm service name
SVC=$(systemctl list-unit-files --type=service --no-legend 2>/dev/null | awk '{print $1}' | grep -E '^php[0-9.]*-fpm\.service$' | head -n 1 || true)
if [ -n "$SVC" ]; then emit php_service "$SVC"; elif [ -n "$FPM_VER" ]; then emit php_service "php${FPM_VER}-fpm.service"; fi
# fpm socket
SOCK=''
for s in /run/php/php*-fpm.sock; do
  if [ -S "$s" ]; then SOCK="$s"; break; fi
done
if [ -n "$SOCK" ]; then emit php_sock "$SOCK"; fi

# Site count: sites-enabled entries + conf.d/*.conf
SC=0
for f in /etc/nginx/sites-enabled/*; do [ -e "$f" ] || [ -L "$f" ] && SC=$((SC+1)); done 2>/dev/null
for f in /etc/nginx/conf.d/*.conf; do [ -e "$f" ] && SC=$((SC+1)); done 2>/dev/null
emit sites_count "$SC"
echo 'NEBULA_RT_END'
`

// ParseRuntimesOutput parses the output of runtimesScript. Exported for tests.
func ParseRuntimesOutput(out string) *RuntimesResult {
	rt := &RuntimesResult{Sudo: "none"}
	kv := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(line, "NEBULA_RT|") {
			continue
		}
		parts := strings.SplitN(line, "|", 3)
		if len(parts) < 3 {
			continue
		}
		kv[parts[1]] = parts[2]
	}
	rt.OS = kv["os"]
	if rt.OS == "" {
		rt.OS = "linux"
	}
	rt.Distro = kv["distro"]
	if s := kv["sudo"]; s != "" {
		rt.Sudo = s
	}
	rt.Systemd = kv["systemd"] == "1"
	rt.Nginx.Installed = kv["nginx_installed"] == "1"
	rt.Nginx.Version = strings.TrimSpace(kv["nginx_version"])
	act := strings.TrimSpace(kv["nginx_active"])
	rt.Nginx.Running = act == "active" || act == "reloading"
	if kv["node_installed"] == "1" {
		rt.Node = RuntimeBin{Installed: true, Version: strings.TrimSpace(kv["node_version"]), BinPath: kv["node_bin"]}
	}
	if kv["java_installed"] == "1" {
		rt.Java = RuntimeBin{Installed: true, Version: strings.TrimSpace(kv["java_version"]), BinPath: kv["java_bin"]}
	}
	if kv["go_installed"] == "1" {
		rt.Go = RuntimeBin{Installed: true, Version: strings.TrimSpace(kv["go_version"]), BinPath: kv["go_bin"]}
	}
	if kv["python3_installed"] == "1" {
		rt.Python3 = RuntimeBin{Installed: true, Version: strings.TrimSpace(kv["python3_version"]), BinPath: kv["python3_bin"]}
	}
	rt.PM2.Installed = kv["pm2_installed"] == "1"
	if kv["php_installed"] == "1" {
		rt.PHP = PHPRuntime{
			Installed:  true,
			Version:    strings.TrimSpace(kv["php_version"]),
			FPMService: kv["php_service"],
			FPMSock:    kv["php_sock"],
		}
	}
	count := 0
	for _, ch := range kv["sites_count"] {
		if ch < '0' || ch > '9' {
			count = -1
			break
		}
		count = count*10 + int(ch-'0')
	}
	if count < 0 {
		count = 0
	}
	rt.Sites.Count = count
	return rt
}

// GetRuntimes detects runtimes on the target host.
func GetRuntimes(r Runner, hostID string) (*RuntimesResult, error) {
	res, err := execChecked(r, runtimesScript, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 && !strings.Contains(res.Stdout, "NEBULA_RT_END") {
		return nil, &OpError{Status: 502, Msg: "检测目标主机运行环境失败", Details: strings.TrimSpace(res.Stdout + res.Stderr)}
	}
	rt := ParseRuntimesOutput(res.Stdout)
	rt.HostID = hostID
	return rt, nil
}
