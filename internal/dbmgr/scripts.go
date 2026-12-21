package dbmgr

import (
	"encoding/base64"
	"fmt"
	"strings"
)

// ConnSpec describes how to reach a database engine on the target host: either
// through local passwordless socket auth (local mode) or a custom TCP endpoint
// (custom mode, backed by an in-memory Session).
type ConnSpec struct {
	Engine   string
	Mode     string // "local" | "custom"
	Host     string
	Port     int
	User     string
	Password string
	Database string
}

// shPreamble is shared by all remote scripts. It never interpolates user
// input; it only defines helper functions and checks sudo availability.
const shPreamble = `cd / 2>/dev/null || true
SUDO=''
if [ "$(id -u)" = "0" ]; then
  SUDO=''
else
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
sudo_run() { if [ "$(id -u)" = "0" ]; then "$@"; else sudo -n "$@"; fi; }
pg_local() { if [ "$(id -u)" = "0" ]; then runuser -u postgres -- "$@"; else sudo -n -u postgres -- "$@"; fi; }
mysql_local() { if [ "$(id -u)" = "0" ]; then "$@"; else sudo -n "$@"; fi; }
pick_pg_tool() {
  _tool="$1"; _best=""
  for _d in /usr/lib/postgresql/*/bin; do
    [ -x "$_d/$_tool" ] || continue
    _v=$(basename "$(dirname "$_d")")
    case "$_v" in ''|*[!0-9]*) continue;; esac
    if [ -z "$_best" ] || [ "$_v" -gt "$_best" ]; then _best="$_v"; fi
  done
  if [ -n "$_best" ]; then printf '%s' "/usr/lib/postgresql/$_best/bin/$_tool"; else command -v "$_tool" 2>/dev/null || printf '%s' "$_tool"; fi
}
read_pw_b64() {
  IFS= read -r NEBULA_PW_B64 || true
  NEBULA_PW_B64=$(printf '%s' "$NEBULA_PW_B64" | tr -d ' \t\r\n')
  NEBULA_PW_SECRET=$(printf '%s' "$NEBULA_PW_B64" | base64 -d 2>/dev/null)
  unset NEBULA_PW_B64
  export NEBULA_PW_SECRET
}
`

// shPgLocalPreamble adds the postgres OS-user presence check for local mode.
const shPgLocalPreamble = `if ! id postgres >/dev/null 2>&1; then echo 'NEBULA_NO_PG_USER' >&2; exit 98; fi
PSQL_BIN=$(pick_pg_tool psql)
if [ ! -x "$PSQL_BIN" ] && ! command -v "$PSQL_BIN" >/dev/null 2>&1; then echo 'NEBULA_NO_PG_CLIENT' >&2; exit 96; fi
`

const shMySQLClientPreamble = `MYSQL_BIN=$(command -v mysql 2>/dev/null || command -v mariadb 2>/dev/null || true)
if [ -z "$MYSQL_BIN" ]; then echo 'NEBULA_NO_MYSQL_CLIENT' >&2; exit 96; fi
`

func encodeStdinPassword(pw string) string {
	return base64.StdEncoding.EncodeToString([]byte(pw))
}

// pgConnArgs returns shell-quoted connection flags for psql/pg_dump/pg_restore.
func pgConnArgs(c ConnSpec) string {
	if c.Mode != "custom" {
		return ""
	}
	return fmt.Sprintf("-h %s -p %d -U %s", ShellQuote(c.Host), c.Port, ShellQuote(c.User))
}

// mysqlConnArgs returns shell-quoted connection flags for mysql/mysqldump.
func mysqlConnArgs(c ConnSpec) string {
	if c.Mode != "custom" {
		return ""
	}
	return fmt.Sprintf("-h %s -P %d -u %s", ShellQuote(c.Host), c.Port, ShellQuote(c.User))
}

// pgOptions builds a PGOPTIONS value (no single quotes inside).
func pgOptions(readonly bool, timeoutSec int) string {
	parts := []string{}
	if timeoutSec > 0 {
		parts = append(parts, fmt.Sprintf("-c statement_timeout=%d", timeoutSec*1000))
	}
	if readonly {
		parts = append(parts, "-c default_transaction_read_only=on")
	}
	return strings.Join(parts, " ")
}

// buildPGInteractiveExec builds a shell command that runs psql with the given
// extra psql flags, reading SQL from stdin (after an optional base64 password
// line in custom mode).
func buildPGExec(c ConnSpec, database string, readonly bool, timeoutSec int, psqlFlags string) string {
	opts := pgOptions(readonly, timeoutSec)
	var b strings.Builder
	b.WriteString(shPreamble)
	if c.Mode == "custom" {
		b.WriteString("read_pw_b64\n")
		b.WriteString("export PGPASSWORD=\"$NEBULA_PW_SECRET\"\n")
		b.WriteString("unset NEBULA_PW_SECRET\n")
		// For custom connections psql is resolved from PATH / pg_wrapper.
		b.WriteString(fmt.Sprintf("PSQL_BIN=$(pick_pg_tool psql); if [ ! -x \"$PSQL_BIN\" ] && ! command -v \"$PSQL_BIN\" >/dev/null 2>&1; then echo 'NEBULA_NO_PG_CLIENT' >&2; exit 96; fi\n"))
		b.WriteString(fmt.Sprintf("exec env PGOPTIONS=%s \"$PSQL_BIN\" %s %s %s -f -\n",
			ShellQuote(opts), psqlFlags, pgConnArgs(c), pgDBFlag(database)))
		return b.String()
	}
	b.WriteString(shPgLocalPreamble)
	b.WriteString(fmt.Sprintf("pg_local env PGOPTIONS=%s \"$PSQL_BIN\" %s %s -f -\n",
		ShellQuote(opts), psqlFlags, pgDBFlag(database)))
	return b.String()
}

func pgDBFlag(database string) string {
	if database == "" {
		return ""
	}
	return "--dbname=" + ShellQuote(database)
}

// buildPGScriptExec builds a psql command executing a fixed metadata script
// (markers via \echo), reading SQL from stdin.
func buildPGScriptExec(c ConnSpec, database string, script string) (string, []byte) {
	flags := "-X -q --csv -P " + ShellQuote("null="+NullMarker) + " -v ON_ERROR_STOP=1"
	cmd := buildPGExec(c, database, false, 30, flags)
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	return cmd, stdin
}

// buildPGQueryExec builds the psql invocation for the SQL console. SQL is
// delivered via stdin only (never in the command line).
func buildPGQueryExec(c ConnSpec, database string, readonly bool, timeoutSec int, sql string) (string, []byte) {
	flags := "-X --csv -P " + ShellQuote("null="+NullMarker) + " -v ON_ERROR_STOP=1"
	cmd := buildPGExec(c, database, readonly, timeoutSec, flags)
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(sql)...)
	if !strings.HasSuffix(sql, "\n") {
		stdin = append(stdin, '\n')
	}
	return cmd, stdin
}

// buildMySQLExec builds a shell command invoking the mysql client with the
// given extra flags, reading SQL from stdin (after an optional base64 password
// line in custom mode).
func buildMySQLExec(c ConnSpec, database string, extraFlags string) string {
	var b strings.Builder
	b.WriteString(shPreamble)
	b.WriteString(shMySQLClientPreamble)
	dbFlag := ""
	if database != "" {
		dbFlag = "--database=" + ShellQuote(database)
	}
	if c.Mode == "custom" {
		b.WriteString("read_pw_b64\n")
		b.WriteString("export MYSQL_PWD=\"$NEBULA_PW_SECRET\"\n")
		b.WriteString("unset NEBULA_PW_SECRET\n")
		b.WriteString(fmt.Sprintf("exec \"$MYSQL_BIN\" %s %s %s %s\n", mysqlConnArgs(c), extraFlags, dbFlag, ""))
		return b.String()
	}
	b.WriteString(fmt.Sprintf("mysql_local \"$MYSQL_BIN\" %s %s\n", extraFlags, dbFlag))
	return b.String()
}

// buildMySQLScriptExec runs a fixed metadata SQL script (with section marker
// SELECTs) via mysql --xml.
func buildMySQLScriptExec(c ConnSpec, database string, script string) (string, []byte) {
	cmd := buildMySQLExec(c, database, "--xml --default-character-set=utf8mb4")
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	if !strings.HasSuffix(script, "\n") {
		stdin = append(stdin, '\n')
	}
	return cmd, stdin
}

// buildMySQLQueryExec builds the mysql --xml invocation for the SQL console.
// In read-only mode the statement is wrapped in START TRANSACTION READ ONLY so
// accidental DML is rejected by the engine as a second line of defence.
func buildMySQLQueryExec(c ConnSpec, database string, readonly bool, timeoutSec int, sql string) (string, []byte) {
	stmt := strings.TrimRight(strings.TrimSpace(sql), "; \t\r\n")
	ms := timeoutSec * 1000
	if ms <= 0 {
		ms = 10000
	}
	var pre string
	if readonly {
		pre = fmt.Sprintf("SET SESSION max_execution_time=%d;\nSTART TRANSACTION READ ONLY;\n%s;\nROLLBACK;\n", ms, stmt)
	} else if IsQuerySQL(EngineMySQL, stmt) {
		pre = fmt.Sprintf("SET SESSION max_execution_time=%d;\n%s;\n", ms, stmt)
	} else {
		pre = fmt.Sprintf("SET SESSION max_execution_time=%d;\n%s;\nSELECT ROW_COUNT() AS __nebula_affected_rows;\n", ms, stmt)
	}
	cmd := buildMySQLExec(c, database, "--xml --default-character-set=utf8mb4")
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(pre)...)
	return cmd, stdin
}

// buildPGRunScriptExec runs an arbitrary fixed psql script (already built from
// validated values) in a given database. Used for management statements.
func buildPGRunScriptExec(c ConnSpec, database string, readonly bool, timeoutSec int, script string) (string, []byte) {
	flags := "-X -q -v ON_ERROR_STOP=1"
	cmd := buildPGExec(c, database, readonly, timeoutSec, flags)
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	return cmd, stdin
}

// buildPGRunScriptCSV is like buildPGRunScriptExec but with CSV output for
// management existence checks.
func buildPGRunScriptCSV(c ConnSpec, database string, script string) (string, []byte) {
	flags := "-X -q --csv -P " + ShellQuote("null="+NullMarker) + " -v ON_ERROR_STOP=1"
	cmd := buildPGExec(c, database, false, 20, flags)
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	return cmd, stdin
}

// buildMySQLRunScriptExec runs a fixed mysql script (management statements).
func buildMySQLRunScriptExec(c ConnSpec, database string, script string) (string, []byte) {
	cmd := buildMySQLExec(c, database, "--batch --default-character-set=utf8mb4")
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	return cmd, stdin
}

// buildMySQLRunScriptXML is management-script variant with XML output so
// existence checks and SHOW CREATE TABLE are unambiguous.
func buildMySQLRunScriptXML(c ConnSpec, database string, script string) (string, []byte) {
	cmd := buildMySQLExec(c, database, "--xml --default-character-set=utf8mb4")
	var stdin []byte
	if c.Mode == "custom" {
		stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
	}
	stdin = append(stdin, []byte(script)...)
	return cmd, stdin
}

// buildPGDumpExec builds the shell command for pg_dump (no stdin in local mode,
// base64 password line in custom mode). In custom mode the password export is
// expected to be set up by the caller (via read_pw_b64 once at the top of the
// script) so the dump command itself contains no preamble.
func buildPGDumpExec(c ConnSpec, database string) string {
	opts := pgOptions(false, 0)
	if c.Mode == "custom" {
		return fmt.Sprintf("PG_DUMP_BIN=$(pick_pg_tool pg_dump)\nif [ ! -x \"$PG_DUMP_BIN\" ] && ! command -v \"$PG_DUMP_BIN\" >/dev/null 2>&1; then echo 'NEBULA_NO_PG_DUMP' >&2; exit 96; fi\nPGOPTIONS=%s \"$PG_DUMP_BIN\" --clean --if-exists --inserts --no-owner --no-privileges %s --dbname=%s\n",
			ShellQuote(opts), pgConnArgs(c), ShellQuote(database))
	}
	return "PG_DUMP_BIN=$(pick_pg_tool pg_dump)\nif [ ! -x \"$PG_DUMP_BIN\" ] && ! command -v \"$PG_DUMP_BIN\" >/dev/null 2>&1; then echo 'NEBULA_NO_PG_DUMP' >&2; exit 96; fi\nif ! id postgres >/dev/null 2>&1; then echo 'NEBULA_NO_PG_USER' >&2; exit 98; fi\npg_local env PGOPTIONS=" + ShellQuote(opts) + " \"$PG_DUMP_BIN\" --clean --if-exists --inserts --no-owner --no-privileges --dbname=" + ShellQuote(database) + "\n"
}

// buildMySQLDumpExec builds the shell command for mysqldump. In custom mode
// the caller provides the password export via read_pw_b64 at the top.
func buildMySQLDumpExec(c ConnSpec, database string) string {
	if c.Mode == "custom" {
		return fmt.Sprintf("DUMP_BIN=$(command -v mysqldump 2>/dev/null || true)\nif [ -z \"$DUMP_BIN\" ]; then echo 'NEBULA_NO_MYSQLDUMP' >&2; exit 96; fi\n\"$DUMP_BIN\" %s --single-transaction --routines --triggers --no-tablespaces --default-character-set=utf8mb4 %s\n",
			mysqlConnArgs(c), ShellQuote(database))
	}
	return "DUMP_BIN=$(command -v mysqldump 2>/dev/null || true)\nif [ -z \"$DUMP_BIN\" ]; then echo 'NEBULA_NO_MYSQLDUMP' >&2; exit 96; fi\nmysql_local \"$DUMP_BIN\" --single-transaction --routines --triggers --no-tablespaces --default-character-set=utf8mb4 " + ShellQuote(database) + "\n"
}

// buildBackupScript wraps a dump command with backup directory setup, temp
// file, optional gzip and size reporting. dumpCmd is built from validated
// values; custom-mode dumpCmd consumes the password b64 line from stdin.
func buildBackupScript(c ConnSpec, database string, compress bool, dumpCmd string) (string, []byte) {
	ext := ".sql"
	gz := "0"
	if compress {
		ext = ".sql.gz"
		gz = "1"
	}
	var b strings.Builder
	b.WriteString(shPreamble)
	if c.Mode == "custom" {
		// The dump command starts with its own preamble/read_pw_b64; make sure
		// password reading happens once, at the top.
		b.WriteString("read_pw_b64\n")
	}
	b.WriteString("BKDIR=/var/backups/nebula-db\n")
	b.WriteString("sudo_run install -d -m 0700 -o \"$(id -u)\" -g \"$(id -g)\" \"$BKDIR\" || { echo 'NEBULA_BACKUP_DIR_FAIL' >&2; exit 95; }\n")
	b.WriteString("umask 077\n")
	b.WriteString(fmt.Sprintf("BASE=%s\n", ShellQuote("nebula-db-"+database)))
	b.WriteString(fmt.Sprintf("EXT=%s\nGZ=%s\n", ext, gz))
	b.WriteString(`TS=$(date +%Y%m%d-%H%M%S)
NAME="$BASE-$TS$EXT"
i=2
while [ -e "$BKDIR/$NAME" ]; do NAME="$BASE-$TS-$i$EXT"; i=$((i+1)); done
FILE="$BKDIR/$NAME"
TMP=$(mktemp /tmp/nebula-db-backup.XXXXXX) || exit 94
trap 'rm -f "$TMP"' EXIT
`)
	if c.Mode == "custom" {
		// Password was read once at the top of this script; export it for the
		// dump command inside the subshell.
		b.WriteString("(\n")
		b.WriteString("export PGPASSWORD=\"$NEBULA_PW_SECRET\"\n")
		b.WriteString("export MYSQL_PWD=\"$NEBULA_PW_SECRET\"\n")
		b.WriteString("unset NEBULA_PW_SECRET\n")
		b.WriteString(dumpCmd)
		b.WriteString(") > \"$TMP\" 2>/tmp/nebula-db-backup.err\n")
	} else {
		b.WriteString("(\n")
		b.WriteString(dumpCmd)
		b.WriteString(") > \"$TMP\" 2>/tmp/nebula-db-backup.err\n")
	}
	b.WriteString(`RC=$?
if [ "$RC" != "0" ]; then
  echo "NEBULA_BACKUP_ERROR=$(head -n 3 /tmp/nebula-db-backup.err 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
  echo "NEBULA_BACKUP_STDERR_BEGIN"
  head -c 4000 /tmp/nebula-db-backup.err 2>/dev/null
  echo
  echo "NEBULA_BACKUP_STDERR_END"
  exit "$RC"
fi
if [ "$GZ" = "1" ]; then
  gzip -c "$TMP" > "$FILE" || { echo 'NEBULA_BACKUP_GZIP_FAIL' >&2; exit 93; }
else
  cat "$TMP" > "$FILE" || { echo 'NEBULA_BACKUP_WRITE_FAIL' >&2; exit 93; }
fi
chmod 600 "$FILE" 2>/dev/null || true
SIZE=$(stat -c %s "$FILE" 2>/dev/null || echo 0)
echo "NEBULA_BACKUP_FILE=$NAME"
echo "NEBULA_BACKUP_SIZE=$SIZE"
`)
	return b.String(), backupStdin(c)
}

func backupStdin(c ConnSpec) []byte {
	if c.Mode == "custom" {
		return []byte(encodeStdinPassword(c.Password) + "\n")
	}
	return nil
}

// buildRestoreScript decompresses (if gz) the backup into a temp file and
// feeds it to psql / mysql.
func buildRestoreScript(c ConnSpec, engine, database, file string) (string, []byte) {
	filePath := "/var/backups/nebula-db/" + file
	var b strings.Builder
	b.WriteString(shPreamble)
	if c.Mode == "custom" {
		b.WriteString("read_pw_b64\n")
	}
	b.WriteString("F=" + ShellQuote(filePath) + "\n")
	b.WriteString("if [ ! -f \"$F\" ]; then echo 'NEBULA_BACKUP_NOT_FOUND' >&2; exit 92; fi\n")
	b.WriteString("TMP=$(mktemp /tmp/nebula-db-restore.XXXXXX) || exit 91\ntrap 'rm -f \"$TMP\"' EXIT\n")
	b.WriteString("case \"$F\" in *.gz) gzip -dc \"$F\" > \"$TMP\" || exit 90;; *) cat \"$F\" > \"$TMP\" || exit 90;; esac\n")
	if engine == EnginePostgreSQL {
		b.WriteString("PSQL_BIN=$(pick_pg_tool psql)\n")
		if c.Mode == "custom" {
			b.WriteString("export PGPASSWORD=\"$NEBULA_PW_SECRET\"\nunset NEBULA_PW_SECRET\n")
			b.WriteString(fmt.Sprintf("env PGOPTIONS=%s \"$PSQL_BIN\" -X -q -v ON_ERROR_STOP=1 %s --dbname=%s < \"$TMP\"\n",
				ShellQuote(pgOptions(false, 0)), pgConnArgs(c), ShellQuote(database)))
		} else {
			b.WriteString(shPgLocalPreamble)
			b.WriteString(fmt.Sprintf("pg_local env PGOPTIONS=%s \"$PSQL_BIN\" -X -q -v ON_ERROR_STOP=1 --dbname=%s < \"$TMP\"\n",
				ShellQuote(pgOptions(false, 0)), ShellQuote(database)))
		}
	} else {
		b.WriteString(shMySQLClientPreamble)
		if c.Mode == "custom" {
			b.WriteString("export MYSQL_PWD=\"$NEBULA_PW_SECRET\"\nunset NEBULA_PW_SECRET\n")
			b.WriteString(fmt.Sprintf("env \"$MYSQL_BIN\" %s --default-character-set=utf8mb4 --database=%s < \"$TMP\"\n", mysqlConnArgs(c), ShellQuote(database)))
		} else {
			b.WriteString(fmt.Sprintf("mysql_local \"$MYSQL_BIN\" --default-character-set=utf8mb4 --database=%s < \"$TMP\"\n", ShellQuote(database)))
		}
	}
	return b.String(), backupStdin(c)
}

// buildListBackupsScript lists backup files with size and mtime.
func buildListBackupsScript() string {
	return shPreamble + `BKDIR=/var/backups/nebula-db
if [ ! -d "$BKDIR" ]; then exit 0; fi
for f in "$BKDIR"/nebula-db-*; do
  [ -f "$f" ] || continue
  bn=$(basename -- "$f")
  sz=$(stat -c %s -- "$f" 2>/dev/null || echo 0)
  mt=$(stat -c %Y -- "$f" 2>/dev/null || echo 0)
  echo "NEBULA_BACKUP_ITEM=$bn|$sz|$mt"
done
`
}

// buildBackupStatScript checks a backup file exists and prints its size.
func buildBackupStatScript(file string) string {
	filePath := "/var/backups/nebula-db/" + file
	return shPreamble + "F=" + ShellQuote(filePath) + `
if [ ! -f "$F" ]; then echo 'NEBULA_BACKUP_NOT_FOUND'; exit 4; fi
stat -c %s -- "$F" 2>/dev/null || echo 0
`
}

// buildBackupDeleteScript removes a backup file.
func buildBackupDeleteScript(file string) string {
	filePath := "/var/backups/nebula-db/" + file
	return shPreamble + "F=" + ShellQuote(filePath) + `
if [ ! -f "$F" ]; then echo 'NEBULA_BACKUP_NOT_FOUND'; exit 4; fi
if ! rm -f -- "$F" 2>/dev/null; then sudo_run rm -f -- "$F" || exit 1; fi
echo 'NEBULA_BACKUP_DELETED'
`
}

// buildBackupDownloadScript cats a backup file to stdout.
func buildBackupDownloadScript(file string) string {
	filePath := "/var/backups/nebula-db/" + file
	return shPreamble + "F=" + ShellQuote(filePath) + `
if [ -f "$F" ] && [ -r "$F" ]; then exec cat -- "$F"; fi
if [ -f "$F" ]; then exec sudo_run cat -- "$F"; fi
echo 'NEBULA_BACKUP_NOT_FOUND' >&2
exit 4
`
}

// buildStatusScript performs one-round-trip engine detection.
func buildStatusScript() string {
	return `cd / 2>/dev/null || true
echo "NEBULA_HOSTNAME=$(hostname 2>/dev/null | head -n1)"
DISK=$(df -Pk / 2>/dev/null | awk 'NR==2 {print $2" "$3" "$4}')
echo "NEBULA_DISK=$DISK"
SUDO_OK=0
if [ "$(id -u)" = "0" ] || sudo -n true 2>/dev/null; then SUDO_OK=1; fi
echo "NEBULA_SUDO_AVAILABLE=$SUDO_OK"
pg_local() { if [ "$(id -u)" = "0" ]; then runuser -u postgres -- "$@"; else sudo -n -u postgres -- "$@"; fi; }
mysql_local() { if [ "$(id -u)" = "0" ]; then "$@"; else sudo -n "$@"; fi; }
### POSTGRESQL
PG_INSTALLED=0; PG_ACTIVE=0; PG_VERSION=""; PG_PORT=5432; PG_SOCKET=/var/run/postgresql; PG_DATA=""; PG_CAN=0; PG_ERR=""; PG_DBCOUNT=""; PG_SERVERVER=""
PG_UNIT_ACTIVE=0
for unit in postgresql postgresql@14-main postgresql@15-main postgresql@16-main; do
  a=$(systemctl is-active "$unit" 2>/dev/null | head -n1 || true)
  if [ "$a" = "active" ] || [ "$a" = "reloading" ]; then PG_UNIT_ACTIVE=1; fi
done
if [ "$PG_UNIT_ACTIVE" = "0" ] && command -v systemctl >/dev/null 2>&1; then
  for unit in $(systemctl list-units --type=service --state=active --no-legend 'postgresql*' 2>/dev/null | awk '{print $1}'); do
    case "$unit" in postgresql*) PG_UNIT_ACTIVE=1;; esac
  done
fi
PG_ACTIVE=$PG_UNIT_ACTIVE
if command -v psql >/dev/null 2>&1; then
  PG_INSTALLED=1
  PG_VERSION=$(psql --version 2>&1 | head -n1 | tr '\n' ' ')
  for f in /etc/postgresql/*/main/postgresql.conf; do
    [ -f "$f" ] || continue
    v=$(grep -E '^[[:space:]]*port[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E 's/[^0-9]*([0-9]+).*/\1/')
    [ -n "$v" ] && PG_PORT="$v"
    v=$(grep -E '^[[:space:]]*unix_socket_directories[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E "s/^[^=]*=[[:space:]]*'?([^', ]+).*/\1/")
    [ -n "$v" ] && PG_SOCKET="$v"
    v=$(grep -E '^[[:space:]]*data_directory[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E "s/^[^=]*=[[:space:]]*'?([^']+).*/\1/")
    [ -n "$v" ] && PG_DATA="$v"
    ver=$(basename "$(dirname "$(dirname "$f")")")
    [ -z "$PG_DATA" ] && PG_DATA="/var/lib/postgresql/$ver/main"
  done
  if command -v pg_lsclusters >/dev/null 2>&1; then
    line=$(pg_lsclusters --no-header 2>/dev/null | head -n1)
    if [ -n "$line" ]; then
      cport=$(printf '%s' "$line" | awk '{print $3}')
      [ -n "$cport" ] && PG_PORT="$cport"
      cst=$(printf '%s' "$line" | awk '{print $4}')
      [ "$cst" = "online" ] && PG_ACTIVE=1
      cdata=$(printf '%s' "$line" | awk '{print $6}')
      [ -n "$cdata" ] && PG_DATA="$cdata"
    fi
  fi
  if [ "$SUDO_OK" = "1" ] && { id postgres >/dev/null 2>&1 || [ "$(id -u)" = "0" ]; }; then
    if command -v timeout >/dev/null 2>&1; then TMO='timeout 6'; else TMO=''; fi
    RES=$(pg_local env $TMO psql -X -q -At -c 'SELECT 1' 2>&1); RC=$?
    if [ "$RC" = "0" ]; then
      PG_CAN=1
      PG_DBCOUNT=$(pg_local env $TMO psql -X -q -At -c 'SELECT count(*) FROM pg_database WHERE NOT datistemplate' 2>/dev/null | head -n1)
      PG_SERVERVER=$(pg_local env $TMO psql -X -q -At -c "SELECT current_setting('server_version')" 2>/dev/null | head -n1)
    else
      PG_CAN=0
      PG_ERR=$(printf '%s' "$RES" | head -n2 | tr '\n' ' ' | cut -c1-240)
    fi
  else
    PG_ERR="无免密 sudo 权限或 postgres 系统用户不存在"
  fi
else
  PG_ERR="未检测到 PostgreSQL 客户端（psql）"
fi
echo "NEBULA_PG_INSTALLED=$PG_INSTALLED"
echo "NEBULA_PG_ACTIVE=$PG_ACTIVE"
echo "NEBULA_PG_VERSION=$PG_VERSION"
echo "NEBULA_PG_PORT=$PG_PORT"
echo "NEBULA_PG_SOCKET=$PG_SOCKET"
echo "NEBULA_PG_DATA_DIR=$PG_DATA"
echo "NEBULA_PG_CAN_CONNECT=$PG_CAN"
echo "NEBULA_PG_CONNECT_ERROR=$PG_ERR"
echo "NEBULA_PG_DB_COUNT=$PG_DBCOUNT"
echo "NEBULA_PG_SERVER_VERSION=$PG_SERVERVER"
### MYSQL
MY_INSTALLED=0; MY_ACTIVE=0; MY_VERSION=""; MY_PORT=3306; MY_SOCKET=/var/run/mysqld/mysqld.sock; MY_DATA=/var/lib/mysql; MY_CAN=0; MY_ERR=""; MY_DBCOUNT=""
MY_UNIT_ACTIVE=0
for unit in mysql mariadb mysqld; do
  a=$(systemctl is-active "$unit" 2>/dev/null | head -n1 || true)
  if [ "$a" = "active" ] || [ "$a" = "reloading" ]; then MY_UNIT_ACTIVE=1; fi
done
MY_ACTIVE=$MY_UNIT_ACTIVE
MY_CLIENT=$(command -v mysql 2>/dev/null || command -v mariadb 2>/dev/null || true)
if [ -n "$MY_CLIENT" ]; then
  MY_INSTALLED=1
  MY_VERSION=$("$MY_CLIENT" --version 2>&1 | head -n1 | tr '\n' ' ')
  for f in /etc/mysql/my.cnf /etc/mysql/mysql.conf.d/mysqld.cnf /etc/mysql/mariadb.conf.d/50-server.cnf; do
    [ -f "$f" ] || continue
    v=$(grep -E '^[[:space:]]*port[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E 's/[^0-9]*([0-9]+).*/\1/')
    [ -n "$v" ] && MY_PORT="$v"
    v=$(grep -E '^[[:space:]]*socket[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//')
    [ -n "$v" ] && MY_SOCKET="$v"
    v=$(grep -E '^[[:space:]]*datadir[[:space:]]*=' "$f" 2>/dev/null | tail -n1 | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//')
    [ -n "$v" ] && MY_DATA="$v"
  done
  if [ "$SUDO_OK" = "1" ]; then
    if command -v timeout >/dev/null 2>&1; then TMO='timeout 6'; else TMO=''; fi
    RES=$(mysql_local $TMO "$MY_CLIENT" --batch -N -B -e 'SELECT 1' 2>&1); RC=$?
    if [ "$RC" = "0" ]; then
      MY_CAN=1
      MY_DBCOUNT=$(mysql_local $TMO "$MY_CLIENT" --batch -N -B -e 'SELECT COUNT(*) FROM information_schema.SCHEMATA' 2>/dev/null | head -n1)
    else
      MY_CAN=0
      MY_ERR=$(printf '%s' "$RES" | head -n2 | tr '\n' ' ' | cut -c1-240)
    fi
  else
    MY_ERR="无免密 sudo 权限"
  fi
else
  MY_ERR="未检测到 MySQL/MariaDB 服务（mysql 客户端）"
fi
echo "NEBULA_MYSQL_INSTALLED=$MY_INSTALLED"
echo "NEBULA_MYSQL_ACTIVE=$MY_ACTIVE"
echo "NEBULA_MYSQL_VERSION=$MY_VERSION"
echo "NEBULA_MYSQL_PORT=$MY_PORT"
echo "NEBULA_MYSQL_SOCKET=$MY_SOCKET"
echo "NEBULA_MYSQL_DATA_DIR=$MY_DATA"
echo "NEBULA_MYSQL_CAN_CONNECT=$MY_CAN"
echo "NEBULA_MYSQL_CONNECT_ERROR=$MY_ERR"
echo "NEBULA_MYSQL_DB_COUNT=$MY_DBCOUNT"
`
}

// buildConnTestScript verifies a custom connection and returns the server
// version marker. Reads the password b64 line from stdin.
func buildConnTestScript(c ConnSpec) (string, []byte) {
	var b strings.Builder
	b.WriteString(shPreamble)
	b.WriteString("read_pw_b64\n")
	if c.Engine == EnginePostgreSQL {
		b.WriteString("PSQL_BIN=$(pick_pg_tool psql)\n")
		b.WriteString("if [ ! -x \"$PSQL_BIN\" ] && ! command -v \"$PSQL_BIN\" >/dev/null 2>&1; then echo 'NEBULA_NO_PG_CLIENT' >&2; exit 96; fi\n")
		b.WriteString("export PGPASSWORD=\"$NEBULA_PW_SECRET\"\nunset NEBULA_PW_SECRET\n")
		dbFlag := pgDBFlag(c.Database)
		if dbFlag == "" {
			dbFlag = "--dbname=postgres"
		}
		b.WriteString(fmt.Sprintf("OUT=$(env PGOPTIONS=%s timeout 10 \"$PSQL_BIN\" -X -q -At %s %s -c \"SELECT current_setting('server_version')\" 2>&1); RC=$?\n",
			ShellQuote("-c statement_timeout=8000"), pgConnArgs(c), dbFlag))
		b.WriteString("if [ \"$RC\" != \"0\" ]; then printf '%s\\n' \"$OUT\" >&2; exit 1; fi\n")
		b.WriteString("echo \"NEBULA_SERVER_VERSION=$(printf '%s' \"$OUT\" | head -n1)\"\n")
		return b.String(), backupStdin(c)
	}
	b.WriteString(shMySQLClientPreamble)
	b.WriteString("export MYSQL_PWD=\"$NEBULA_PW_SECRET\"\nunset NEBULA_PW_SECRET\n")
	dbFlag := ""
	if c.Database != "" {
		dbFlag = "--database=" + ShellQuote(c.Database)
	}
	b.WriteString(fmt.Sprintf("OUT=$(timeout 10 \"$MYSQL_BIN\" --batch -N -B %s %s -e 'SELECT VERSION()' 2>&1); RC=$?\n", mysqlConnArgs(c), dbFlag))
	b.WriteString("if [ \"$RC\" != \"0\" ]; then printf '%s\\n' \"$OUT\" >&2; exit 1; fi\n")
	b.WriteString("echo \"NEBULA_SERVER_VERSION=$(printf '%s' \"$OUT\" | head -n1)\"\n")
	return b.String(), backupStdin(c)
}
