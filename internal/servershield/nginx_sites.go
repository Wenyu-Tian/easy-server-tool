package servershield

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

/* ------------------------------ nginx tokenizer ------------------------------ */

// ngTok is one nginx configuration token. Quoted strings keep quoted=true and
// have their quotes stripped; punctuation tokens use kind '{', '}' or ';'.
type ngTok struct {
	val    string
	quoted bool
	kind   byte // 'w' word, '{', '}', ';'
	start  int  // byte offset of the token start in the source
	end    int  // byte offset one past the token end
}

// tokenizeNginx splits src into words and punctuation tokens. Comments
// (# to end of line) are skipped; single/double quoted strings may contain
// braces, semicolons and escaped characters.
func tokenizeNginx(src string) []ngTok {
	var out []ngTok
	i, n := 0, len(src)
	for i < n {
		c := src[i]
		switch {
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
			i++
		case c == '#':
			for i < n && src[i] != '\n' {
				i++
			}
		case c == '{' || c == '}' || c == ';':
			out = append(out, ngTok{val: string(c), kind: c, start: i, end: i + 1})
			i++
		case c == '"' || c == '\'':
			quote := c
			start := i
			i++
			var b strings.Builder
			for i < n && src[i] != quote {
				if src[i] == '\\' && i+1 < n {
					b.WriteByte(src[i+1])
					i += 2
					continue
				}
				b.WriteByte(src[i])
				i++
			}
			if i < n {
				i++ // closing quote
			}
			out = append(out, ngTok{val: b.String(), quoted: true, kind: 'w', start: start, end: i})
		default:
			start := i
			for i < n {
				ch := src[i]
				if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '{' || ch == '}' || ch == ';' || ch == '#' || ch == '"' || ch == '\'' {
					break
				}
				i++
			}
			if i == start {
				i++
				continue
			}
			out = append(out, ngTok{val: src[start:i], kind: 'w', start: start, end: i})
		}
	}
	return out
}

/* ------------------------------ nginx AST (with offsets) ------------------------------ */

// ngDir is a parsed nginx directive or block. Start/LBrace/RBrace are byte
// offsets in the source text (used for include insertion).
type ngDir struct {
	Name     string
	Args     []string
	HasBlock bool
	Block    []*ngDir
	Start    int
	LBrace   int
	RBrace   int
}

func parseNginxTree(src string) []*ngDir {
	toks := tokenizeNginx(src)
	pos := 0
	list, _ := ngParseList(toks, &pos, 0, len(src))
	return list
}

func ngParseList(toks []ngTok, pos *int, depth int, srcLen int) ([]*ngDir, int) {
	var list []*ngDir
	var words []string
	wordStart := -1
	flush := func(end int) {
		if len(words) > 0 {
			d := &ngDir{Name: words[0], Args: words[1:], Start: wordStart, LBrace: end, RBrace: end}
			list = append(list, d)
			words = nil
			wordStart = -1
		}
	}
	for *pos < len(toks) {
		t := toks[*pos]
		if t.kind == ';' {
			*pos++
			flush(t.start)
			continue
		}
		if t.kind == '{' {
			*pos++
			d := &ngDir{HasBlock: true, LBrace: t.start}
			if len(words) > 0 {
				d.Name = words[0]
				d.Args = words[1:]
				d.Start = wordStart
			} else {
				d.Start = t.start
			}
			words = nil
			wordStart = -1
			if depth < 64 {
				d.Block, d.RBrace = ngParseList(toks, pos, depth+1, srcLen)
			} else {
				d.RBrace = t.start
			}
			list = append(list, d)
			continue
		}
		if t.kind == '}' {
			*pos++
			flush(t.start)
			return list, t.start
		}
		if len(words) == 0 {
			wordStart = t.start
		}
		words = append(words, t.val)
		*pos++
	}
	flush(srcLen)
	return list, srcLen
}

/* ------------------------------ server blocks ------------------------------ */

// SiteServerBlock is one "server { ... }" block discovered in an nginx config.
type SiteServerBlock struct {
	File             string   `json:"file"`
	ServerNames      []string `json:"serverNames"`
	Root             string   `json:"root"`
	Aliases          []string `json:"aliases,omitempty"`
	ListenPorts      []int    `json:"listenPorts"`
	SSL              bool     `json:"ssl"`
	SSLCert          string   `json:"sslCert,omitempty"`
	HasPhp           bool     `json:"hasPhp"`
	HasShieldInclude bool     `json:"hasShieldInclude"`
	Allow            []string `json:"allow,omitempty"`
	Deny             []string `json:"deny,omitempty"`
}

// ParseNginxServerBlocks extracts every server{} block from an nginx config
// text. Nested braces, comments, quoted strings and one-line blocks are
// handled; malformed fragments are ignored.
func ParseNginxServerBlocks(text string, file string) []SiteServerBlock {
	tree := parseNginxTree(text)
	var out []SiteServerBlock
	var walk func(dirs []*ngDir)
	walk = func(dirs []*ngDir) {
		for _, d := range dirs {
			if !d.HasBlock {
				continue
			}
			if d.Name == "server" {
				out = append(out, parseSiteServerBlock(d, file))
				continue
			}
			if d.Name == "upstream" {
				continue
			}
			walk(d.Block)
		}
	}
	walk(tree)
	if out == nil {
		out = []SiteServerBlock{}
	}
	return out
}

func parseSiteServerBlock(d *ngDir, file string) SiteServerBlock {
	sb := SiteServerBlock{
		File:        file,
		ServerNames: []string{},
		ListenPorts: []int{},
	}
	serverLevelRoot := ""
	seenListen := map[string]bool{}
	var collect func(dirs []*ngDir, nested bool, depth int)
	collect = func(dirs []*ngDir, nested bool, depth int) {
		if depth > 24 {
			return
		}
		for _, c := range dirs {
			switch c.Name {
			case "server_name":
				for _, a := range c.Args {
					a = strings.TrimSpace(a)
					if a == "" || a == "_" {
						continue
					}
					sb.ServerNames = appendUniqueString(sb.ServerNames, a)
				}
			case "listen":
				if len(c.Args) > 0 {
					raw := strings.Join(c.Args, " ")
					if !seenListen[raw] {
						seenListen[raw] = true
						if port, ssl := parseListenDirective(c.Args); port > 0 {
							sb.ListenPorts = appendUniquePort(sb.ListenPorts, port)
							if ssl {
								sb.SSL = true
							}
						} else if hasArgToken(c.Args, "ssl") {
							sb.SSL = true
						}
					}
				}
			case "ssl_certificate":
				sb.SSL = true
				if len(c.Args) > 0 && sb.SSLCert == "" {
					sb.SSLCert = c.Args[0]
				}
			case "root":
				if len(c.Args) > 0 {
					r := strings.TrimSpace(c.Args[0])
					if !nested {
						if serverLevelRoot == "" {
							serverLevelRoot = r
						}
					} else if sb.Root == "" && serverLevelRoot == "" {
						sb.Root = r
					}
				}
			case "alias":
				if len(c.Args) > 0 {
					a := strings.TrimSpace(c.Args[0])
					if a != "" {
						sb.Aliases = appendUniqueString(sb.Aliases, a)
					}
				}
			case "fastcgi_pass":
				sb.HasPhp = true
			case "location":
				joined := strings.ToLower(strings.Join(c.Args, " "))
				if strings.Contains(joined, ".php") || strings.Contains(joined, "php-fpm") || strings.Contains(joined, "fastcgi") {
					sb.HasPhp = true
				}
			case "include":
				joined := strings.Join(c.Args, " ")
				if strings.Contains(joined, "nebula-shield") {
					sb.HasShieldInclude = true
				}
			case "allow":
				if len(c.Args) > 0 {
					sb.Allow = appendUniqueString(sb.Allow, strings.Join(c.Args, " "))
				}
			case "deny":
				if len(c.Args) > 0 {
					sb.Deny = appendUniqueString(sb.Deny, strings.Join(c.Args, " "))
				}
			}
			if c.HasBlock && c.Name != "server" && c.Name != "upstream" {
				collect(c.Block, true, depth+1)
			}
		}
	}
	collect(d.Block, false, 0)
	switch {
	case serverLevelRoot != "":
		sb.Root = serverLevelRoot
	case sb.Root != "":
		// kept from nested root fallback
	default:
		sb.Root = ""
	}
	if sb.Root != "" {
		sb.Root = normalizeNginxPath(sb.Root)
	}
	for i, a := range sb.Aliases {
		sb.Aliases[i] = normalizeNginxPath(a)
	}
	if sb.SSLCert != "" {
		sb.SSLCert = normalizeNginxPath(sb.SSLCert)
	}
	if hasPort(sb.ListenPorts, 443) && sb.SSLCert != "" {
		sb.SSL = true
	}
	return sb
}

func normalizeNginxPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if p != "/" {
		p = strings.TrimRight(p, "/")
	}
	return p
}

func hasArgToken(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

func hasPort(ports []int, want int) bool {
	for _, p := range ports {
		if p == want {
			return true
		}
	}
	return false
}

func appendUniqueString(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

func appendUniquePort(list []int, v int) []int {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

// parseListenDirective extracts the port and ssl flag from a listen directive.
func parseListenDirective(args []string) (port int, ssl bool) {
	if len(args) == 0 {
		return 0, false
	}
	for _, a := range args {
		if a == "ssl" {
			ssl = true
		}
	}
	addr := args[0]
	if strings.HasPrefix(addr, "unix:") || addr == "ssl" {
		return 0, ssl
	}
	portStr := ""
	switch {
	case strings.HasPrefix(addr, "["):
		if idx := strings.LastIndex(addr, "]:"); idx >= 0 {
			portStr = addr[idx+2:]
		} else if strings.HasSuffix(addr, "]") {
			portStr = "80"
		}
	case strings.Contains(addr, ":"):
		portStr = addr[strings.LastIndex(addr, ":")+1:]
	case isAllDigitsStr(addr):
		portStr = addr
	case addr == "*" || strings.Contains(addr, "."):
		portStr = "80"
	}
	if isAllDigitsStr(portStr) {
		if v, err := strconv.Atoi(portStr); err == nil && v >= 1 && v <= 65535 {
			return v, ssl
		}
	}
	return 0, ssl
}

func isAllDigitsStr(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

/* ------------------------------ include insertion ------------------------------ */

const (
	shieldIncludeMarkerBegin = "# BEGIN nebula-shield"
	shieldIncludeMarkerEnd   = "# END nebula-shield"
)

// InsertShieldInclude inserts or updates the managed
// "# BEGIN nebula-shield ... # END nebula-shield" block that includes
// snippetPath inside the server{} block matching serverNames. When
// snippetPath is empty an existing managed block is removed. It returns the
// updated text and whether a change was applied. The function is idempotent.
func InsertShieldInclude(text string, serverNames []string, snippetPath string) (string, bool) {
	block := ""
	if snippetPath != "" {
		block = "    " + shieldIncludeMarkerBegin + "\n    include " + snippetPath + ";\n    " + shieldIncludeMarkerEnd + "\n"
	}
	if loc := findShieldIncludeRange(text); loc != nil {
		out := text[:loc[0]] + block + text[loc[1]:]
		return out, out != text
	}
	if snippetPath == "" {
		return text, false
	}
	// Locate the matching server block in the current text.
	tree := parseNginxTree(text)
	var target *ngDir
	var servers []*ngDir
	var walk func(dirs []*ngDir)
	walk = func(dirs []*ngDir) {
		for _, d := range dirs {
			if !d.HasBlock {
				continue
			}
			if d.Name == "server" {
				servers = append(servers, d)
				continue
			}
			if d.Name == "upstream" {
				continue
			}
			walk(d.Block)
		}
	}
	walk(tree)
	for _, s := range servers {
		for _, c := range s.Block {
			if c.Name != "server_name" {
				continue
			}
			for _, a := range c.Args {
				if containsString(serverNames, a) {
					target = s
					break
				}
			}
			if target != nil {
				break
			}
		}
		if target != nil {
			break
		}
	}
	if target == nil && len(servers) == 1 {
		target = servers[0]
	}
	if target == nil {
		return text, false
	}
	brace := target.RBrace
	if brace <= 0 || brace > len(text) {
		return text, false
	}
	// Insert before the line containing the closing brace.
	lineStart := strings.LastIndex(text[:brace], "\n") + 1
	if lineStart < 0 || lineStart > brace {
		lineStart = brace
	}
	// If the closing brace shares a line with directives (one-line block),
	// fall back to inserting right before the brace with a newline first.
	if strings.TrimSpace(text[lineStart:brace]) != "" {
		out := text[:brace] + "\n" + block + text[brace:]
		return out, true
	}
	out := text[:lineStart] + block + text[lineStart:]
	return out, true
}

// findShieldIncludeRange returns [start,end) byte offsets of an existing
// managed include block, or nil.
func findShieldIncludeRange(text string) []int {
	begin := strings.Index(text, shieldIncludeMarkerBegin)
	if begin < 0 {
		return nil
	}
	lineStart := strings.LastIndex(text[:begin], "\n") + 1
	endIdx := strings.Index(text[begin:], shieldIncludeMarkerEnd)
	if endIdx < 0 {
		return nil
	}
	endPos := begin + endIdx
	lineEnd := strings.IndexByte(text[endPos:], '\n')
	if lineEnd < 0 {
		return []int{lineStart, len(text)}
	}
	return []int{lineStart, endPos + lineEnd + 1}
}

func containsString(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

/* ------------------------------ site model & discovery ------------------------------ */

// WAFRules toggles individual WAF rule groups.
type WAFRules struct {
	SQLi          bool `json:"sqli"`
	XSS           bool `json:"xss"`
	Traversal     bool `json:"traversal"`
	RCE           bool `json:"rce"`
	Scanner       bool `json:"scanner"`
	SensitivePath bool `json:"sensitivePath"`
	BadMethod     bool `json:"badMethod"`
	UserAgent     bool `json:"userAgent"`
}

// AllWAFRules returns every rule group enabled.
func AllWAFRules() WAFRules {
	return WAFRules{SQLi: true, XSS: true, Traversal: true, RCE: true, Scanner: true, SensitivePath: true, BadMethod: true, UserAgent: true}
}

// WAFConfig is the per-site WAF configuration stored in ss_settings.
type WAFConfig struct {
	Enabled bool     `json:"enabled"`
	Mode    string   `json:"mode"` // off | observe | block
	Rules   WAFRules `json:"rules"`
}

// RateLimitConfig is the per-site nginx limit_req configuration.
type RateLimitConfig struct {
	Enabled       bool   `json:"enabled"`
	RatePerMinute int    `json:"ratePerMinute"`
	Burst         int    `json:"burst"`
	ZoneKey       string `json:"zoneKey"` // ip | uri
}

// IPRules is the per-site nginx allow/deny list.
type IPRules struct {
	Allow []string `json:"allow"`
	Deny  []string `json:"deny"`
}

// SiteShieldCfg is stored in ss_settings["web_site_cfg:"+siteID].
type SiteShieldCfg struct {
	WAF             WAFConfig       `json:"waf"`
	RateLimit       RateLimitConfig `json:"rateLimit"`
	IPRules         IPRules         `json:"ipRules"`
	Protected       bool            `json:"protected"`
	BaselineAt      string          `json:"baselineAt,omitempty"`
	BaselineCount   int             `json:"baselineCount,omitempty"`
	BaselineBackups int             `json:"baselineBackups,omitempty"`
	LastChanges     int             `json:"lastChanges,omitempty"`
	LastScanAt      string          `json:"lastScanAt,omitempty"`
}

// IntegritySummary is the compact integrity state embedded in a site object.
type IntegritySummary struct {
	BaselineAt string `json:"baselineAt"`
	Files      int    `json:"files"`
	Changes    int    `json:"changes"`
}

// WebSite is the API site object (contract §3.5 GET /web/sites).
type WebSite struct {
	ID               string           `json:"id"`
	Key              string           `json:"-"` // nginx-safe identifier derived from ID
	Name             string           `json:"name"`
	ServerNames      []string         `json:"serverNames"`
	Root             string           `json:"root"`
	ConfigFile       string           `json:"configFile"`
	HasPhp           bool             `json:"hasPhp"`
	SSL              bool             `json:"ssl"`
	SSLCert          string           `json:"sslCert"`
	SSLExpiresAt     string           `json:"sslExpiresAt,omitempty"`
	Enabled          bool             `json:"enabled"`
	WAFEnabled       bool             `json:"wafEnabled"`
	WAFMode          string           `json:"wafMode"`
	RateLimitEnabled bool             `json:"rateLimitEnabled"`
	RateLimitRate    int              `json:"rateLimitRate"`
	RateLimitBurst   int              `json:"rateLimitBurst"`
	IPRules          IPRules          `json:"ipRules"`
	Protected        bool             `json:"protected"`
	Integrity        IntegritySummary `json:"integrity"`
	Manual           bool             `json:"manual,omitempty"`
	Note             string           `json:"note,omitempty"`
}

// siteSettingEntry is one manual site override in ss_settings["sites"].
type siteSettingEntry struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Root        string   `json:"root"`
	ServerNames []string `json:"serverNames"`
	ConfigFile  string   `json:"configFile"`
}

// slugifySite turns a name into a lowercase [a-z0-9-] identifier.
func slugifySite(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	lastDash := false
	for _, r := range s {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			lastDash = false
		case r == '.' || r == '-' || r == '_' || r == ' ' || r == ':':
			if !lastDash && b.Len() > 0 {
				b.WriteByte('-')
				lastDash = true
			}
		}
	}
	out := strings.Trim(b.String(), "-")
	if len(out) > 40 {
		out = strings.Trim(out[:40], "-")
	}
	return out
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:8]
}

// SiteIDForName derives a deterministic site id from a name or hostname.
func SiteIDForName(name string) string {
	if slug := slugifySite(name); slug != "" {
		return slug
	}
	return "site-" + shortHash(strings.TrimSpace(name))
}

// nginxKeyFor makes an nginx-safe identifier (letters, digits, underscore)
// suitable for map/zone variable and zone names.
func nginxKeyFor(id string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(id) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		out = "site"
	}
	return out
}

// siteRootBelongs reports whether virtual path p is under site root r.
func pathWithin(root, p string) bool {
	root = strings.TrimRight(root, "/")
	if root == "" {
		return false
	}
	if p == root {
		return true
	}
	return strings.HasPrefix(p, root+"/")
}

// siteEqual reports whether virtual absolute path p is inside site root r.
func virtualPathUnder(root, p string) bool { return pathWithin(root, p) }

// DiscoverSites reads nginx configurations plus manual overrides and returns
// the merged site list sorted by ID.
func (a *App) DiscoverSites(ctx context.Context) ([]WebSite, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	hostRoot := a.rootDir()

	type merged struct {
		site WebSite
	}
	byKey := map[string]*merged{}
	var order []string
	usedIDs := map[string]string{}

	addBlock := func(sb SiteServerBlock, cfgFile string) {
		key := ""
		if len(sb.ServerNames) > 0 {
			key = strings.ToLower(sb.ServerNames[0])
		} else {
			base := path.Base(strings.ReplaceAll(cfgFile, "\\", "/"))
			key = "file:" + base
		}
		if m, ok := byKey[key]; ok {
			s := &m.site
			for _, n := range sb.ServerNames {
				s.ServerNames = appendUniqueString(s.ServerNames, n)
			}
			if s.Root == "" && sb.Root != "" {
				s.Root = sb.Root
			}
			s.HasPhp = s.HasPhp || sb.HasPhp
			s.SSL = s.SSL || sb.SSL
			if s.SSLCert == "" && sb.SSLCert != "" {
				s.SSLCert = sb.SSLCert
			}
			if s.ConfigFile == "" && cfgFile != "" {
				s.ConfigFile = cfgFile
			}
			return
		}
		name := key
		if len(sb.ServerNames) > 0 {
			name = sb.ServerNames[0]
		} else {
			name = strings.TrimSuffix(path.Base(strings.ReplaceAll(cfgFile, "\\", "/")), path.Ext(cfgFile))
		}
		id := SiteIDForName(name)
		// Deterministic collision handling when two different keys map to the same slug.
		if used, exists := usedIDs[id]; exists && used != key {
			id = id + "-" + shortHash(key)[:6]
		}
		usedIDs[id] = key
		sites := WebSite{
			ID:          id,
			Key:         nginxKeyFor(id),
			Name:        name,
			ServerNames: append([]string{}, sb.ServerNames...),
			Root:        sb.Root,
			ConfigFile:  cfgFile,
			HasPhp:      sb.HasPhp,
			SSL:         sb.SSL,
			SSLCert:     sb.SSLCert,
			Enabled:     true,
		}
		if hostRoot != "" && sites.SSLCert != "" {
			sites.SSLExpiresAt = certExpiry(filepath.Join(hostRoot, strings.TrimPrefix(sites.SSLCert, "/")))
		}
		byKey[key] = &merged{site: sites}
		order = append(order, key)
	}

	// nginx config globs (sorted for deterministic ordering).
	var files []string
	for _, pat := range []string{"/etc/nginx/conf.d/*.conf", "/etc/nginx/sites-enabled/*"} {
		globPat := pat
		if hostRoot != "" {
			globPat = filepath.Join(hostRoot, filepath.FromSlash(strings.TrimPrefix(pat, "/")))
		}
		matches, _ := filepath.Glob(globPat)
		sort.Strings(matches)
		for _, m := range matches {
			base := filepath.Base(m)
			if strings.HasPrefix(base, "99-nebula-shield-") {
				continue
			}
			files = append(files, m)
		}
	}
	for _, realPath := range files {
		st, err := os.Stat(realPath)
		if err != nil || st.IsDir() {
			continue
		}
		if st.Size() > 2<<20 {
			continue
		}
		data, err := os.ReadFile(realPath)
		if err != nil {
			continue
		}
		virtual := realPath
		if hostRoot != "" {
			if rel, rerr := filepath.Rel(hostRoot, realPath); rerr == nil {
				virtual = "/" + filepath.ToSlash(rel)
			}
		}
		for _, sb := range ParseNginxServerBlocks(string(data), virtual) {
			addBlock(sb, virtual)
		}
	}

	// Manual overrides / extra sites from ss_settings["sites"].
	var manual []siteSettingEntry
	if raw, err := a.kvGetString(ctx, "sites"); err == nil && strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &manual)
	}
	for _, entry := range manual {
		entry.ID = strings.TrimSpace(entry.ID)
		entry.Name = strings.TrimSpace(entry.Name)
		entry.Root = normalizeNginxPath(entry.Root)
		entry.ConfigFile = strings.TrimSpace(entry.ConfigFile)
		if entry.ID == "" {
			if entry.Name == "" {
				continue
			}
			entry.ID = SiteIDForName(entry.Name)
		}
		// Match an existing discovered site by id or by config file/server name.
		var target *WebSite
		for _, key := range order {
			s := &byKey[key].site
			if s.ID == entry.ID {
				target = s
				break
			}
		}
		if target == nil && entry.ConfigFile != "" {
			for _, key := range order {
				if byKey[key].site.ConfigFile == entry.ConfigFile {
					target = &byKey[key].site
					break
				}
			}
		}
		if target != nil {
			if entry.Name != "" {
				target.Name = entry.Name
			}
			if entry.Root != "" {
				target.Root = entry.Root
			}
			if len(entry.ServerNames) > 0 {
				target.ServerNames = append([]string{}, entry.ServerNames...)
			}
			if entry.ConfigFile != "" {
				target.ConfigFile = entry.ConfigFile
			}
			continue
		}
		id := entry.ID
		if used, exists := usedIDs[id]; exists && used != "manual:"+entry.ConfigFile {
			// Keep the explicit manual id unless it collides with another manual site.
			if strings.HasPrefix(used, "manual:") {
				id = id + "-" + shortHash("manual:" + entry.ConfigFile + ":" + entry.Name)[:6]
			}
		}
		usedIDs[id] = "manual:" + entry.ConfigFile
		name := entry.Name
		if name == "" {
			name = id
		}
		sites := WebSite{
			ID:          id,
			Key:         nginxKeyFor(id),
			Name:        name,
			ServerNames: append([]string{}, entry.ServerNames...),
			Root:        entry.Root,
			ConfigFile:  entry.ConfigFile,
			Enabled:     true,
			Manual:      true,
		}
		if sites.ConfigFile != "" {
			if data, err := a.readHostFile(sites.ConfigFile); err == nil {
				for _, sb := range ParseNginxServerBlocks(string(data), sites.ConfigFile) {
					if len(sites.ServerNames) == 0 || namesIntersect(sites.ServerNames, sb.ServerNames) {
						if sites.Root == "" {
							sites.Root = sb.Root
						}
						sites.HasPhp = sites.HasPhp || sb.HasPhp
						sites.SSL = sites.SSL || sb.SSL
						if sites.SSLCert == "" {
							sites.SSLCert = sb.SSLCert
						}
					}
				}
			}
		}
		byKey["manual:"+id] = &merged{site: sites}
		order = append(order, "manual:"+id)
	}

	out := make([]WebSite, 0, len(order))
	for _, key := range order {
		s := byKey[key].site
		if s.ServerNames == nil {
			s.ServerNames = []string{}
		}
		if s.SSLCert != "" && s.SSLExpiresAt == "" && hostRoot != "" {
			s.SSLExpiresAt = certExpiry(filepath.Join(hostRoot, strings.TrimPrefix(s.SSLCert, "/")))
		}
		s = a.applySiteCfg(ctx, s)
		out = append(out, s)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	if out == nil {
		out = []WebSite{}
	}
	return out, nil
}

// namesIntersect reports whether two server_name lists share an entry.
func namesIntersect(a, b []string) bool {
	for _, x := range a {
		for _, y := range b {
			if strings.EqualFold(x, y) {
				return true
			}
		}
	}
	return false
}

// certExpiry returns the NotAfter of a PEM certificate as ISO UTC, or "".
func certExpiry(certPath string) string {
	data, err := os.ReadFile(certPath)
	if err != nil || len(data) > 1<<20 {
		return ""
	}
	for {
		block, rest := pem.Decode(data)
		if block == nil {
			return ""
		}
		if block.Type == "CERTIFICATE" {
			if cert, err := x509.ParseCertificate(block.Bytes); err == nil {
				return cert.NotAfter.UTC().Format("2006-01-02T15:04:05.000Z")
			}
		}
		data = rest
	}
}

// applySiteCfg overlays ss_settings["web_site_cfg:"+id] and integrity stats.
func (a *App) applySiteCfg(ctx context.Context, s WebSite) WebSite {
	var cfg SiteShieldCfg
	if raw, err := a.kvGetString(ctx, "web_site_cfg:"+s.ID); err == nil && strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &cfg)
	}
	s.WAFEnabled = cfg.WAF.Enabled && cfg.WAF.Mode != "off"
	s.WAFMode = cfg.WAF.Mode
	if s.WAFMode == "" {
		s.WAFMode = "off"
	}
	if !s.WAFEnabled && s.WAFMode != "off" {
		s.WAFMode = "off"
	}
	s.RateLimitEnabled = cfg.RateLimit.Enabled
	s.RateLimitRate = cfg.RateLimit.RatePerMinute
	s.RateLimitBurst = cfg.RateLimit.Burst
	if cfg.IPRules.Allow != nil {
		s.IPRules.Allow = append([]string{}, cfg.IPRules.Allow...)
	} else {
		s.IPRules.Allow = []string{}
	}
	if cfg.IPRules.Deny != nil {
		s.IPRules.Deny = append([]string{}, cfg.IPRules.Deny...)
	} else {
		s.IPRules.Deny = []string{}
	}
	s.Protected = cfg.Protected
	s.Integrity = IntegritySummary{
		BaselineAt: cfg.BaselineAt,
		Files:      a.queryInt(ctx, `SELECT COUNT(*) FROM ss_web_files WHERE site_id=?`, s.ID),
		Changes:    cfg.LastChanges,
	}
	return s
}

// getSiteCfg loads the shield config of a site.
func (a *App) getSiteCfg(ctx context.Context, siteID string) SiteShieldCfg {
	var cfg SiteShieldCfg
	if raw, err := a.kvGetString(ctx, "web_site_cfg:"+siteID); err == nil && strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &cfg)
	}
	if cfg.IPRules.Allow == nil {
		cfg.IPRules.Allow = []string{}
	}
	if cfg.IPRules.Deny == nil {
		cfg.IPRules.Deny = []string{}
	}
	if cfg.WAF.Mode == "" {
		cfg.WAF.Mode = "off"
	}
	return cfg
}

// FindSite returns the site with the given id.
func (a *App) FindSite(ctx context.Context, id string) (WebSite, bool, error) {
	sites, err := a.DiscoverSites(ctx)
	if err != nil {
		return WebSite{}, false, err
	}
	for _, s := range sites {
		if s.ID == id {
			return s, true, nil
		}
	}
	return WebSite{}, false, nil
}

// NginxAvailable reports whether an nginx binary is reachable or installed.
func (a *App) NginxAvailable(ctx context.Context) bool {
	if a == nil {
		return false
	}
	if hostRoot := a.rootDir(); hostRoot != "" {
		if _, err := os.Stat(filepath.Join(hostRoot, "usr", "sbin", "nginx")); err == nil {
			return true
		}
	} else if _, err := os.Stat("/usr/sbin/nginx"); err == nil {
		return true
	}
	res := a.run(ctx, "nginx", "-v")
	return res.OK()
}
