package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// Database environment variable name detection (CONTRACT §2.5).
//
// Rules:
//   - Read-only, never executes project code, never prints or stores values.
//   - Records only variable names and their source file:line.
//   - Sources: .env* files, docker-compose, framework configs (Prisma, Drizzle,
//     Knex, TypeORM, Spring, .NET appsettings, Django/Flask/FastAPI) and
//     source code (process.env / import.meta.env / os.Getenv / viper /
//     envconfig / python os.environ).

type dbVar struct {
	name   string
	source string // "file:line"
}

type dbFinding struct {
	engine string
	urls   []dbVar
	parts  map[string]dbVar // host/port/database/username/password
	all    []string         // all sources in discovery order
	seen   map[string]bool
}

func newDBFinding(engine string) *dbFinding {
	if engine == "" {
		engine = "postgres"
	}
	return &dbFinding{engine: engine, parts: map[string]dbVar{}, seen: map[string]bool{}}
}

func (f *dbFinding) addSource(s string) {
	if s == "" || f.seen[s] {
		return
	}
	f.seen[s] = true
	f.all = append(f.all, s)
}

func (f *dbFinding) addURL(name, source string) {
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	for _, u := range f.urls {
		if u.name == name {
			f.addSource(source)
			return
		}
	}
	f.urls = append(f.urls, dbVar{name: name, source: source})
	f.addSource(source)
}

func (f *dbFinding) addPart(part, name, source string) {
	name = strings.TrimSpace(name)
	if name == "" || part == "" {
		return
	}
	if _, ok := f.parts[part]; !ok {
		f.parts[part] = dbVar{name: name, source: source}
	}
	f.addSource(source)
}

type dbDetector struct {
	dir         string
	found       map[string]*dbFinding
	composeHint string
}

func newDBDetector(dir string) *dbDetector {
	return &dbDetector{dir: dir, found: map[string]*dbFinding{}}
}

func (d *dbDetector) get(engine string) *dbFinding {
	engine = normalizeEngine(engine)
	f := d.found[engine]
	if f == nil {
		f = newDBFinding(engine)
		d.found[engine] = f
	}
	return f
}

func normalizeEngine(s string) string {
	low := strings.ToLower(strings.TrimSpace(s))
	switch {
	case strings.Contains(low, "mysql"), strings.Contains(low, "mariadb"):
		return "mysql"
	case strings.Contains(low, "postgres"), strings.Contains(low, "cockroach"), strings.Contains(low, "pg"):
		return "postgres"
	}
	return ""
}

// engineFromURLValue detects the engine from a connection string or jdbc URL.
func engineFromURLValue(v string) string {
	low := strings.ToLower(strings.TrimSpace(v))
	switch {
	case strings.HasPrefix(low, "mysql://"), strings.HasPrefix(low, "mariadb://"), strings.Contains(low, "jdbc:mysql:"), strings.Contains(low, "jdbc:mariadb:"):
		return "mysql"
	case strings.HasPrefix(low, "postgres://"), strings.HasPrefix(low, "postgresql://"), strings.Contains(low, "jdbc:postgresql:"):
		return "postgres"
	}
	return ""
}

// engineFromVarName infers engine from a variable name; may be empty.
func engineFromVarName(name string) string {
	low := strings.ToLower(name)
	switch {
	case strings.Contains(low, "mysql"), strings.Contains(low, "mariadb"):
		return "mysql"
	case strings.Contains(low, "postgres"), strings.Contains(low, "postgresql"):
		return "postgres"
	case strings.HasPrefix(low, "pg") && (len(low) == 2 || low[2] == '_' || strings.HasPrefix(low, "pghost")):
		return "postgres"
	}
	return ""
}

var reEnvKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// isOtherServiceKey filters variables belonging to non-SQL datastores/services.
func isOtherServiceKey(low string) bool {
	for _, bad := range []string{"redis", "mongo", "rabbit", "kafka", "elastic", "elasticsearch", "memcache", "cache", "smtp", "mail", "ssh", "jwt", "session_secret", "s3_", "minio", "aws_", "oss_"} {
		if strings.Contains(low, bad) {
			return true
		}
	}
	return false
}

// isDBRelatedName reports whether a variable name looks like a SQL database setting.
func isDBRelatedName(name string) bool {
	low := strings.ToLower(name)
	if isOtherServiceKey(low) {
		return false
	}
	if strings.HasPrefix(low, "database") || strings.HasPrefix(low, "postgres") || strings.HasPrefix(low, "mysql") || strings.HasPrefix(low, "mariadb") || strings.HasPrefix(low, "db_") || strings.Contains(low, "db_url") || strings.Contains(low, "db_dsn") || strings.Contains(low, "database_url") || strings.Contains(low, "dsn") || strings.Contains(low, "connectionstring") || strings.Contains(low, "connection_string") {
		return true
	}
	if low == "pghost" || low == "pgport" || low == "pgdatabase" || low == "pguser" || low == "pgpassword" {
		return true
	}
	if strings.HasPrefix(low, "pg") && (strings.HasSuffix(low, "_host") || strings.HasSuffix(low, "_port") || strings.HasSuffix(low, "_url") || strings.HasSuffix(low, "_dsn") || strings.HasSuffix(low, "_database") || strings.HasSuffix(low, "_db") || strings.HasSuffix(low, "_name") || strings.HasSuffix(low, "_user") || strings.HasSuffix(low, "_username") || strings.HasSuffix(low, "_password") || strings.HasSuffix(low, "_pass")) {
		return true
	}
	return false
}

var partSuffixes = []struct {
	part string
	sufs []string
}{
	{"password", []string{"_password", "_passwd", "_pwd", "_pass"}},
	{"username", []string{"_username", "_user", "_login"}},
	{"database", []string{"_database", "_dbname", "_db_name", "_name", "_db"}},
	{"host", []string{"_host", "_hostname", "_server"}},
	{"port", []string{"_port"}},
}

// classifyDBVar classifies a variable name as URL/part/unknown.
func classifyDBVar(name string) (kind, part string) {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" {
		return "", ""
	}
	if low == "pghost" {
		return "part", "host"
	}
	if low == "pgport" {
		return "part", "port"
	}
	if low == "pgdatabase" {
		return "part", "database"
	}
	if low == "pguser" {
		return "part", "username"
	}
	if low == "pgpassword" {
		return "part", "password"
	}
	for i := range partSuffixes {
		for _, suf := range partSuffixes[i].sufs {
			if strings.HasSuffix(low, suf) && len(low) > len(suf) {
				return "part", partSuffixes[i].part
			}
		}
	}
	if strings.HasSuffix(low, "_url") || strings.HasSuffix(low, "_url_ro") || strings.HasSuffix(low, "_uri") || strings.HasSuffix(low, "_dsn") || strings.HasSuffix(low, "_connection") || strings.HasSuffix(low, "_connection_string") || strings.Contains(low, "connectionstring") || low == "dsn" || low == "database_url" {
		return "url", ""
	}
	return "", ""
}

// recordName records a discovered variable name into the engine finding.
// value may be empty; it is only used to infer the engine, never stored.
func (d *dbDetector) recordName(engineHint, name, source, value string) {
	name = strings.TrimSpace(name)
	if name == "" || !reEnvKey.MatchString(name) || len(name) > 80 {
		return
	}
	low := strings.ToLower(name)
	if isOtherServiceKey(low) {
		return
	}
	kind, part := classifyDBVar(name)
	engURL := engineFromURLValue(value)
	// A value containing a SQL URL marks the variable as a URL variable even if
	// its name is unusual (e.g. CONNECTION_STRING, APP_DSN).
	if engURL != "" {
		kind = "url"
	}
	if kind == "" {
		return
	}
	if !isDBRelatedName(name) && engURL == "" {
		return
	}
	engine := engineHint
	if engine == "" {
		engine = engURL
	}
	if engine == "" {
		engine = engineFromVarName(name)
	}
	if engine == "" {
		engine = "postgres"
	}
	f := d.get(engine)
	if kind == "url" {
		f.addURL(name, source)
	} else {
		f.addPart(part, name, source)
	}
}

/* ---------------- 1) .env files ---------------- */

var envFileOrder = []string{".env.example", ".env", ".env.local", ".env.production", ".env.production.example", ".env.development", ".env.development.example"}

var rePlaceholderAny = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]{1,})\}|\$\(([A-Za-z_][A-Za-z0-9_]{1,})\)|%\(([A-Za-z_][A-Za-z0-9_]{1,})\)%`)

func (d *dbDetector) scanEnvFiles() {
	for _, name := range envFileOrder {
		raw, err := os.ReadFile(filepath.Join(d.dir, name))
		if err != nil {
			continue
		}
		for i, line := range strings.Split(string(raw), "\n") {
			src := fmt.Sprintf("%s:%d", name, i+1)
			trim := strings.TrimSpace(line)
			if trim == "" || strings.HasPrefix(trim, "#") || !strings.Contains(trim, "=") {
				continue
			}
			trim = strings.TrimPrefix(trim, "export ")
			eq := strings.Index(trim, "=")
			if eq <= 0 {
				continue
			}
			k := strings.TrimSpace(trim[:eq])
			v := strings.TrimSpace(trim[eq+1:])
			v = strings.Trim(v, `"'`)
			if k == "" || !reEnvKey.MatchString(k) {
				continue
			}
			// Allow .env files (compose, python) to use lowercase keys: only
			// record upper-case env names (contract environment variables).
			if k != strings.ToUpper(k) {
				continue
			}
			low := strings.ToLower(k)
			engURL := engineFromURLValue(v)
			kind, part := classifyDBVar(k)
			// URL template referencing other variables, e.g.
			// DATABASE_URL=postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:5432/app
			// The URL variable is recorded; referenced parts are recorded too.
			if engURL != "" || kind == "url" || strings.HasSuffix(low, "_url") || strings.Contains(low, "dsn") || strings.Contains(low, "connectionstring") {
				if len(v) > 0 && (engURL != "" || strings.Contains(v, "://") || strings.Contains(v, "${") || strings.Contains(v, "jdbc:") || kind == "url") {
					engine := engURL
					if engine == "" {
						engine = engineFromVarName(k)
					}
					if engine == "" {
						// DATABASE_URL with no explicit scheme (e.g. empty/placeholder)
						if strings.Contains(low, "mysql") || strings.Contains(low, "maria") {
							engine = "mysql"
						} else {
							engine = "postgres"
						}
					}
					f := d.get(engine)
					f.addURL(k, src)
					// Record referenced placeholders as parts (names only).
					for _, m := range rePlaceholderAny.FindAllStringSubmatch(v, -1) {
						ref := firstNonEmpty(m[1], m[2], m[3])
						if ref == "" {
							continue
						}
						rk, part := classifyDBVar(ref)
						if rk == "part" {
							f.addPart(part, ref, src)
						} else if rk == "url" {
							f.addURL(ref, src)
						}
					}
					continue
				}
			}
			// Plain variable values that are connection strings with another name.
			if engURL != "" {
				f := d.get(engURL)
				f.addURL(k, src)
				continue
			}
			if kind == "part" && isDBRelatedName(k) {
				engine := engineFromVarName(k)
				if engine == "" {
					engine = "postgres"
				}
				d.get(engine).addPart(part, k, src)
			}
		}
	}
}

/* ---------------- 2) docker-compose ---------------- */

type composeService struct {
	name   string
	image  string
	engine string
	line   int
}

func (d *dbDetector) scanCompose() {
	// Pre-scan for DB image engines so app-service env vars without an explicit
	// engine hint can be attributed to the declared database image.
	for _, name := range []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"} {
		raw, err := os.ReadFile(filepath.Join(d.dir, name))
		if err != nil {
			continue
		}
		found := []string{}
		for _, line := range strings.Split(string(raw), "\n") {
			low := strings.ToLower(strings.TrimSpace(line))
			if !strings.HasPrefix(low, "image:") {
				continue
			}
			if strings.Contains(low, "postgres") && !containsStr(found, "postgres") {
				found = append(found, "postgres")
			} else if (strings.Contains(low, "mysql") || strings.Contains(low, "mariadb")) && !containsStr(found, "mysql") {
				found = append(found, "mysql")
			}
		}
		if len(found) == 1 {
			d.composeHint = found[0]
			break
		}
	}
	for _, name := range []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"} {
		raw, err := os.ReadFile(filepath.Join(d.dir, name))
		if err != nil {
			continue
		}
		lines := strings.Split(string(raw), "\n")
		services := []composeService{}
		inServices := false
		var cur *composeService
		curIndent := -1
		section := "" // environment | env_file | other
		sectionIndent := -1
		for idx, line := range lines {
			lineNo := idx + 1
			trim := strings.TrimSpace(line)
			if trim == "" || strings.HasPrefix(trim, "#") {
				continue
			}
			indent := len(line) - len(strings.TrimLeft(line, " \t"))
			if strings.HasPrefix(trim, "services:") && indent == 0 {
				inServices = true
				continue
			}
			if indent == 0 && !strings.HasPrefix(trim, "services:") && strings.HasSuffix(trim, ":") {
				inServices = false
				cur = nil
			}
			if !inServices {
				continue
			}
			// New service at indent >= 2 when parent is services:
			if indent == 2 && strings.HasSuffix(trim, ":") && !strings.HasPrefix(trim, "-") {
				services = append(services, composeService{name: strings.TrimSuffix(trim, ":"), line: lineNo})
				cur = &services[len(services)-1]
				curIndent = indent
				section = ""
				continue
			}
			if cur == nil {
				continue
			}
			if indent <= curIndent {
				cur = nil
				continue
			}
			key := ""
			val := ""
			if k, v, ok := splitYAMLKV(trim); ok {
				key, val = k, v
			}
			switch {
			case key == "image":
				cur.image = unquoteYAML(val)
				low := strings.ToLower(cur.image)
				if strings.Contains(low, "postgres") {
					cur.engine = "postgres"
				} else if strings.Contains(low, "mysql") || strings.Contains(low, "mariadb") {
					cur.engine = "mysql"
				}
				if cur.engine != "" {
					f := d.get(cur.engine)
					f.addSource(fmt.Sprintf("%s:%d", name, lineNo))
				}
				section = ""
				sectionIndent = indent
				continue
			case key == "environment" || key == "env_file":
				section = key
				sectionIndent = indent
				// inline map form: environment: { KEY: value }
				if strings.HasPrefix(strings.TrimSpace(val), "{") {
					inner := strings.TrimSpace(val)
					inner = strings.TrimSuffix(strings.TrimPrefix(inner, "{"), "}")
					for _, pair := range strings.Split(inner, ",") {
						if k, v, ok := splitYAMLKV(strings.TrimSpace(pair)); ok {
							d.recordComposeEnv(cur, k, v, fmt.Sprintf("%s:%d", name, lineNo))
						}
					}
					section = ""
				}
				continue
			}
			if section == "environment" && indent > sectionIndent {
				if strings.HasPrefix(trim, "-") {
					item := strings.TrimSpace(strings.TrimPrefix(trim, "-"))
					if strings.Contains(item, "=") {
						eq := strings.Index(item, "=")
						d.recordComposeEnv(cur, strings.TrimSpace(item[:eq]), strings.TrimSpace(item[eq+1:]), fmt.Sprintf("%s:%d", name, lineNo))
					} else {
						// list form "- KEY" references host env var
						d.recordComposeEnv(cur, strings.TrimSpace(item), "", fmt.Sprintf("%s:%d", name, lineNo))
					}
				} else if k, v, ok := splitYAMLKV(trim); ok {
					d.recordComposeEnv(cur, k, v, fmt.Sprintf("%s:%d", name, lineNo))
				}
				continue
			}
			if section == "env_file" && indent > sectionIndent {
				// env_file file names are not variable names; ignore values.
				continue
			}
			if strings.HasPrefix(trim, "depends_on") || strings.HasPrefix(trim, "links") {
				// services referenced; engine comes from image scan above.
				continue
			}
		}
		// Ensure engine-only services (postgres/mysql image) yield a default spec.
		for _, svc := range services {
			if svc.engine != "" {
				d.get(svc.engine).addSource(fmt.Sprintf("%s:%d", name, svc.line))
			}
		}
	}
}

func (d *dbDetector) recordComposeEnv(svc *composeService, key, val, src string) {
	key = unquoteYAML(strings.TrimSpace(key))
	val = unquoteYAML(strings.TrimSpace(val))
	if key == "" {
		return
	}
	_ = val
	low := strings.ToLower(key)
	if isOtherServiceKey(low) {
		return
	}
	// Compose DB container infra variables (POSTGRES_USER/PASSWORD/DB) are not
	// application variables unless the app service uses them. Still, names are
	// useful hints for parts form when prefixed with DB_/DATABASE_.
	if strings.HasPrefix(low, "postgres_") || strings.HasPrefix(low, "mysql_") || strings.HasPrefix(low, "mariadb_") {
		// Map as parts only when the key is a host-style app variable; image
		// credentials are internal to the db container. Skip to avoid injecting
		// container-only credentials into the app.
		if svc != nil && svc.engine == "" {
			// app service referencing POSTGRES_HOST etc.
			d.recordName(d.composeHint, key, src, val)
		}
		return
	}
	if svc != nil && svc.engine != "" {
		// Inside a db service block: only record URL variables for other services? skip.
		return
	}
	hint := ""
	if svc == nil || svc.engine == "" {
		hint = d.composeHint
	}
	d.recordName(hint, key, src, val)
}

func splitYAMLKV(s string) (string, string, bool) {
	idx := strings.Index(s, ":")
	if idx <= 0 {
		return "", "", false
	}
	k := strings.TrimSpace(s[:idx])
	v := strings.TrimSpace(s[idx+1:])
	if k == "" {
		return "", "", false
	}
	return k, v, true
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func unquoteYAML(s string) string {
	s = strings.TrimSpace(s)
	s = strings.Trim(s, `"'`)
	return s
}

/* ---------------- 3) framework config files ---------------- */

func lineNoAt(text string, offset int) int {
	return strings.Count(text[:offset], "\n") + 1
}

func (d *dbDetector) scanFrameworkConfigs() {
	d.scanPrisma()
	d.scanDrizzleKnexTypeORM()
	d.scanSpring()
	d.scanDotnet()
}

func (d *dbDetector) scanPrisma() {
	for _, rel := range []string{"prisma/schema.prisma", "schema.prisma", "db/schema.prisma"} {
		raw, err := os.ReadFile(filepath.Join(d.dir, rel))
		if err != nil {
			continue
		}
		text := string(raw)
		// limit to datasource blocks so model fields are not misread
		lines := strings.Split(text, "\n")
		inDS := false
		engine := ""
		providerLine := 0
		for i, line := range lines {
			trim := strings.TrimSpace(line)
			if regexp.MustCompile(`^datasource\s+\w+\s*\{`).MatchString(trim) {
				inDS = true
				continue
			}
			if inDS && trim == "}" {
				inDS = false
				continue
			}
			if !inDS {
				continue
			}
			if m := regexp.MustCompile(`provider\s*=\s*"(postgresql|postgres|mysql|mariadb|sqlite|sqlserver|cockroachdb)"`).FindStringSubmatch(trim); m != nil {
				eng := normalizeEngine(m[1])
				if eng != "" {
					engine = eng
					providerLine = i + 1
				}
			}
			if m := regexp.MustCompile(`\burl\s*=\s*env\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)`).FindStringSubmatch(trim); m != nil {
				if engine == "" {
					engine = "postgres"
				}
				f := d.get(engine)
				f.addURL(m[1], fmt.Sprintf("%s:%d", rel, i+1))
			}
		}
		if engine != "" && providerLine > 0 {
			d.get(engine).addSource(fmt.Sprintf("%s:%d", rel, providerLine))
		}
	}
}

// collectProcessEnvRefs finds process.env.X / import.meta.env.X / env["X"] refs.
var reProcessEnv = regexp.MustCompile(`(?:process\.env|import\.meta\.env|Bun\.env)\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\])`)

func (d *dbDetector) scanDrizzleKnexTypeORM() {
	cands := []string{"drizzle.config.ts", "drizzle.config.js", "drizzle.config.mjs", "drizzle.config.cjs", "knexfile.js", "knexfile.ts", "knexfile.mjs", "knexfile.cjs", "ormconfig.js", "ormconfig.ts", "ormconfig.json", "data-source.ts", "dataSource.ts", "src/data-source.ts", "src/datasource.ts", "src/db/data-source.ts", "src/database/data-source.ts"}
	for _, rel := range cands {
		raw, err := os.ReadFile(filepath.Join(d.dir, rel))
		if err != nil {
			continue
		}
		text := string(raw)
		low := strings.ToLower(text)
		engine := ""
		switch {
		case strings.Contains(low, "mysql2") || strings.Contains(low, "'mysql'") || strings.Contains(low, `"mysql"`) || strings.Contains(low, "mariadb"):
			engine = "mysql"
		case strings.Contains(low, "postgres") || strings.Contains(low, "pg'") || strings.Contains(low, `type: "postgres"`) || strings.Contains(low, "type: 'postgres'") || strings.Contains(low, "dialect: 'postgresql'") || strings.Contains(low, `dialect: "postgresql"`):
			engine = "postgres"
		}
		// For knex/typeorm/drizzle files only record DB-looking env names.
		for _, m := range reProcessEnv.FindAllStringSubmatchIndex(text, -1) {
			name := ""
			if m[2] >= 0 {
				name = text[m[2]:m[3]]
			} else if m[4] >= 0 {
				name = text[m[4]:m[5]]
			}
			src := fmt.Sprintf("%s:%d", rel, lineNoAt(text, m[0]))
			d.recordName(engine, name, src, "")
		}
		// JSON env keys like "url": "${DATABASE_URL}"
		for _, m := range rePlaceholderAny.FindAllStringSubmatchIndex(text, -1) {
			name := ""
			for g := 2; g <= 6; g += 2 {
				if g < len(m) && m[g] >= 0 {
					name = text[m[g]:m[g+1]]
					break
				}
			}
			src := fmt.Sprintf("%s:%d", rel, lineNoAt(text, m[0]))
			d.recordName(engine, name, src, "")
		}
		if engine != "" {
			d.get(engine).addSource(rel + ":1")
		}
	}
}

func (d *dbDetector) scanSpring() {
	files := []string{"src/main/resources/application.properties", "src/main/resources/application.yml", "src/main/resources/application.yaml", "application.properties", "application.yml", "application.yaml"}
	for _, rel := range files {
		raw, err := os.ReadFile(filepath.Join(d.dir, rel))
		if err != nil {
			continue
		}
		text := string(raw)
		lowText := strings.ToLower(text)
		if !strings.Contains(lowText, "spring.datasource") && !strings.Contains(lowText, "jdbc:") && !strings.Contains(lowText, "datasource") {
			continue
		}
		engine := ""
		if strings.Contains(lowText, "jdbc:mysql") || strings.Contains(lowText, "jdbc:mariadb") || strings.Contains(lowText, "mysql") || strings.Contains(lowText, "com.mysql") {
			engine = "mysql"
		} else if strings.Contains(lowText, "jdbc:postgresql") || strings.Contains(lowText, "postgresql") || strings.Contains(lowText, "org.postgresql") {
			engine = "postgres"
		}
		if engine == "" {
			engine = "postgres"
		}
		f := d.get(engine)
		f.addSource(rel + ":1")
		// Placeholders ${DB_HOST} etc.
		for _, m := range rePlaceholderAny.FindAllStringSubmatchIndex(text, -1) {
			name := ""
			for g := 2; g <= 6; g += 2 {
				if g < len(m) && m[g] >= 0 {
					name = text[m[g]:m[g+1]]
					break
				}
			}
			if name == "" {
				continue
			}
			src := fmt.Sprintf("%s:%d", rel, lineNoAt(text, m[0]))
			// Only record names that look DB-related or sit on datasource lines.
			lineStart := strings.LastIndex(text[:m[0]], "\n") + 1
			line := strings.ToLower(text[lineStart:m[0]])
			if isDBRelatedName(name) || strings.Contains(line, "datasource") || strings.Contains(line, "datasource.") {
				d.recordSpringName(f, name, src, line)
			}
		}
		// Direct spring.datasource.* keys with literal jdbc URLs (no env placeholder):
		// record standard names? Values are literals -> no variable to inject, still
		// record the engine finding (default DATABASE_URL fallback).
	}
}

func (d *dbDetector) recordSpringName(f *dbFinding, name, src, line string) {
	kind, part := classifyDBVar(name)
	if kind == "part" {
		f.addPart(part, name, src)
		return
	}
	if kind == "url" || strings.Contains(line, "datasource.url") || strings.Contains(line, "datasource.jdbc-url") || strings.Contains(line, "datasource.uri") {
		f.addURL(name, src)
		return
	}
	// e.g. spring.datasource.username=${DB_USER}
	if strings.Contains(line, "username") {
		f.addPart("username", name, src)
		return
	}
	if strings.Contains(line, "password") {
		f.addPart("password", name, src)
		return
	}
	if strings.Contains(line, "url") {
		f.addURL(name, src)
	}
}

func (d *dbDetector) scanDotnet() {
	entries, err := os.ReadDir(d.dir)
	if err != nil {
		return
	}
	names := []string{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		low := strings.ToLower(e.Name())
		if low == "appsettings.json" || (strings.HasPrefix(low, "appsettings.") && strings.HasSuffix(low, ".json")) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		raw, err := os.ReadFile(filepath.Join(d.dir, name))
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		cs, ok := doc["ConnectionStrings"].(map[string]any)
		if !ok || len(cs) == 0 {
			continue
		}
		keys := make([]string, 0, len(cs))
		for k := range cs {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, cname := range keys {
			sval, _ := cs[cname].(string)
			low := strings.ToLower(sval)
			engine := "postgres"
			if strings.Contains(low, "mysql") || strings.Contains(low, "mariadb") || strings.Contains(low, "server=") && strings.Contains(low, "uid=") {
				engine = "mysql"
			}
			// Find line number of the connection string value.
			line := 1
			if idx := strings.Index(string(raw), cname); idx >= 0 {
				line = lineNoAt(string(raw), idx)
			}
			f := d.get(engine)
			found := false
			for _, m := range rePlaceholderAny.FindAllStringSubmatch(sval, -1) {
				vname := firstNonEmpty(m[1], m[2], m[3])
				if vname != "" {
					src := fmt.Sprintf("%s:%d", name, line)
					if kind, part := classifyDBVar(vname); kind == "part" && part != "" {
						f.addPart(part, vname, src)
					} else {
						d.recordName(engine, vname, src, "")
					}
					found = true
				}
			}
			// .NET env var naming convention ConnectionStrings__<Name>
			if !found && strings.Contains(sval, "://") {
				d.recordName(engine, "ConnectionStrings__"+cname, fmt.Sprintf("%s:%d", name, line), sval)
				found = true
			}
			if found {
				f.addSource(fmt.Sprintf("%s:%d", name, line))
			}
		}
	}
}

/* ---------------- 4) source code ---------------- */

var (
	reGoGetenv     = regexp.MustCompile(`(?:os\.Getenv|os\.LookupEnv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)`)
	reViperGet     = regexp.MustCompile(`viper\.(?:GetString|Get|BindEnv|AutomaticEnv|SetDefault)?\(?\s*"([a-z0-9_.]+)"`)
	reEnvconfigTag = regexp.MustCompile(`(?:envconfig|env|mapstructure):"([A-Za-z_][A-Za-z0-9_]*)"`)
	rePyEnv        = regexp.MustCompile(`(?:os\.environ\.get|os\.getenv|os\.environ\.setdefault)\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|os\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|env\.(?:str|int|bool|float|list|dict)\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']`)
	reDotnetEnv    = regexp.MustCompile(`Environment\.GetEnvironmentVariable\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)`)
	reJavaEnv      = regexp.MustCompile(`System\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)`)
)

var sourceExtSet = map[string]bool{".js": true, ".mjs": true, ".cjs": true, ".ts": true, ".tsx": true, ".jsx": true, ".go": true, ".py": true, ".cs": true, ".java": true, ".kt": true, ".rb": true, ".php": true}

// isConfigSourceFile reports whether rel is a framework config or source file
// (already scanned by framework pass; source pass still scans for env names in
// source-like extensions).
func (d *dbDetector) scanSources() {
	_ = filepath.Walk(d.dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			base := info.Name()
			if base == "node_modules" || base == ".git" || base == ".nebula" || base == "vendor" || base == "dist" || base == "bin" || base == "obj" || base == "target" || base == ".next" || base == "coverage" || base == "build" || base == ".venv" || base == "venv" || base == "__pycache__" {
				return filepath.SkipDir
			}
			return nil
		}
		if info.Size() > 2<<20 {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(p))
		if !sourceExtSet[ext] {
			return nil
		}
		raw, rerr := os.ReadFile(p)
		if rerr != nil {
			return nil
		}
		text := string(raw)
		low := strings.ToLower(text)
		// Quick prefilter: must mention a DB-ish word or env getter with DB var.
		if !strings.Contains(low, "database") && !strings.Contains(low, "postgres") && !strings.Contains(low, "mysql") && !strings.Contains(low, "mariadb") && !strings.Contains(low, "db_host") && !strings.Contains(low, "db_url") && !strings.Contains(low, "dsn") && !strings.Contains(low, "connectionstring") && !strings.Contains(low, "connection_string") && !strings.Contains(low, "envconfig") && !strings.Contains(low, "viper") {
			return nil
		}
		rel, _ := filepath.Rel(d.dir, p)
		rel = filepath.ToSlash(rel)
		engine := ""
		switch {
		case strings.Contains(low, "mysql") || strings.Contains(low, "mariadb") || strings.Contains(low, "go-sql-driver/mysql"):
			engine = "mysql"
		case strings.Contains(low, "postgres") || strings.Contains(low, "lib/pq") || strings.Contains(low, "jackc/pgx") || strings.Contains(low, "psycopg") || strings.Contains(low, "django.db.backends.postgresql"):
			engine = "postgres"
		}
		recordMatch := func(name string, pos int, value string) {
			src := fmt.Sprintf("%s:%d", rel, lineNoAt(text, pos))
			d.recordName(engine, name, src, value)
		}
		switch ext {
		case ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx":
			for _, m := range reProcessEnv.FindAllStringSubmatchIndex(text, -1) {
				name := ""
				if m[2] >= 0 {
					name = text[m[2]:m[3]]
				} else if m[4] >= 0 {
					name = text[m[4]:m[5]]
				}
				recordMatch(name, m[0], "")
			}
			// Template URLs: postgres://...${VAR}... — record placeholders as parts
			// on DB-related lines.
			d.scanTemplateURLs(text, low, engine, rel)
		case ".go":
			for _, m := range reGoGetenv.FindAllStringSubmatchIndex(text, -1) {
				recordMatch(text[m[2]:m[3]], m[0], "")
			}
			for _, m := range reEnvconfigTag.FindAllStringSubmatchIndex(text, -1) {
				name := text[m[2]:m[3]]
				if isDBRelatedName(name) {
					recordMatch(name, m[0], "")
				}
			}
			// viper.GetString("database.dsn") -> env DATABASE_DSN
			for _, m := range reViperGet.FindAllStringSubmatchIndex(text, -1) {
				key := text[m[2]:m[3]]
				lowKey := strings.ToLower(key)
				if strings.Contains(lowKey, "database") || strings.Contains(lowKey, "postgres") || strings.Contains(lowKey, "mysql") || strings.Contains(lowKey, "db.") || strings.HasPrefix(lowKey, "db") || strings.Contains(lowKey, "dsn") {
					envName := strings.ToUpper(strings.NewReplacer(".", "_", "-", "_").Replace(key))
					recordMatch(envName, m[0], "")
				}
			}
			d.scanTemplateURLs(text, low, engine, rel)
		case ".py":
			for _, m := range rePyEnv.FindAllStringSubmatchIndex(text, -1) {
				name := ""
				for g := 2; g <= 8; g += 2 {
					if g < len(m) && m[g] >= 0 {
						name = text[m[g]:m[g+1]]
						break
					}
				}
				if name != "" {
					recordMatch(name, m[0], "")
				}
			}
		case ".cs":
			for _, m := range reDotnetEnv.FindAllStringSubmatchIndex(text, -1) {
				recordMatch(text[m[2]:m[3]], m[0], "")
			}
			d.scanTemplateURLs(text, low, engine, rel)
		case ".java", ".kt":
			for _, m := range reJavaEnv.FindAllStringSubmatchIndex(text, -1) {
				recordMatch(text[m[2]:m[3]], m[0], "")
			}
			if strings.Contains(low, "postgresql") || strings.Contains(low, "jdbc:") {
				d.scanTemplateURLs(text, low, engine, rel)
			}
		}
		return nil
	})
}

// scanTemplateURLs finds postgres://...${VAR}... / process.env templates in source.
func (d *dbDetector) scanTemplateURLs(text, low, engine, rel string) {
	for _, line := range strings.Split(text, "\n") {
		ll := strings.ToLower(line)
		if !strings.Contains(ll, "postgres://") && !strings.Contains(ll, "postgresql://") && !strings.Contains(ll, "mysql://") && !strings.Contains(ll, "jdbc:") {
			continue
		}
		eng := engine
		if strings.Contains(ll, "mysql://") || strings.Contains(ll, "jdbc:mysql") {
			eng = "mysql"
		}
		for _, m := range rePlaceholderAny.FindAllStringSubmatch(line, -1) {
			name := firstNonEmpty(m[1], m[2], m[3])
			if name == "" || !isDBRelatedName(name) {
				continue
			}
			d.recordName(eng, name, rel, "")
		}
		// JS template literal ${process.env.DB_HOST} covered by process.env scan.
	}
}

/* ---------------- render ---------------- */

func uniqueStrings(in []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// splitDBVarName strips trailing common suffixes for pairing? Names are kept
// verbatim in env (the server injects exactly declared names).
func renderDBSpecs(found map[string]*dbFinding) []bundlefmt.DatabaseSpec {
	if len(found) == 0 {
		return []bundlefmt.DatabaseSpec{}
	}
	engines := make([]string, 0, len(found))
	for e := range found {
		engines = append(engines, e)
	}
	sort.Slice(engines, func(i, j int) bool {
		if engines[i] == "postgres" {
			return true
		}
		if engines[j] == "postgres" {
			return false
		}
		return engines[i] < engines[j]
	})
	specs := []bundlefmt.DatabaseSpec{}
	for idx, eng := range engines {
		f := found[eng]
		key := "main"
		if idx > 0 {
			key = eng
			if idx > 1 || strings.EqualFold(key, "main") {
				key = fmt.Sprintf("db%d", idx+1)
			}
		}
		env := map[string]string{}
		confidence := "high"
		detectedFrom := uniqueStrings(f.all)
		switch {
		case len(f.urls) > 0:
			env["url"] = f.urls[0].name
			confidence = "high"
		case len(f.parts) > 0:
			std := map[string]string{"host": "DB_HOST", "port": "DB_PORT", "database": "DB_NAME", "username": "DB_USER", "password": "DB_PASSWORD"}
			for part, dv := range f.parts {
				env[part] = dv.name
			}
			for part, def := range std {
				if _, ok := env[part]; !ok {
					env[part] = def
				}
			}
			if len(f.parts) >= 3 {
				confidence = "high"
			} else {
				confidence = "medium"
			}
		default:
			env["url"] = "DATABASE_URL"
			confidence = "default"
			detectedFrom = []string{}
		}
		specs = append(specs, bundlefmt.DatabaseSpec{
			Key: key, Engine: eng, Mode: "managed", Env: env, DetectedFrom: detectedFrom, Confidence: confidence,
		})
	}
	return specs
}

// detectDatabases scans the project (read-only) and returns database specs with
// only environment variable names (never values).
func detectDatabases(dir string) []bundlefmt.DatabaseSpec {
	d := newDBDetector(dir)
	d.scanEnvFiles()
	d.scanCompose()
	d.scanFrameworkConfigs()
	d.scanSources()
	return renderDBSpecs(d.found)
}

// mergeConfiguredDatabases applies explicit nebula.config.json databases over detected ones.
func mergeConfiguredDatabases(configured, detected []bundlefmt.DatabaseSpec) []bundlefmt.DatabaseSpec {
	if len(configured) > 0 {
		out := make([]bundlefmt.DatabaseSpec, 0, len(configured))
		for _, c := range configured {
			if c.Key == "" {
				c.Key = "main"
			}
			if c.Mode == "" {
				c.Mode = "managed"
			}
			if c.Engine == "" {
				c.Engine = "postgres"
			}
			// Normalize connectionString alias to url.
			if c.Env != nil {
				if v, ok := c.Env["connectionString"]; ok && c.Env["url"] == "" {
					c.Env["url"] = v
					delete(c.Env, "connectionString")
				}
			}
			if len(c.Env) == 0 {
				for _, d := range detected {
					if d.Engine == c.Engine && len(d.Env) > 0 {
						c.Env = d.Env
						c.DetectedFrom = d.DetectedFrom
						c.Confidence = d.Confidence
						break
					}
				}
			}
			if len(c.Env) == 0 {
				c.Env = map[string]string{"url": "DATABASE_URL"}
				c.Confidence = "default"
			}
			out = append(out, c)
		}
		return out
	}
	return detected
}
