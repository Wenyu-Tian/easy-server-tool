package cronmgr

import (
	"fmt"
	"strings"
)

// shSudoInit initializes $SUDO to "sudo -n" (or empty when already root) and
// exits 97 when passwordless sudo is unavailable.
const shSudoInit = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
`

// snippetSystemCron collects cron service state, root/user crontabs and
// /etc/cron.d files (base64 payloads).
func snippetSystemCron() string {
	return `echo "NEBULA_CRON_ACTIVE=$(systemctl is-active cron 2>/dev/null | head -n 1 || true)"
echo "NEBULA_CRON_ENABLED=$(systemctl is-enabled cron 2>/dev/null | head -n 1 || true)"
echo "NEBULA_SYSTEMD_TIMERS=$(systemctl list-timers --all --no-legend 2>/dev/null | wc -l | tr -d ' ')"
echo "NEBULA_ROOT_TAB=$( { $SUDO crontab -l -u root 2>/dev/null || true; } | base64 | tr -d '\n')"
echo NEBULA_SPOOL_BEGIN
for f in /var/spool/cron/crontabs/*; do
  [ -f "$f" ] || continue
  echo "NEBULA_SPOOL_FILE=$(basename -- "$f")"
  $SUDO base64 -- "$f" 2>/dev/null | tr -d '\n'
  echo
done
echo NEBULA_SPOOL_END
echo NEBULA_CROND_BEGIN
for f in /etc/cron.d/*; do
  [ -f "$f" ] || continue
  echo "NEBULA_CROND_FILE=$(basename -- "$f")"
  $SUDO base64 -- "$f" 2>/dev/null | tr -d '\n'
  echo
done
echo NEBULA_CROND_END
`
}

// snippetShow collects batched `systemctl show` state for matching units.
func snippetShow(patterns ...string) string {
	quoted := make([]string, len(patterns))
	for i, p := range patterns {
		quoted[i] = ShellQuote(p)
	}
	return fmt.Sprintf(`echo NEBULA_SHOW_BEGIN
TZ=UTC LC_ALL=C systemctl show --timestamp=us -p Id -p LoadState -p FragmentPath -p ActiveState -p SubState -p UnitFileState -p NextElapseUSecRealtime -p LastTriggerUSec -p Result -p ExecMainStatus -p ExecMainExitTimestamp -p ExecMainStartTimestamp -- %s 2>/dev/null || true
echo NEBULA_SHOW_END
`, strings.Join(quoted, " "))
}

// snippetTimers collects `systemctl list-timers --output=json` for a pattern.
func snippetTimers(pattern string) string {
	return fmt.Sprintf(`echo NEBULA_TIMERS_BEGIN
TZ=UTC LC_ALL=C systemctl list-timers --all --no-legend --output=json %s 2>/dev/null || echo '[]'
echo
echo NEBULA_TIMERS_END
`, ShellQuote(pattern))
}

// snippetUnitFiles dumps timer/service unit files as base64.
func snippetUnitFiles(pattern string) string {
	return fmt.Sprintf(`echo NEBULA_UNITS_BEGIN
for f in /etc/systemd/system/%s.timer /etc/systemd/system/%s.service; do
  [ -f "$f" ] || continue
  echo "NEBULA_UNIT_FILE=$(basename -- "$f")"
  $SUDO base64 -- "$f" 2>/dev/null | tr -d '\n'
  echo
done
echo NEBULA_UNITS_END
`, pattern, pattern)
}

// snippetCalendarCheck validates an OnCalendar expression on the host via
// systemd-analyze calendar and prints its output.
func snippetCalendarCheck(onCalendar string) string {
	return fmt.Sprintf(`CAL_OUT=$(LC_ALL=C TZ=UTC systemd-analyze calendar --iterations=1 -- %s 2>&1); CAL_RC=$?
echo "NEBULA_CAL_RC=$CAL_RC"
echo NEBULA_CAL_BEGIN
printf '%%s\n' "$CAL_OUT"
echo NEBULA_CAL_END
`, ShellQuote(onCalendar))
}

func snippetUserCheck(user string) string {
	return fmt.Sprintf(`if ! id -u %s >/dev/null 2>&1; then echo NEBULA_NO_USER=1; exit 11; fi
`, ShellQuote(user))
}

// buildOverviewScript is one SSH round trip for GET /tasks.
func buildOverviewScript() string {
	var b strings.Builder
	b.WriteString(shSudoInit)
	b.WriteString(snippetSystemCron())
	b.WriteString(snippetShow("nebula-cron-*.timer", "nebula-cron-*.service"))
	b.WriteString(snippetTimers("nebula-cron-*"))
	b.WriteString(snippetUnitFiles("nebula-cron-*"))
	return b.String()
}

// buildSystemCronScript is one SSH round trip for GET /system-cron.
func buildSystemCronScript() string {
	var b strings.Builder
	b.WriteString(shSudoInit)
	b.WriteString(snippetSystemCron())
	return b.String()
}

// buildDetailScript reads unit files, recent journal and systemd state.
func buildDetailScript(name string) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
if [ ! -f "$TIMER" ] && [ ! -f "$SERVICE" ]; then echo NEBULA_NOT_FOUND=1; exit 0; fi
echo NEBULA_TIMER_BEGIN
if [ -f "$TIMER" ]; then $SUDO base64 -- "$TIMER" | tr -d '\n'; fi
echo
echo NEBULA_TIMER_END
echo NEBULA_SERVICE_BEGIN
if [ -f "$SERVICE" ]; then $SUDO base64 -- "$SERVICE" | tr -d '\n'; fi
echo
echo NEBULA_SERVICE_END
echo NEBULA_LOGS_BEGIN
$SUDO journalctl -u %s -n 60 --no-pager -o short-iso 2>/dev/null | base64 | tr -d '\n' || true
echo
echo NEBULA_LOGS_END
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc), svc)
	b.WriteString(snippetShow(timer, svc))
	b.WriteString(snippetTimers(timer))
	return b.String()
}

// buildCreateScript writes the timer+service units, enables/starts the timer
// and rolls back on failure.
func buildCreateScript(name, user, onCalendar, serviceContent, timerContent string, enabled, start bool) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	flag := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
if [ -e "$TIMER" ] || [ -e "$SERVICE" ]; then echo NEBULA_EXISTS=1; exit 10; fi
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc))
	b.WriteString(snippetUserCheck(user))
	b.WriteString(snippetCalendarCheck(onCalendar))
	b.WriteString(`if [ "$CAL_RC" != "0" ]; then exit 12; fi
TMP=$(mktemp -d /tmp/nebula-cron.XXXXXX) || exit 20
trap 'rm -rf "$TMP"' EXIT
`)
	fmt.Fprintf(&b, "printf '%%s' %s | base64 -d > \"$TMP/service\" || exit 21\n", ShellQuote(encodeBase64(serviceContent)))
	fmt.Fprintf(&b, "printf '%%s' %s | base64 -d > \"$TMP/timer\" || exit 21\n", ShellQuote(encodeBase64(timerContent)))
	b.WriteString(`$SUDO install -m 644 -o root -g root "$TMP/service" "$SERVICE" || exit 22
$SUDO install -m 644 -o root -g root "$TMP/timer" "$TIMER" || { $SUDO rm -f "$SERVICE"; exit 22; }
$SUDO systemctl daemon-reload
OK=1
`)
	fmt.Fprintf(&b, `TIMER_UNIT=%s
SERVICE_UNIT=%s
`, ShellQuote(timer), ShellQuote(svc))
	fmt.Fprintf(&b, "ENABLED=%s\nSTART=%s\n", flag(enabled), flag(start))
	b.WriteString(`if [ "$ENABLED" = "1" ]; then
  if [ "$START" = "1" ]; then
    OUT=$($SUDO systemctl enable --now "$TIMER_UNIT" 2>&1); RC=$?
  else
    OUT=$($SUDO systemctl enable "$TIMER_UNIT" 2>&1); RC=$?
  fi
  echo "NEBULA_ENABLE_RC=$RC"
  printf '%s\n' "$OUT"
  [ "$RC" != "0" ] && OK=0
else
  if [ "$START" = "1" ]; then
    OUT=$($SUDO systemctl start "$TIMER_UNIT" 2>&1); RC=$?
    echo "NEBULA_START_RC=$RC"
    printf '%s\n' "$OUT"
    [ "$RC" != "0" ] && OK=0
  fi
fi
if [ "$START" = "1" ]; then
  ACT=$($SUDO systemctl is-active "$TIMER_UNIT" 2>/dev/null | head -n 1 || true)
  echo "NEBULA_TIMER_ACTIVE=$ACT"
  [ "$ACT" != "active" ] && OK=0
fi
LS=$($SUDO systemctl show -p LoadState --value "$TIMER_UNIT" 2>/dev/null | head -n 1)
SLS=$($SUDO systemctl show -p LoadState --value "$SERVICE_UNIT" 2>/dev/null | head -n 1)
echo "NEBULA_LOAD_STATE=$LS"
echo "NEBULA_SERVICE_LOAD_STATE=$SLS"
if [ "$LS" != "loaded" ] || [ "$SLS" != "loaded" ]; then OK=0; fi
if [ "$OK" != "1" ]; then
  echo NEBULA_ROLLBACK=1
  $SUDO systemctl disable --now "$TIMER_UNIT" >/dev/null 2>&1 || true
  $SUDO rm -f "$SERVICE" "$TIMER"
  $SUDO systemctl daemon-reload
  $SUDO systemctl reset-failed "$SERVICE_UNIT" "$TIMER_UNIT" >/dev/null 2>&1 || true
  exit 13
fi
echo NEBULA_OK=1
`)
	return b.String()
}

// buildUpdateScript backs up old units, writes new ones, restarts the timer and
// restores the backups on failure.
func buildUpdateScript(name, user, onCalendar, serviceContent, timerContent string, enabled bool, oldEnabled, oldActive bool) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	flag := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
TIMER_UNIT=%s
SERVICE_UNIT=%s
if [ ! -e "$TIMER" ] && [ ! -e "$SERVICE" ]; then echo NEBULA_NOT_FOUND=1; exit 15; fi
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc), ShellQuote(timer), ShellQuote(svc))
	b.WriteString(snippetUserCheck(user))
	b.WriteString(snippetCalendarCheck(onCalendar))
	b.WriteString(`if [ "$CAL_RC" != "0" ]; then exit 12; fi
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
HAD_TIMER=0
HAD_SERVICE=0
if [ -f "$TIMER" ]; then
  $SUDO cp -a -- "$TIMER" "$TIMER.bak-$TS" || exit 23
  HAD_TIMER=1
fi
if [ -f "$SERVICE" ]; then
  $SUDO cp -a -- "$SERVICE" "$SERVICE.bak-$TS" || exit 23
  HAD_SERVICE=1
fi
echo "NEBULA_BACKUP_TS=$TS"
TMP=$(mktemp -d /tmp/nebula-cron.XXXXXX) || exit 20
trap 'rm -rf "$TMP"' EXIT
`)
	fmt.Fprintf(&b, "printf '%%s' %s | base64 -d > \"$TMP/service\" || exit 21\n", ShellQuote(encodeBase64(serviceContent)))
	fmt.Fprintf(&b, "printf '%%s' %s | base64 -d > \"$TMP/timer\" || exit 21\n", ShellQuote(encodeBase64(timerContent)))
	b.WriteString(`$SUDO install -m 644 -o root -g root "$TMP/service" "$SERVICE" || exit 22
$SUDO install -m 644 -o root -g root "$TMP/timer" "$TIMER" || exit 22
$SUDO systemctl daemon-reload
`)
	fmt.Fprintf(&b, "ENABLED=%s\nOLD_ENABLED=%s\nOLD_ACTIVE=%s\n", flag(enabled), flag(oldEnabled), flag(oldActive))
	b.WriteString(`OK=1
if [ "$ENABLED" = "1" ]; then
  OUT=$($SUDO systemctl enable "$TIMER_UNIT" 2>&1); ERC=$?
  OUT2=$($SUDO systemctl restart "$TIMER_UNIT" 2>&1); RRC=$?
  echo "NEBULA_ENABLE_RC=$ERC"
  echo "NEBULA_RESTART_RC=$RRC"
  printf '%s\n' "$OUT" "$OUT2"
  [ "$ERC" != "0" ] && OK=0
  [ "$RRC" != "0" ] && OK=0
else
  OUT=$($SUDO systemctl disable --now "$TIMER_UNIT" 2>&1); DRC=$?
  echo "NEBULA_DISABLE_RC=$DRC"
  printf '%s\n' "$OUT"
  [ "$DRC" != "0" ] && OK=0
fi
ACT=$($SUDO systemctl is-active "$TIMER_UNIT" 2>/dev/null | head -n 1 || true)
echo "NEBULA_TIMER_ACTIVE=$ACT"
if [ "$ENABLED" = "1" ] && [ "$ACT" != "active" ]; then OK=0; fi
if [ "$ENABLED" != "1" ] && [ "$ACT" = "active" ]; then OK=0; fi
LS=$($SUDO systemctl show -p LoadState --value "$TIMER_UNIT" 2>/dev/null | head -n 1)
SLS=$($SUDO systemctl show -p LoadState --value "$SERVICE_UNIT" 2>/dev/null | head -n 1)
echo "NEBULA_LOAD_STATE=$LS"
echo "NEBULA_SERVICE_LOAD_STATE=$SLS"
if [ "$LS" != "loaded" ] || [ "$SLS" != "loaded" ]; then OK=0; fi
if [ "$OK" != "1" ]; then
  echo NEBULA_ROLLBACK=1
  if [ "$HAD_TIMER" = "1" ]; then $SUDO mv -f -- "$TIMER.bak-$TS" "$TIMER"; else $SUDO rm -f -- "$TIMER"; fi
  if [ "$HAD_SERVICE" = "1" ]; then $SUDO mv -f -- "$SERVICE.bak-$TS" "$SERVICE"; else $SUDO rm -f -- "$SERVICE"; fi
  $SUDO systemctl daemon-reload
  $SUDO systemctl stop "$TIMER_UNIT" >/dev/null 2>&1 || true
  if [ "$OLD_ACTIVE" = "1" ]; then
    $SUDO systemctl start "$TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  if [ "$OLD_ENABLED" = "1" ]; then
    $SUDO systemctl enable "$TIMER_UNIT" >/dev/null 2>&1 || true
  else
    $SUDO systemctl disable "$TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  exit 16
fi
echo NEBULA_OK=1
`)
	return b.String()
}

// buildActionScript handles enable/disable/start/stop/restart on the timer.
func buildActionScript(name, action string) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	var op string
	switch action {
	case "enable":
		op = `$SUDO systemctl enable --now "$TIMER_UNIT" 2>&1`
	case "disable":
		op = `$SUDO systemctl disable --now "$TIMER_UNIT" 2>&1`
	case "start":
		op = `$SUDO systemctl start "$TIMER_UNIT" 2>&1`
	case "stop":
		op = `$SUDO systemctl stop "$TIMER_UNIT" 2>&1`
	case "restart":
		op = `$SUDO systemctl restart "$TIMER_UNIT" 2>&1`
	default:
		op = `$SUDO systemctl restart "$TIMER_UNIT" 2>&1`
	}
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
TIMER_UNIT=%s
SERVICE_UNIT=%s
if [ ! -e "/etc/systemd/system/%s" ] && [ ! -e "/etc/systemd/system/%s" ]; then echo NEBULA_NOT_FOUND=1; exit 15; fi
OUT=$(%s); RC=$?
echo "NEBULA_ACTION_RC=$RC"
echo NEBULA_ACTION_OUT_BEGIN
printf '%%s\n' "$OUT"
echo NEBULA_ACTION_OUT_END
ACT=$($SUDO systemctl is-active "$TIMER_UNIT" 2>/dev/null | head -n 1 || true)
EN=$($SUDO systemctl is-enabled "$TIMER_UNIT" 2>/dev/null | head -n 1 || true)
echo "NEBULA_TIMER_ACTIVE=$ACT"
echo "NEBULA_TIMER_ENABLED=$EN"
if [ "$RC" != "0" ]; then exit 17; fi
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc), ShellQuote(timer), ShellQuote(svc), timer, svc, op)
	return b.String()
}

// buildRunNowScript starts the oneshot service with --wait and captures the
// journal output produced by this run.
func buildRunNowScript(name string, commandTimeoutSec int) string {
	svc := unitNamePrefix + name + ".service"
	timer := unitNamePrefix + name + ".timer"
	waitSec := commandTimeoutSec + 2
	if waitSec > maxTimeoutSec+2 {
		waitSec = maxTimeoutSec + 2
	}
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `SERVICE_UNIT=%s
TIMER_UNIT=%s
if [ ! -e "/etc/systemd/system/%s" ]; then echo NEBULA_NOT_FOUND=1; exit 15; fi
CUR=$($SUDO journalctl -u "$SERVICE_UNIT" -n 0 --show-cursor --no-pager -q 2>/dev/null | sed -n 's/^-- cursor: //p' | tail -n 1)
START_MS=$(date +%%s%%3N)
OUT=$($SUDO timeout %d systemctl start --wait "$SERVICE_UNIT" 2>&1); RC=$?
END_MS=$(date +%%s%%3N)
echo "NEBULA_START_RC=$RC"
echo "NEBULA_DURATION_MS=$((END_MS - START_MS))"
echo NEBULA_START_OUT_BEGIN
printf '%%s\n' "$OUT"
echo NEBULA_START_OUT_END
if [ -n "$CUR" ]; then
  JOUT=$($SUDO journalctl -u "$SERVICE_UNIT" --after-cursor="$CUR" -n 100 --no-pager -o short-iso 2>/dev/null || true)
else
  JOUT=$($SUDO journalctl -u "$SERVICE_UNIT" -n 50 --no-pager -o short-iso 2>/dev/null || true)
fi
echo NEBULA_JOURNAL_BEGIN
printf '%%s\n' "$JOUT"
echo NEBULA_JOURNAL_END
echo NEBULA_SHOW_BEGIN
TZ=UTC LC_ALL=C systemctl show --timestamp=us -p Id -p LoadState -p ActiveState -p SubState -p UnitFileState -p Result -p ExecMainStatus -p ExecMainExitTimestamp -p ExecMainStartTimestamp -p LastTriggerUSec -p NextElapseUSecRealtime -- "$SERVICE_UNIT" "$TIMER_UNIT" 2>/dev/null || true
echo NEBULA_SHOW_END
`, ShellQuote(svc), ShellQuote(timer), svc, waitSec)
	return b.String()
}

// buildDeleteScript removes a task's units, backups, failed state and metadata.
func buildDeleteScript(name string) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
TIMER_UNIT=%s
SERVICE_UNIT=%s
if [ ! -e "$TIMER" ] && [ ! -e "$SERVICE" ]; then echo NEBULA_NOT_FOUND=1; exit 15; fi
$SUDO systemctl disable --now "$TIMER_UNIT" >/dev/null 2>&1 || true
$SUDO systemctl stop "$SERVICE_UNIT" >/dev/null 2>&1 || true
$SUDO rm -f -- "$TIMER" "$SERVICE"
for f in "$TIMER".bak-* "$SERVICE".bak-*; do [ -e "$f" ] && $SUDO rm -f -- "$f"; done
$SUDO systemctl daemon-reload
$SUDO systemctl reset-failed "$SERVICE_UNIT" "$TIMER_UNIT" >/dev/null 2>&1 || true
if [ -e "$TIMER" ] || [ -e "$SERVICE" ]; then echo NEBULA_DELETE_FAIL=1; exit 18; fi
echo NEBULA_OK=1
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc), ShellQuote(timer), ShellQuote(svc))
	return b.String()
}

// buildLogsScript fetches journal lines for a task's service.
func buildLogsScript(name string, lines int) string {
	svc := unitNamePrefix + name + ".service"
	timer := unitNamePrefix + name + ".timer"
	var b strings.Builder
	b.WriteString(shSudoInit)
	fmt.Fprintf(&b, `TIMER=%s
SERVICE=%s
SERVICE_UNIT=%s
if [ ! -e "$TIMER" ] && [ ! -e "$SERVICE" ]; then echo NEBULA_NOT_FOUND=1; exit 15; fi
echo NEBULA_LOGS_BEGIN
$SUDO journalctl -u "$SERVICE_UNIT" -n %d --no-pager -o short-iso 2>/dev/null | base64 | tr -d '\n' || true
echo
echo NEBULA_LOGS_END
`, ShellQuote("/etc/systemd/system/"+timer), ShellQuote("/etc/systemd/system/"+svc), ShellQuote(svc), lines)
	return b.String()
}
