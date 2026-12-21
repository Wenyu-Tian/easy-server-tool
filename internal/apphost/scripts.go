package apphost

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

func b64(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

// shSudoCheck determines whether root or passwordless sudo is available and
// exits 97 when neither is usable.
const shSudoCheck = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
`

// shUnitProps is the list of properties requested from `systemctl show`.
const shUnitProps = `-p Id -p ActiveState -p SubState -p UnitFileState -p MainPID -p ActiveEnterTimestamp -p ActiveEnterTimestampMonotonic -p MemoryCurrent -p NRestarts -p ExecMainStatus -p FragmentPath -p LoadState -p CPUUsageNSec -p Result`

// shPollHealthy polls the unit state after start/restart and prints
// NEBULA_HEALTHY=1 when it reaches active, otherwise 0.
const shPollHealthy = `OK=0
i=0
while [ $i -lt 6 ]; do
  STATE=$(systemctl show -p ActiveState --value "$UNIT_NAME" 2>/dev/null | head -n 1)
  SUB=$(systemctl show -p SubState --value "$UNIT_NAME" 2>/dev/null | head -n 1)
  if [ "$STATE" = "active" ]; then OK=1; break; fi
  if [ "$STATE" = "failed" ] || [ "$STATE" = "inactive" ] || [ "$SUB" = "auto-restart" ] || [ "$SUB" = "start-limit-hit" ] || [ "$SUB" = "dead" ]; then break; fi
  sleep 0.25
  i=$((i+1))
done
echo "NEBULA_HEALTHY=$OK"
echo "NEBULA_STATE=$STATE"
echo "NEBULA_SUB=$SUB"
`

const shPropEcho = `echo "NEBULA_PROP_STATE=$(systemctl show -p ActiveState --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
echo "NEBULA_PROP_SUB=$(systemctl show -p SubState --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
echo "NEBULA_PROP_RESULT=$(systemctl show -p Result --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
echo "NEBULA_PROP_PID=$(systemctl show -p MainPID --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
echo "NEBULA_PROP_NRESTARTS=$(systemctl show -p NRestarts --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
echo "NEBULA_PROP_EXECSTATUS=$(systemctl show -p ExecMainStatus --value "$UNIT_NAME" 2>/dev/null | head -n 1)"
`

/* ------------------------------ runtimes probe ------------------------------ */

const probeScript = `if [ "$(id -u)" = "0" ]; then SUDO_CAP='root'; elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then SUDO_CAP='passwordless'; else SUDO_CAP='none'; fi
echo "SUDO=$SUDO_CAP"
echo "USER_NAME=$(id -un 2>/dev/null || true)"
echo "SYSTEMD_PATH=$(command -v systemctl 2>/dev/null || true)"
echo "SYSTEMD_VER=$(systemctl --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"
echo "SYSTEMD_STATE=$(systemctl is-system-running 2>/dev/null | head -n 1 | tr -d '\r' || true)"
NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ]; then
  for p in /home/*/.nvm/versions/node/*/bin/node /root/.nvm/versions/node/*/bin/node /usr/local/bin/node; do [ -x "$p" ] && NODE_BIN="$p" && break; done
fi
echo "NODE_PATH=$NODE_BIN"
if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
  echo "NODE_VER=$("$NODE_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"
  echo "NODE_REAL=$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"
fi
NPM_BIN=$(command -v npm 2>/dev/null || true)
if [ -z "$NPM_BIN" ] && [ -n "$NODE_BIN" ]; then
  ND=$(dirname "$NODE_BIN")
  [ -x "$ND/npm" ] && NPM_BIN="$ND/npm"
  if [ -z "$NPM_BIN" ]; then
    NREAL=$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")
    NRD=$(dirname "$NREAL")
    [ -x "$NRD/npm" ] && NPM_BIN="$NRD/npm"
  fi
fi
echo "NPM_PATH=$NPM_BIN"
if [ -n "$NPM_BIN" ] && [ -x "$NPM_BIN" ]; then echo "NPM_VER=$("$NPM_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"; fi
PM2_BIN=$(command -v pm2 2>/dev/null || true)
if [ -z "$PM2_BIN" ] && [ -n "$NODE_BIN" ]; then
  ND=$(dirname "$NODE_BIN")
  [ -x "$ND/pm2" ] && PM2_BIN="$ND/pm2"
  if [ -z "$PM2_BIN" ]; then
    NREAL=$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")
    NRD=$(dirname "$NREAL")
    [ -x "$NRD/pm2" ] && PM2_BIN="$NRD/pm2"
  fi
fi
if [ -z "$PM2_BIN" ]; then
  for p in /home/*/.nvm/versions/node/*/bin/pm2 /root/.nvm/versions/node/*/bin/pm2; do [ -x "$p" ] && PM2_BIN="$p" && break; done
fi
echo "PM2_PATH=$PM2_BIN"
if [ -n "$PM2_BIN" ] && [ -x "$PM2_BIN" ]; then echo "PM2_VER=$("$PM2_BIN" --version 2>/dev/null | tail -n 1 | tr -d '\r' || true)"; fi
JAVA_BIN=$(command -v java 2>/dev/null || true)
if [ -z "$JAVA_BIN" ]; then
  for p in /usr/lib/jvm/*/bin/java /usr/local/java/*/bin/java /opt/java/*/bin/java /opt/jdk*/bin/java; do [ -x "$p" ] && JAVA_BIN="$p" && break; done
fi
echo "JAVA_PATH=$JAVA_BIN"
if [ -n "$JAVA_BIN" ] && [ -x "$JAVA_BIN" ]; then echo "JAVA_VER=$("$JAVA_BIN" -version 2>&1 | head -n 1 | tr -d '\r' || true)"; fi
GO_BIN=$(command -v go 2>/dev/null || true)
if [ -z "$GO_BIN" ] && [ -x /usr/local/go/bin/go ]; then GO_BIN=/usr/local/go/bin/go; fi
echo "GO_PATH=$GO_BIN"
if [ -n "$GO_BIN" ] && [ -x "$GO_BIN" ]; then echo "GO_VER=$("$GO_BIN" version 2>/dev/null | head -n 1 | tr -d '\r' || true)"; fi
PY_BIN=$(command -v python3 2>/dev/null || true)
if [ -z "$PY_BIN" ] && [ -x /usr/bin/python3 ]; then PY_BIN=/usr/bin/python3; fi
echo "PY_PATH=$PY_BIN"
if [ -n "$PY_BIN" ] && [ -x "$PY_BIN" ]; then echo "PY_VER=$("$PY_BIN" --version 2>&1 | head -n 1 | tr -d '\r' || true)"; fi
PIP_BIN=$(command -v pip3 2>/dev/null || true)
if [ -z "$PIP_BIN" ] && [ -n "$PY_BIN" ] && "$PY_BIN" -m pip --version >/dev/null 2>&1; then PIP_BIN="$PY_BIN -m pip"; fi
echo "PIP_PATH=$PIP_BIN"
if [ -n "$PIP_BIN" ]; then echo "PIP_VER=$($PIP_BIN --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"; fi
PHP_BIN=$(command -v php 2>/dev/null || true)
echo "PHP_PATH=$PHP_BIN"
if [ -n "$PHP_BIN" ] && [ -x "$PHP_BIN" ]; then echo "PHP_VER=$("$PHP_BIN" -v 2>/dev/null | head -n 1 | tr -d '\r' || true)"; fi
FPM_BIN=$(command -v php-fpm 2>/dev/null || true)
if [ -z "$FPM_BIN" ]; then for p in /usr/sbin/php-fpm* /usr/local/sbin/php-fpm*; do [ -x "$p" ] && FPM_BIN="$p" && break; done; fi
echo "FPM_PATH=$FPM_BIN"
FPM_SVC=$(systemctl list-unit-files 'php*-fpm.service' --no-legend --no-pager 2>/dev/null | awk '{print $1}' | head -n 1 | tr -d '\r' || true)
if [ -z "$FPM_SVC" ]; then
  for p in /lib/systemd/system/php*-fpm.service /etc/systemd/system/php*-fpm.service; do [ -f "$p" ] && FPM_SVC=$(basename "$p") && break; done
fi
echo "FPM_SVC=$FPM_SVC"
FPM_SOCK=$(ls /run/php/php*-fpm.sock /var/run/php/php*-fpm.sock 2>/dev/null | head -n 1 || true)
echo "FPM_SOCK=$FPM_SOCK"
if [ -n "$FPM_SVC" ]; then echo "FPM_STATE=$(systemctl is-active "$FPM_SVC" 2>/dev/null | head -n 1 | tr -d '\r' || true)"; fi
echo "NEBULA_DONE=1"
`

/* ------------------------------ list apps ------------------------------ */

func buildListScript(wantPM2 bool) string {
	var b strings.Builder
	b.WriteString(shSudoCheck)
	b.WriteString(`echo "NEBULA_UPTIME=$(cut -d' ' -f1 /proc/uptime 2>/dev/null || echo 0)"
UNITS=$( { systemctl list-unit-files 'nebula-app-*.service' --all --no-legend --no-pager 2>/dev/null | awk '{print $1}'; systemctl list-units 'nebula-app-*.service' --all --no-legend --no-pager 2>/dev/null | awk '{print $1}'; } | grep -E '^nebula-app-[a-z0-9][a-z0-9-]*\.service$' | sort -u )
echo "NEBULA_UNITS_BEGIN"
printf '%s\n' "$UNITS"
echo "NEBULA_UNITS_END"
if [ -n "$UNITS" ]; then
  echo "NEBULA_SHOW_BEGIN"
  # shellcheck disable=SC2086
  systemctl show --no-pager ` + shUnitProps + ` $UNITS 2>/dev/null
  echo
  echo "NEBULA_SHOW_END"
fi
`)
	if wantPM2 {
		b.WriteString(`echo "NEBULA_PM2_BEGIN"
if command -v pm2 >/dev/null 2>&1; then pm2 jlist 2>/dev/null || true; fi
echo
echo "NEBULA_PM2_END"
`)
	}
	b.WriteString("echo \"NEBULA_DONE=1\"\n")
	return b.String()
}

/* ------------------------------ detail ------------------------------ */

func buildDetailScript(name string, cwd string, wantPM2 bool) string {
	unitName := UnitName(name)
	unitPath := UnitPath(name)
	envPath := EnvFilePath(name)
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT=%s\nENVFILE=%s\n", ShellQuote(unitName), ShellQuote(unitPath), ShellQuote(envPath))
	b.WriteString(`echo "NEBULA_UPTIME=$(cut -d' ' -f1 /proc/uptime 2>/dev/null || echo 0)"
echo "NEBULA_UNIT_EXISTS=$([ -f "$UNIT" ] && echo 1 || echo 0)"
echo "NEBULA_ENV_EXISTS=$([ -f "$ENVFILE" ] && echo 1 || echo 0)"
if [ -f "$UNIT" ]; then
  echo "NEBULA_UNIT_B64=$($SUDO cat -- "$UNIT" 2>/dev/null | base64 | tr -d '\n')"
fi
if [ -f "$ENVFILE" ]; then
  echo "NEBULA_ENV_B64=$($SUDO cat -- "$ENVFILE" 2>/dev/null | base64 | tr -d '\n')"
fi
if [ -f "$UNIT" ]; then
  echo "NEBULA_SHOW_BEGIN"
  systemctl show --no-pager ` + shUnitProps + ` "$UNIT_NAME" 2>/dev/null
  echo
  echo "NEBULA_SHOW_END"
  LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 80 --no-pager -o cat 2>/dev/null || journalctl -u "$UNIT_NAME" -n 80 --no-pager -o cat 2>/dev/null || true)
  echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
fi
`)
	if cwd != "" {
		fmt.Fprintf(&b, "CWD=%s\n", ShellQuote(cwd))
	} else {
		b.WriteString("CWD=''\nif [ -f \"$UNIT\" ]; then CWD=$($SUDO grep -m1 '^WorkingDirectory=' \"$UNIT\" 2>/dev/null | cut -d= -f2-); fi\n")
	}
	b.WriteString(`if [ -n "$CWD" ] && [ -d "$CWD" ]; then
  echo "NEBULA_DISK=$($SUDO du -sh -- "$CWD" 2>/dev/null | awk '{print $1}' || true)"
fi
`)
	if wantPM2 {
		b.WriteString(`echo "NEBULA_PM2_BEGIN"
if command -v pm2 >/dev/null 2>&1; then pm2 jlist 2>/dev/null || true; fi
echo
echo "NEBULA_PM2_END"
`)
	}
	b.WriteString("echo \"NEBULA_DONE=1\"\n")
	return b.String()
}

/* ------------------------------ create (systemd) ------------------------------ */

type createScriptParams struct {
	Name        string
	Cwd         string
	User        string
	CreateDir   bool
	EnvContent  string
	UnitContent string
	Files       []FileSpec
	Start       bool
	Enable      bool
	WaitSeconds string
}

func boolFlag(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func buildCreateScript(p createScriptParams) string {
	unitName := UnitName(p.Name)
	unitPath := UnitPath(p.Name)
	envPath := EnvFilePath(p.Name)
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT=%s\nENVFILE=%s\nCWD=%s\nAPP_USER=%s\nCREATE_DIR=%s\nSTART=%s\nENABLE=%s\n",
		ShellQuote(unitName), ShellQuote(unitPath), ShellQuote(envPath),
		ShellQuote(p.Cwd), ShellQuote(p.User), boolFlag(p.CreateDir), boolFlag(p.Start), boolFlag(p.Enable))
	b.WriteString(`rollback() {
  $SUDO systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
  $SUDO systemctl disable "$UNIT_NAME" >/dev/null 2>&1 || true
  $SUDO rm -f -- "$UNIT" "$ENVFILE"
  $SUDO systemctl daemon-reload >/dev/null 2>&1 || true
  $SUDO systemctl reset-failed "$UNIT_NAME" >/dev/null 2>&1 || true
}
if [ -e "$UNIT" ]; then echo 'NEBULA_EXISTS'; exit 10; fi
if [ "$CREATE_DIR" = "1" ]; then
  $SUDO mkdir -p -- "$CWD" || { echo 'NEBULA_MKDIR_FAIL'; exit 11; }
fi
if [ ! -d "$CWD" ]; then echo 'NEBULA_NO_DIR'; exit 12; fi
GROUP=$($SUDO id -gn "$APP_USER" 2>/dev/null || echo "$APP_USER")
$SUDO chown "$APP_USER:$GROUP" -- "$CWD" >/dev/null 2>&1 || true
`)
	for _, f := range p.Files {
		full := p.Cwd + "/" + f.Path
		fmt.Fprintf(&b, `mkdir -p -- "$(dirname %s)" 2>/dev/null || $SUDO mkdir -p -- "$(dirname %s)" || { echo 'NEBULA_FILE_FAIL'; exit 13; }
printf '%%s' %s | base64 -d | $SUDO tee -- %s >/dev/null || { echo 'NEBULA_FILE_FAIL'; exit 13; }
$SUDO chown "$APP_USER:$GROUP" -- %s >/dev/null 2>&1 || true
$SUDO chmod 644 -- %s >/dev/null 2>&1 || true
`, ShellQuote(full), ShellQuote(full), ShellQuote(b64(f.Content)), ShellQuote(full), ShellQuote(full), ShellQuote(full))
	}
	fmt.Fprintf(&b, `$SUDO mkdir -p -- /etc/nebula-apps || { echo 'NEBULA_ETC_FAIL'; exit 14; }
printf '%%s' %s | base64 -d | $SUDO tee -- "$ENVFILE" >/dev/null || { echo 'NEBULA_ENV_FAIL'; exit 15; }
$SUDO chmod 600 -- "$ENVFILE" && $SUDO chown root:root -- "$ENVFILE" >/dev/null 2>&1 || true
printf '%%s' %s | base64 -d | $SUDO tee -- "$UNIT" >/dev/null || { $SUDO rm -f -- "$ENVFILE"; echo 'NEBULA_UNIT_FAIL'; exit 16; }
$SUDO chmod 644 -- "$UNIT" >/dev/null 2>&1 || true
$SUDO systemctl daemon-reload || { rollback; echo 'NEBULA_DAEMON_FAIL'; exit 17; }
CMD_OUT=''
RC=0
if [ "$ENABLE" = "1" ] && [ "$START" = "1" ]; then
  CMD_OUT=$($SUDO systemctl enable --now "$UNIT_NAME" 2>&1); RC=$?
elif [ "$START" = "1" ]; then
  CMD_OUT=$($SUDO systemctl start "$UNIT_NAME" 2>&1); RC=$?
elif [ "$ENABLE" = "1" ]; then
  CMD_OUT=$($SUDO systemctl enable "$UNIT_NAME" 2>&1); RC=$?
fi
if [ "$START" != "1" ]; then
  if [ "$RC" != "0" ]; then
    CMD_OUT_B64=$(printf '%%s' "$CMD_OUT" | base64 | tr -d '\n')
    rollback
    echo "NEBULA_CMD_OUT_B64=$CMD_OUT_B64"
    echo 'NEBULA_CMD_FAIL=1'
    exit 20
  fi
  echo "NEBULA_OK=1"
  exit 0
fi
`, ShellQuote(b64(p.EnvContent)), ShellQuote(b64(p.UnitContent)))
	b.WriteString("sleep " + p.WaitSeconds + "\n")
	b.WriteString(shPollHealthy)
	fmt.Fprintf(&b, `if [ "$RC" != "0" ] || [ "$OK" != "1" ]; then
  LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 30 --no-pager -o cat 2>/dev/null || true)
  echo "NEBULA_LOGS_B64=$(printf '%%s' "$LOGS" | base64 | tr -d '\n')"
  CMD_OUT_B64=$(printf '%%s' "$CMD_OUT" | base64 | tr -d '\n')
  echo "NEBULA_CMD_OUT_B64=$CMD_OUT_B64"
  rollback
  echo 'NEBULA_START_FAIL=1'
  exit 20
fi
LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 30 --no-pager -o cat 2>/dev/null || true)
echo "NEBULA_LOGS_B64=$(printf '%%s' "$LOGS" | base64 | tr -d '\n')"
echo 'NEBULA_OK=1'
exit 0
`)
	_ = strconv.Itoa
	return b.String()
}

/* ------------------------------ create / manage (pm2) ------------------------------ */

func buildPM2CreateScript(name, cwd, user, pm2Bin, envContent, wrapperContent string, files []FileSpec, start bool) string {
	unitName := UnitName(name)
	envPath := EnvFilePath(name)
	wrapperPath := envDir + "/" + name + ".sh"
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nENVFILE=%s\nWRAPPER=%s\nCWD=%s\nAPP_USER=%s\nPM2_BIN=%s\nSTART=%s\n",
		ShellQuote(unitName), ShellQuote(envPath), ShellQuote(wrapperPath), ShellQuote(cwd), ShellQuote(user), ShellQuote(pm2Bin), boolFlag(start))
	b.WriteString(`if [ -e "$ENVFILE" ] || $PM2_BIN describe "$UNIT_NAME" >/dev/null 2>&1; then echo 'NEBULA_EXISTS'; exit 10; fi
$SUDO mkdir -p -- "$CWD" || { echo 'NEBULA_MKDIR_FAIL'; exit 11; }
GROUP=$($SUDO id -gn "$APP_USER" 2>/dev/null || echo "$APP_USER")
$SUDO chown "$APP_USER:$GROUP" -- "$CWD" >/dev/null 2>&1 || true
`)
	for _, f := range files {
		full := cwd + "/" + f.Path
		fmt.Fprintf(&b, `$SUDO mkdir -p -- "$(dirname %s)" || { echo 'NEBULA_FILE_FAIL'; exit 13; }
printf '%%s' %s | base64 -d | $SUDO tee -- %s >/dev/null || { echo 'NEBULA_FILE_FAIL'; exit 13; }
$SUDO chown "$APP_USER:$GROUP" -- %s >/dev/null 2>&1 || true
`, ShellQuote(full), ShellQuote(b64(f.Content)), ShellQuote(full), ShellQuote(full))
	}
	fmt.Fprintf(&b, `$SUDO mkdir -p -- /etc/nebula-apps || { echo 'NEBULA_ETC_FAIL'; exit 14; }
printf '%%s' %s | base64 -d | $SUDO tee -- "$ENVFILE" >/dev/null || { echo 'NEBULA_ENV_FAIL'; exit 15; }
$SUDO chmod 600 -- "$ENVFILE" && $SUDO chown "$APP_USER:$GROUP" -- "$ENVFILE" >/dev/null 2>&1 || true
printf '%%s' %s | base64 -d | $SUDO tee -- "$WRAPPER" >/dev/null || { $SUDO rm -f -- "$ENVFILE"; echo 'NEBULA_UNIT_FAIL'; exit 16; }
$SUDO chmod 755 -- "$WRAPPER" && $SUDO chown "$APP_USER:$GROUP" -- "$WRAPPER" >/dev/null 2>&1 || true
`, ShellQuote(b64(envContent)), ShellQuote(b64(wrapperContent)))
	b.WriteString(`if [ "$START" != "1" ]; then echo 'NEBULA_OK=1'; exit 0; fi
cd "$CWD" || { echo 'NEBULA_NO_DIR'; exit 12; }
CMD_OUT=$($PM2_BIN start "$WRAPPER" --name "$UNIT_NAME" --cwd "$CWD" --update-env 2>&1); RC=$?
$PM2_BIN save >/dev/null 2>&1 || true
sleep 1.2
PM2_STATE=""
if [ "$RC" = "0" ] && command -v node >/dev/null 2>&1; then
  PM2_STATE=$($PM2_BIN jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=s.indexOf("[");if(i<0){console.log("");return}try{const a=JSON.parse(s.slice(i));const p=a.find(x=>x.name===process.argv[1]);console.log(p&&p.pm2_env?p.pm2_env.status:"missing")}catch(e){console.log("")}})' "$UNIT_NAME" 2>/dev/null || true)
fi
echo "NEBULA_PM2_STATE=$PM2_STATE"
if [ "$RC" != "0" ] || [ "$PM2_STATE" != "online" ]; then
  LOGS=$($PM2_BIN logs "$UNIT_NAME" --nostream --lines 30 2>&1 || true)
  echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
  CMD_OUT_B64=$(printf '%s' "$CMD_OUT" | base64 | tr -d '\n')
  echo "NEBULA_CMD_OUT_B64=$CMD_OUT_B64"
  $PM2_BIN delete "$UNIT_NAME" >/dev/null 2>&1 || true
  $PM2_BIN save >/dev/null 2>&1 || true
  $SUDO rm -f -- "$ENVFILE" "$WRAPPER"
  echo 'NEBULA_START_FAIL=1'
  exit 20
fi
LOGS=$($PM2_BIN logs "$UNIT_NAME" --nostream --lines 30 2>&1 || true)
echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
echo 'NEBULA_OK=1'
exit 0
`)
	return b.String()
}

/* ------------------------------ action ------------------------------ */

func buildActionScript(name, action string) string {
	unitName := UnitName(name)
	unitPath := UnitPath(name)
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT=%s\n", ShellQuote(unitName), ShellQuote(unitPath))
	fmt.Fprintf(&b, `if [ ! -f "$UNIT" ] && ! systemctl cat "$UNIT_NAME" >/dev/null 2>&1; then echo 'NEBULA_NOT_FOUND'; exit 44; fi
OUT=$($SUDO systemctl %s "$UNIT_NAME" 2>&1); RC=$?
OUT_B64=$(printf '%%s' "$OUT" | base64 | tr -d '\n')
echo "NEBULA_OUT_B64=$OUT_B64"
echo "NEBULA_RC=$RC"
`, action)
	if action == "start" || action == "restart" {
		b.WriteString(`if [ "$RC" = "0" ]; then
  sleep 1.0
`)
		b.WriteString(shPollHealthy)
		fmt.Fprintf(&b, `else
  OK=0
  echo "NEBULA_HEALTHY=0"
fi
if [ "$RC" != "0" ] || [ "$OK" != "1" ]; then
  LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 30 --no-pager -o cat 2>/dev/null || true)
  echo "NEBULA_LOGS_B64=$(printf '%%s' "$LOGS" | base64 | tr -d '\n')"
  echo 'NEBULA_FAIL=1'
  exit 20
fi
`)
	}
	b.WriteString(shPropEcho)
	b.WriteString("echo 'NEBULA_OK=1'\nexit 0\n")
	return b.String()
}

/* ------------------------------ update ------------------------------ */

func buildUpdateScript(name, newCwd, newUnit, newEnv string) string {
	unitName := UnitName(name)
	unitPath := UnitPath(name)
	envPath := EnvFilePath(name)
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT=%s\nENVFILE=%s\nNEW_CWD=%s\n", ShellQuote(unitName), ShellQuote(unitPath), ShellQuote(envPath), ShellQuote(newCwd))
	b.WriteString(`if [ ! -f "$UNIT" ]; then echo 'NEBULA_NO_UNIT'; exit 44; fi
if [ -n "$NEW_CWD" ] && [ ! -d "$NEW_CWD" ]; then echo 'NEBULA_NO_DIR'; exit 12; fi
` + "TS=$(date -u +%Y%m%dT%H%M%S%NZ)\n" +
		`ENV_BAK="/etc/nebula-apps/` + name + `.env.bak-$TS"
UNIT_BAK="/etc/nebula-apps/` + name + `.unit.bak-$TS"
` + `HAS_ENV=0; [ -f "$ENVFILE" ] && HAS_ENV=1
if [ "$HAS_ENV" = "1" ]; then
  $SUDO cp -- "$ENVFILE" "$ENV_BAK" || { echo 'NEBULA_BAK_FAIL'; exit 17; }
fi
$SUDO cp -- "$UNIT" "$UNIT_BAK" || { echo 'NEBULA_BAK_FAIL'; exit 17; }
echo "NEBULA_ENV_BAK=$ENV_BAK"
echo "NEBULA_UNIT_BAK=$UNIT_BAK"
WAS_ACTIVE=0
WAS_STATE=$(systemctl is-active "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
if [ "$WAS_STATE" = "active" ] || [ "$WAS_STATE" = "reloading" ]; then WAS_ACTIVE=1; fi
echo "NEBULA_WAS_ACTIVE=$WAS_ACTIVE"
`)
	fmt.Fprintf(&b, `rollback() {
  $SUDO systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
  $SUDO cp -- "$UNIT_BAK" "$UNIT" >/dev/null 2>&1 || true
  if [ "$HAS_ENV" = "1" ]; then
    $SUDO cp -- "$ENV_BAK" "$ENVFILE" >/dev/null 2>&1 || true
  else
    $SUDO rm -f -- "$ENVFILE"
  fi
  $SUDO systemctl daemon-reload >/dev/null 2>&1 || true
  $SUDO systemctl reset-failed "$UNIT_NAME" >/dev/null 2>&1 || true
  if [ "$WAS_ACTIVE" = "1" ]; then
    $SUDO systemctl start "$UNIT_NAME" >/dev/null 2>&1 || true
    sleep 1.0
  fi
  OLD_STATE=$(systemctl show -p ActiveState --value "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
  echo "NEBULA_OLD_STATE=$OLD_STATE"
}
printf '%%s' %s | base64 -d | $SUDO tee -- "$ENVFILE" >/dev/null || { echo 'NEBULA_ENV_FAIL'; exit 15; }
$SUDO chmod 600 -- "$ENVFILE" && $SUDO chown root:root -- "$ENVFILE" >/dev/null 2>&1 || true
printf '%%s' %s | base64 -d | $SUDO tee -- "$UNIT" >/dev/null || { rollback; echo 'NEBULA_UNIT_FAIL'; exit 16; }
$SUDO chmod 644 -- "$UNIT" >/dev/null 2>&1 || true
$SUDO systemctl daemon-reload || { rollback; echo 'NEBULA_DAEMON_FAIL'; exit 17; }
LOAD_STATE=$(systemctl show -p LoadState --value "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
echo "NEBULA_LOAD_STATE=$LOAD_STATE"
`, ShellQuote(b64(newEnv)), ShellQuote(b64(newUnit)))
	b.WriteString(`CMD_OUT=''
RC=0
if [ "$LOAD_STATE" != "loaded" ]; then
  RC=1; CMD_OUT="unit load state: $LOAD_STATE"
elif [ "$WAS_ACTIVE" = "1" ]; then
  CMD_OUT=$($SUDO systemctl restart "$UNIT_NAME" 2>&1); RC=$?
  sleep 1.2
fi
if [ "$RC" = "0" ] && [ "$WAS_ACTIVE" = "1" ]; then
`)
	b.WriteString(shPollHealthy)
	b.WriteString(`else
  OK=1
  STATE=$(systemctl show -p ActiveState --value "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
  SUB=$(systemctl show -p SubState --value "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
fi
`)
	b.WriteString(`if [ "$RC" != "0" ] || [ "$OK" != "1" ]; then
  LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 30 --no-pager -o cat 2>/dev/null || true)
  echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
  CMD_OUT_B64=$(printf '%s' "$CMD_OUT" | base64 | tr -d '\n')
  echo "NEBULA_CMD_OUT_B64=$CMD_OUT_B64"
  rollback
  echo 'NEBULA_ROLLED_BACK=1'
  echo 'NEBULA_UPDATE_FAIL=1'
  exit 20
fi
LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n 30 --no-pager -o cat 2>/dev/null || true)
echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
echo 'NEBULA_OK=1'
exit 0
`)
	return b.String()
}

/* ------------------------------ delete ------------------------------ */

func buildDeleteScript(name string, cwd string, deleteFiles, forceFiles, isPM2 bool) string {
	unitName := UnitName(name)
	unitPath := UnitPath(name)
	envPath := EnvFilePath(name)
	wrapperPath := envDir + "/" + name + ".sh"
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nUNIT=%s\nENVFILE=%s\nWRAPPER=%s\nDELETE_FILES=%s\nFORCE_FILES=%s\nCWD=%s\n",
		ShellQuote(unitName), ShellQuote(unitPath), ShellQuote(envPath), ShellQuote(wrapperPath),
		boolFlag(deleteFiles), boolFlag(forceFiles), ShellQuote(cwd))
	if isPM2 {
		b.WriteString(`echo "NEBULA_UNIT_EXISTS=0"
PM2_BIN=$(command -v pm2 2>/dev/null || true)
if [ -n "$PM2_BIN" ]; then
  if $PM2_BIN describe "$UNIT_NAME" >/dev/null 2>&1; then echo "NEBULA_PM2_EXISTS=1"; else echo "NEBULA_PM2_EXISTS=0"; fi
  $PM2_BIN delete "$UNIT_NAME" >/dev/null 2>&1 || true
  $PM2_BIN save >/dev/null 2>&1 || true
else
  echo "NEBULA_PM2_EXISTS=0"
fi
$SUDO rm -f -- "$ENVFILE" "$WRAPPER"
for f in /etc/nebula-apps/` + name + `.env.bak-* /etc/nebula-apps/` + name + `.unit.bak-*; do [ -e "$f" ] && $SUDO rm -f -- "$f"; done
`)
	} else {
		b.WriteString(`if [ -f "$UNIT" ]; then echo "NEBULA_UNIT_EXISTS=1"; else echo "NEBULA_UNIT_EXISTS=0"; fi
OUT=$($SUDO systemctl disable --now "$UNIT_NAME" 2>&1 || true)
$SUDO systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
$SUDO rm -f -- "$UNIT" "$ENVFILE" "$WRAPPER"
for f in /etc/nebula-apps/` + name + `.env.bak-* /etc/nebula-apps/` + name + `.unit.bak-*; do [ -e "$f" ] && $SUDO rm -f -- "$f"; done
$SUDO systemctl daemon-reload >/dev/null 2>&1 || true
$SUDO systemctl reset-failed "$UNIT_NAME" >/dev/null 2>&1 || true
`)
	}
	b.WriteString(`FILES_DELETED=0
if [ "$DELETE_FILES" = "1" ] && [ -n "$CWD" ] && [ -d "$CWD" ]; then
  $SUDO rm -rf -- "$CWD" || { echo 'NEBULA_RMDIR_FAIL'; exit 21; }
  FILES_DELETED=1
fi
echo "NEBULA_FILES_DELETED=$FILES_DELETED"
echo 'NEBULA_OK=1'
exit 0
`)
	return b.String()
}

/* ------------------------------ logs ------------------------------ */

func buildLogsScript(name string, lines int, isPM2 bool) string {
	unitName := UnitName(name)
	var b strings.Builder
	b.WriteString(shSudoCheck)
	fmt.Fprintf(&b, "UNIT_NAME=%s\nLINES=%d\n", ShellQuote(unitName), lines)
	if isPM2 {
		b.WriteString(`LOGS=$(tail -n "$LINES" "$HOME"/.pm2/logs/"$UNIT_NAME"-*.log 2>/dev/null || true)
echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
echo 'NEBULA_OK=1'
exit 0
`)
	} else {
		b.WriteString(`if ! systemctl cat "$UNIT_NAME" >/dev/null 2>&1; then echo 'NEBULA_NOT_FOUND'; exit 44; fi
LOGS=$($SUDO journalctl -u "$UNIT_NAME" -n "$LINES" --no-pager -o short-iso 2>/dev/null || journalctl -u "$UNIT_NAME" -n "$LINES" --no-pager -o short-iso 2>/dev/null || true)
echo "NEBULA_LOGS_B64=$(printf '%s' "$LOGS" | base64 | tr -d '\n')"
echo 'NEBULA_OK=1'
exit 0
`)
	}
	return b.String()
}

/* ------------------------------ ports ------------------------------ */

const portsScript = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO='sudo -n'; else SUDO=''; fi
echo "NEBULA_UPTIME=$(cut -d' ' -f1 /proc/uptime 2>/dev/null || echo 0)"
echo "NEBULA_PORTS_BEGIN"
$SUDO ss -ltnpH 2>/dev/null || ss -ltnH 2>/dev/null || true
echo "NEBULA_PORTS_END"
echo "NEBULA_DONE=1"
`

// buildCgroupScript maps a list of PIDs to their systemd unit via cgroups.
func buildCgroupScript(pids []int) string {
	var b strings.Builder
	b.WriteString("for p in")
	for _, p := range pids {
		b.WriteString(" ")
		b.WriteString(strconv.Itoa(p))
	}
	b.WriteString(`; do
  u=''
  if [ -r "/proc/$p/cgroup" ]; then
    u=$(head -n 1 "/proc/$p/cgroup" 2>/dev/null | sed -n 's/.*\/\([A-Za-z0-9_.@-]*\.service\)$/\1/p')
  fi
  echo "PIDUNIT|$p|$u"
done
`)
	return b.String()
}

/* ------------------------------ port check ------------------------------ */

func buildPortCheckScript(port int) string {
	return fmt.Sprintf(`if [ "$(id -u)" = "0" ]; then SUDO=''; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO='sudo -n'; else SUDO=''; fi
OUT=$($SUDO ss -ltnpH 2>/dev/null || ss -ltnH 2>/dev/null || true)
printf '%%s\n' "$OUT" | awk '{print $4}' | grep -E '[:.]%d$' | head -n 1
`, port)
}

/* ------------------------------ json helpers ------------------------------ */

func pm2ProcMatchesName(p pm2Proc, unitName string) bool {
	return p.Name == unitName
}

var _ = json.Marshal
