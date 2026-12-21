package dbmgr

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Engine identifiers accepted by the API. "mariadb" is treated as "mysql".
const (
	EnginePostgreSQL = "postgresql"
	EngineMySQL      = "mysql"
)

var (
	rePGDBName     = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
	reMySQLDBName  = regexp.MustCompile(`^[A-Za-z0-9_$-]{1,64}$`)
	reIdent        = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$`)
	reUsername     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`)
	reMySQLHost    = regexp.MustCompile(`^[A-Za-z0-9_.%:-]{1,255}$`)
	reNetHost      = regexp.MustCompile(`^[A-Za-z0-9_.:\[\]-]{1,255}$`)
	reEncoding     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	reCollate      = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
	reBackupFile   = regexp.MustCompile(`^nebula-db-[A-Za-z0-9_$-]+-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.sql(\.gz)?$`)
	reBackupDBPart = regexp.MustCompile(`^nebula-db-(.+)-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.sql(\.gz)?$`)
)

// NormalizeEngine maps aliases to canonical engine ids.
func NormalizeEngine(raw string) (string, error) {
	e := strings.ToLower(strings.TrimSpace(raw))
	switch e {
	case "postgres", "postgresql", "pgsql":
		return EnginePostgreSQL, nil
	case "mysql", "mariadb":
		return EngineMySQL, nil
	}
	return "", errBad("不支持的数据库引擎：" + raw + "（仅支持 postgresql / mysql / mariadb）")
}

// ValidateDBName validates a database name for creation. PostgreSQL restricts
// names to lower-case identifiers; MySQL/MariaDB allow a slightly wider set.
func ValidateDBName(engine, raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", errBad("数据库名称不能为空")
	}
	if engine == EnginePostgreSQL {
		if !rePGDBName.MatchString(name) {
			return "", errBad("数据库名称不合法：PostgreSQL 仅允许小写字母、数字和下划线，且以字母或下划线开头（最长 63 个字符）")
		}
		return name, nil
	}
	if !reMySQLDBName.MatchString(name) {
		return "", errBad("数据库名称不合法：仅允许字母、数字、下划线、$ 和 -（最长 64 个字符）")
	}
	return name, nil
}

// ValidateIdent validates a generic identifier (database reference, table,
// schema, column). Values are additionally quote-wrapped before SQL use.
func ValidateIdent(raw, label string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errBad("缺少" + label)
	}
	if !reIdent.MatchString(s) {
		return "", errBad(label + "不合法：仅允许字母、数字、下划线、$ 和 -，且以字母、数字或下划线开头（最长 63 个字符）")
	}
	return s, nil
}

// ValidateUsername validates a database role/user name.
func ValidateUsername(raw string) (string, error) {
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", errBad("用户名不合法：不能包含控制字符或换行")
		}
	}
	u := strings.TrimSpace(raw)
	if u == "" {
		return "", errBad("用户名不能为空")
	}
	if !reUsername.MatchString(u) {
		return "", errBad("用户名不合法：仅允许字母、数字、下划线、横线，且以字母或下划线开头（最长 63 个字符）")
	}
	return u, nil
}

// ValidatePassword enforces password strength and rejects characters that
// complicate SQL string escaping (NUL, newlines, backslash).
func ValidatePassword(raw string) error {
	if utf8.RuneCountInString(raw) < 8 {
		return errBad("密码长度至少为 8 个字符")
	}
	if len(raw) > 256 {
		return errBad("密码长度不能超过 256 个字符")
	}
	if strings.ContainsAny(raw, "\x00\n\r\\") {
		return errBad("密码不能包含换行符、反斜杠或 NUL 字符")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return errBad("密码不能包含控制字符")
		}
	}
	return nil
}

// ValidatePrivileges normalizes the privileges preset.
func ValidatePrivileges(raw string) (string, error) {
	p := strings.ToLower(strings.TrimSpace(raw))
	if p == "" {
		return "all", nil
	}
	switch p {
	case "all", "readonly", "custom":
		return p, nil
	}
	return "", errBad("不支持的权限类型：" + raw + "（可选 all / readonly / custom）")
}

// ValidateMySQLHost validates the host part of a MySQL account.
func ValidateMySQLHost(raw string) (string, error) {
	h := strings.TrimSpace(raw)
	if h == "" {
		return "%", nil
	}
	if !reMySQLHost.MatchString(h) {
		return "", errBad("MySQL 主机不合法：" + raw)
	}
	return h, nil
}

// ValidateNetHost validates a TCP host for custom connections.
func ValidateNetHost(raw string) (string, error) {
	h := strings.TrimSpace(raw)
	if h == "" {
		return "", errBad("连接主机不能为空")
	}
	if !reNetHost.MatchString(h) {
		return "", errBad("连接主机不合法：" + raw)
	}
	return h, nil
}

// ValidatePort validates a TCP port.
func ValidatePort(port, def int) (int, error) {
	if port == 0 {
		port = def
	}
	if port < 1 || port > 65535 {
		return 0, errBad("端口不合法：取值范围 1-65535")
	}
	return port, nil
}

// ValidateEncoding validates a charset/encoding name.
func ValidateEncoding(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if !reEncoding.MatchString(s) {
		return "", errBad("编码名称不合法：" + raw)
	}
	return s, nil
}

// ValidateCollate validates a collation identifier.
func ValidateCollate(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if !reCollate.MatchString(s) {
		return "", errBad("排序规则名称不合法：" + raw)
	}
	return s, nil
}

// ValidateBackupFile validates a backup file basename and rejects path tricks.
func ValidateBackupFile(raw string) (string, error) {
	f := strings.TrimSpace(raw)
	if f == "" {
		return "", errBad("缺少备份文件名")
	}
	if strings.Contains(f, "/") || strings.Contains(f, "..") || !reBackupFile.MatchString(f) {
		return "", errBad("备份文件名不合法")
	}
	return f, nil
}

// BackupDBFromFile extracts the database name embedded in a backup filename.
func BackupDBFromFile(file string) string {
	m := reBackupDBPart.FindStringSubmatch(file)
	if len(m) >= 2 {
		return m[1]
	}
	return ""
}

// IsSystemDatabase reports whether a database must not be dropped.
func IsSystemDatabase(engine, name string) bool {
	n := strings.ToLower(name)
	if engine == EnginePostgreSQL {
		switch n {
		case "postgres", "template0", "template1":
			return true
		}
		return false
	}
	switch n {
	case "mysql", "information_schema", "performance_schema", "sys":
		return true
	}
	return false
}

// IsSystemUser reports whether a database user must not be dropped or have its
// password changed via the panel.
func IsSystemUser(engine, name, host string) bool {
	u := strings.ToLower(name)
	if engine == EnginePostgreSQL {
		return u == "postgres" || u == "root" || strings.HasPrefix(u, "pg_")
	}
	if u == "root" || u == "debian-sys-maint" || strings.HasPrefix(u, "mysql.") {
		return true
	}
	return false
}

/* ------------------------------ SQL quoting ------------------------------ */

// QuotePGIdent double-quotes a PostgreSQL identifier.
func QuotePGIdent(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

// QuoteMySQLIdent backtick-quotes a MySQL identifier.
func QuoteMySQLIdent(s string) string {
	return "`" + strings.ReplaceAll(s, "`", "``") + "`"
}

// QuotePgLiteral single-quotes a PostgreSQL string literal. Backslashes are
// rejected by ValidatePassword/identifiers; standard_conforming_strings is on
// by default, so ” doubling is sufficient.
func QuotePgLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// QuoteMySQLString single-quotes a MySQL string literal, escaping both
// backslash and single quote.
func QuoteMySQLString(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "'", "''")
	return "'" + s + "'"
}

// ShellQuote single-quotes a value for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// RedactSQL masks quoted literals that follow PASSWORD / IDENTIFIED BY in SQL
// statements before audit logging. It never returns credential material.
func RedactSQL(sql string) string {
	var out strings.Builder
	lower := strings.ToLower(sql)
	i := 0
	for i < len(sql) {
		// Look for "password" or "identified by" keywords.
		matched := 0
		if strings.HasPrefix(lower[i:], "password") {
			matched = len("password")
		} else if strings.HasPrefix(lower[i:], "identified") {
			rest := lower[i+len("identified"):]
			j := 0
			for j < len(rest) && (rest[j] == ' ' || rest[j] == '\t' || rest[j] == '\n' || rest[j] == '\r') {
				j++
			}
			if strings.HasPrefix(rest[j:], "by") {
				matched = len("identified") + j + 2
			}
		}
		if matched == 0 {
			out.WriteByte(sql[i])
			i++
			continue
		}
		out.WriteString(sql[i : i+matched])
		i += matched
		// Copy through '=' and whitespace up to the opening quote.
		for i < len(sql) && (sql[i] == ' ' || sql[i] == '\t' || sql[i] == '\n' || sql[i] == '\r' || sql[i] == '=') {
			out.WriteByte(sql[i])
			i++
		}
		if i < len(sql) && (sql[i] == '\'' || sql[i] == '"') {
			q := sql[i]
			out.WriteByte(q)
			i++
			for i < len(sql) {
				if sql[i] == q {
					if i+1 < len(sql) && sql[i+1] == q {
						i += 2
						continue
					}
					break
				}
				if sql[i] == '\\' && i+1 < len(sql) {
					i += 2
					continue
				}
				i++
			}
			out.WriteString("***")
			if i < len(sql) && sql[i] == q {
				out.WriteByte(q)
				i++
			}
		}
	}
	return out.String()
}

// SQLSnippet shortens a SQL statement for audit messages.
func SQLSnippet(sql string, maxRunes int) string {
	s := strings.Join(strings.Fields(RedactSQL(sql)), " ")
	if maxRunes <= 0 {
		maxRunes = 120
	}
	r := []rune(s)
	if len(r) > maxRunes {
		return string(r[:maxRunes]) + "…"
	}
	return s
}

/* ------------------------------ SQL safety ------------------------------ */

// StripSQL replaces string literals, quoted identifiers, dollar-quoted strings
// and comments with spaces so keyword checks never look inside quoted text.
// The returned text preserves token boundaries.
func StripSQL(engine, sql string) string {
	var b strings.Builder
	b.Grow(len(sql))
	n := len(sql)
	i := 0
	isMySQL := engine == EngineMySQL
	blank := func(s string) {
		for _, r := range s {
			if r == '\n' {
				b.WriteByte('\n')
			} else {
				b.WriteByte(' ')
			}
		}
	}
	for i < n {
		c := sql[i]
		// line comment --
		if c == '-' && i+1 < n && sql[i+1] == '-' {
			j := i + 2
			for j < n && sql[j] != '\n' {
				j++
			}
			blank(sql[i:j])
			i = j
			continue
		}
		// MySQL # comment
		if isMySQL && c == '#' {
			j := i + 1
			for j < n && sql[j] != '\n' {
				j++
			}
			blank(sql[i:j])
			i = j
			continue
		}
		// block comment /* ... */ (supports nesting in PG)
		if c == '/' && i+1 < n && sql[i+1] == '*' {
			depth := 1
			j := i + 2
			for j < n && depth > 0 {
				if sql[j] == '/' && j+1 < n && sql[j+1] == '*' {
					depth++
					j += 2
					continue
				}
				if sql[j] == '*' && j+1 < n && sql[j+1] == '/' {
					depth--
					j += 2
					continue
				}
				j++
			}
			blank(sql[i:j])
			i = j
			continue
		}
		// single quoted string
		if c == '\'' {
			j := i + 1
			for j < n {
				if isMySQL && sql[j] == '\\' && j+1 < n {
					j += 2
					continue
				}
				if sql[j] == '\'' {
					if j+1 < n && sql[j+1] == '\'' {
						j += 2
						continue
					}
					j++
					break
				}
				j++
			}
			blank("' '")
			i = j
			continue
		}
		// double quoted identifier / string
		if c == '"' {
			j := i + 1
			for j < n {
				if sql[j] == '"' {
					if j+1 < n && sql[j+1] == '"' {
						j += 2
						continue
					}
					j++
					break
				}
				j++
			}
			blank(`" "`)
			i = j
			continue
		}
		// backtick identifier (MySQL)
		if isMySQL && c == '`' {
			j := i + 1
			for j < n {
				if sql[j] == '`' {
					if j+1 < n && sql[j+1] == '`' {
						j += 2
						continue
					}
					j++
					break
				}
				j++
			}
			blank("` `")
			i = j
			continue
		}
		// dollar-quoted string (PostgreSQL)
		if !isMySQL && c == '$' {
			j := i + 1
			for j < n && (isIdentByte(sql[j])) {
				j++
			}
			if j < n && sql[j] == '$' {
				tag := sql[i : j+1]
				end := strings.Index(sql[j+1:], tag)
				if end >= 0 {
					endPos := j + 1 + end + len(tag)
					blank("' '")
					i = endPos
					continue
				}
			}
		}
		b.WriteByte(c)
		i++
	}
	return b.String()
}

func isIdentByte(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

var (
	reWordCopy   = regexp.MustCompile(`(?i)\bcopy\b`)
	reWordProg   = regexp.MustCompile(`(?i)\bprogram\b`)
	reWordMeta   = regexp.MustCompile(`^\s*\\`)
	reWordIdent  = regexp.MustCompile(`^[a-zA-Z]+`)
	reDangerPG   = regexp.MustCompile(`(?i)\b(lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_write_file|pg_write_binary_file|pg_ls_dir|pg_stat_file|pg_rotate_logfile|pg_start_backup|pg_stop_backup|dblink|dblink_exec)\s*\(`)
	reDangerPG2  = regexp.MustCompile(`(?i)\b(lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_write_file|pg_write_binary_file|pg_ls_dir|pg_stat_file|pg_rotate_logfile)\b`)
	reDangerMy   = regexp.MustCompile(`(?i)\b(into\s+(outfile|dumpfile)|load_file\s*\(|sys_exec\s*\(|sys_eval\s*\(|load\s+data\b)`)
	reMultiSemi  = regexp.MustCompile(`(?is)^\s*copy\b.*\bprogram\b`)
	reIdentStart = regexp.MustCompile(`^[a-zA-Z]`)
)

// queryLeadingKeywords are the keywords permitted at the start of a read-only
// statement. The leading keyword of "WITH ... INSERT" is further validated by
// the write-keyword scan.
var queryLeadingKeywords = map[string]bool{
	"SELECT": true, "WITH": true, "EXPLAIN": true, "SHOW": true,
	"DESCRIBE": true, "DESC": true, "VALUES": true, "TABLE": true,
}

// writeKeywords are never allowed in read-only mode even when nested inside a
// WITH / EXPLAIN wrapper.
var writeKeywords = map[string]bool{
	"INSERT": true, "UPDATE": true, "DELETE": true, "DROP": true, "ALTER": true,
	"CREATE": true, "TRUNCATE": true, "GRANT": true, "REVOKE": true, "COPY": true,
	"CALL": true, "DO": true, "SET": true, "LOCK": true, "MERGE": true,
	"VACUUM": true, "ANALYZE": true, "REINDEX": true, "CLUSTER": true, "REFRESH": true,
	"COMMENT": true, "LOAD": true, "REPLACE": true, "RENAME": true, "IMPORT": true,
	"HANDLER": true, "ATTACH": true, "DETACH": true, "PRAGMA": true, "EXECUTE": true,
	"PREPARE": true, "DEALLOCATE": true, "DISCARD": true, "NOTIFY": true, "LISTEN": true,
}

// FirstKeyword returns the leading SQL keyword (upper-case) of the stripped
// statement, or "" if none.
func FirstKeyword(stripped string) string {
	s := strings.TrimSpace(stripped)
	// Skip leading parentheses (e.g. "(SELECT ...)") for the keyword scan.
	for strings.HasPrefix(s, "(") {
		s = strings.TrimSpace(s[1:])
	}
	m := reWordIdent.FindString(s)
	return strings.ToUpper(m)
}

// CheckDangerousSQL rejects statements that can escape to the OS or read/write
// server files. It always applies regardless of read-only mode.
func CheckDangerousSQL(engine, sql string) error {
	stripped := StripSQL(engine, sql)
	// psql/mysql client meta-commands (backslash commands) are lines starting
	// with "\" anywhere in the input.
	for _, line := range strings.Split(stripped, "\n") {
		if reWordMeta.MatchString(line) {
			return errBad("出于安全原因被禁止：不允许执行客户端元命令（\\...）")
		}
	}
	if engine == EngineMySQL {
		// mysql client commands that can reach the shell or files.
		for _, line := range strings.Split(stripped, "\n") {
			t := strings.ToLower(strings.TrimSpace(line))
			for _, cmd := range []string{"system ", "source ", "\\!", "tee ", "pager ", "shell ", "connect ", "edit "} {
				if strings.HasPrefix(t, cmd) {
					return errBad("出于安全原因被禁止：不允许使用 MySQL 客户端命令")
				}
			}
		}
		if m := reDangerMy.FindString(stripped); m != "" {
			return errBad("出于安全原因被禁止：不允许执行 " + strings.ToUpper(strings.TrimSpace(m)) + " 相关文件/系统操作")
		}
		return nil
	}
	if reWordCopy.MatchString(stripped) && reWordProg.MatchString(stripped) {
		return errBad("出于安全原因被禁止：不允许执行 COPY ... PROGRAM（可执行系统命令）")
	}
	if m := reDangerPG.FindString(stripped); m != "" {
		return errBad("出于安全原因被禁止：不允许调用高危函数 " + strings.TrimSuffix(strings.TrimSpace(m), "("))
	}
	if m := reDangerPG2.FindString(stripped); m != "" {
		return errBad("出于安全原因被禁止：不允许调用高危函数 " + m)
	}
	return nil
}

// CheckReadOnly validates that sql is a single read-only query statement.
func CheckReadOnly(engine, sql string) error {
	stripped := StripSQL(engine, sql)
	kw := FirstKeyword(stripped)
	if kw == "" {
		return errBad("SQL 语句不能为空")
	}
	if !queryLeadingKeywords[kw] {
		return errBad("只读模式仅允许查询语句（SELECT / WITH / SHOW / EXPLAIN 等），当前语句以 " + kw + " 开头；如需执行写操作请关闭只读模式")
	}
	// Scan every identifier token for write keywords.
	for _, tok := range regexp.MustCompile(`[A-Za-z_]+`).FindAllString(stripped, -1) {
		up := strings.ToUpper(tok)
		if writeKeywords[up] {
			return errBad("只读模式仅允许查询语句：语句中包含写操作关键字 " + up + "；如需执行写操作请关闭只读模式")
		}
	}
	return nil
}

// CheckSingleStatement rejects input containing more than one SQL statement.
// Trailing semicolons and comments are allowed.
func CheckSingleStatement(engine, sql string) error {
	n := len(sql)
	i := 0
	seenSemi := false
	for i < n {
		c := sql[i]
		if c == '-' && i+1 < n && sql[i+1] == '-' {
			for i < n && sql[i] != '\n' {
				i++
			}
			continue
		}
		if engine == EngineMySQL && c == '#' {
			for i < n && sql[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && sql[i+1] == '*' {
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if sql[i] == '/' && i+1 < n && sql[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if sql[i] == '*' && i+1 < n && sql[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			continue
		}
		if c == '\'' || c == '"' || (engine == EngineMySQL && c == '`') {
			q := c
			i++
			for i < n {
				if engine == EngineMySQL && q == '\'' && sql[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if sql[i] == q {
					if i+1 < n && sql[i+1] == q {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		if engine != EngineMySQL && c == '$' {
			j := i + 1
			for j < n && isIdentByte(sql[j]) {
				j++
			}
			if j < n && sql[j] == '$' {
				tag := sql[i : j+1]
				if end := strings.Index(sql[j+1:], tag); end >= 0 {
					i = j + 1 + end + len(tag)
					continue
				}
			}
		}
		if c == ';' {
			seenSemi = true
			i++
			continue
		}
		if seenSemi {
			if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == '\v' {
				i++
				continue
			}
			return errBad("一次仅支持执行一条 SQL 语句")
		}
		i++
	}
	return nil
}

// ValidateSQL performs all pre-execution safety checks and returns the trimmed
// statement. readonly controls the read-only keyword policy.
func ValidateSQL(engine, sql string, readonly bool) (string, error) {
	s := strings.TrimSpace(sql)
	if s == "" {
		return "", errBad("SQL 语句不能为空")
	}
	if len(sql) > 200*1024 {
		return "", errBad("SQL 语句过长（最大 200KB）")
	}
	if strings.ContainsRune(sql, 0) {
		return "", errBad("SQL 语句包含非法字符")
	}
	if err := CheckDangerousSQL(engine, s); err != nil {
		return "", err
	}
	if err := CheckSingleStatement(engine, s); err != nil {
		return "", err
	}
	if readonly {
		if err := CheckReadOnly(engine, s); err != nil {
			return "", err
		}
	}
	return s, nil
}

// IsQuerySQL reports whether a statement is expected to return rows (used to
// decide whether psql output is CSV data or a command tag).
func IsQuerySQL(engine, sql string) bool {
	stripped := StripSQL(engine, sql)
	switch FirstKeyword(stripped) {
	case "SELECT", "WITH", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "VALUES", "TABLE":
		return true
	}
	return false
}

// FormatBytes renders a byte count in human-readable units.
func FormatBytes(n int64) string {
	if n < 0 {
		n = 0
	}
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit && exp < 4; v /= unit {
		div *= unit
		exp++
	}
	units := []string{"KB", "MB", "GB", "TB", "PB"}
	return fmt.Sprintf("%.1f %s", float64(n)/float64(div), units[exp])
}
