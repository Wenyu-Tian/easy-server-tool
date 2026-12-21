// Package nginx implements the built-in "nginx" plugin: one-click install tool
// contribution + native HTTP API for managing nginx (service, sites, config,
// logs, upstreams) over SSH, with validation, backup and rollback.
package nginx

import (
	"strconv"
	"strings"
)

/* ------------------------------ tokenizer ------------------------------ */

type token struct {
	val    string
	quoted bool
}

// tokenize splits an nginx configuration into words and the punctuation
// tokens '{', '}', ';'. Comments (# to end of line) and quoted strings are
// handled; quotes are stripped from the resulting token value.
func tokenize(src string) []token {
	var out []token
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
			out = append(out, token{val: string(c)})
			i++
		case c == '"' || c == '\'':
			quote := c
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
			out = append(out, token{val: b.String(), quoted: true})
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
			out = append(out, token{val: src[start:i]})
		}
	}
	return out
}

/* ------------------------------ AST ------------------------------ */

// Directive is one nginx directive (simple or block).
type Directive struct {
	Name     string
	Args     []string
	HasBlock bool
	Block    []*Directive
}

func parseDirectives(tokens []token) []*Directive {
	pos := 0
	return parseList(tokens, &pos, 0)
}

func parseList(tokens []token, pos *int, depth int) []*Directive {
	var list []*Directive
	var words []string
	flush := func() {
		if len(words) > 0 {
			list = append(list, &Directive{Name: words[0], Args: words[1:]})
			words = nil
		}
	}
	for *pos < len(tokens) {
		t := tokens[*pos]
		if !t.quoted {
			switch t.val {
			case ";":
				*pos++
				flush()
				continue
			case "{":
				*pos++
				d := &Directive{HasBlock: true}
				if len(words) > 0 {
					d.Name = words[0]
					d.Args = words[1:]
					words = nil
				}
				if depth < 64 {
					d.Block = parseList(tokens, pos, depth+1)
				}
				list = append(list, d)
				continue
			case "}":
				*pos++
				flush()
				return list
			}
		}
		words = append(words, t.val)
		*pos++
	}
	flush()
	return list
}

/* ------------------------------ parsed model ------------------------------ */

// UpstreamServer is one "server ...;" entry inside an upstream block.
type UpstreamServer struct {
	Addr   string `json:"addr"`
	Weight int    `json:"weight,omitempty"`
	Backup bool   `json:"backup,omitempty"`
	Down   bool   `json:"down,omitempty"`
}

// Upstream is a parsed "upstream name { ... }" block.
type Upstream struct {
	Name    string           `json:"name"`
	Servers []UpstreamServer `json:"servers"`
	Site    string           `json:"site,omitempty"`
}

// ServerBlock summarizes a single "server { ... }" block.
type ServerBlock struct {
	Listens     []string
	ListenPorts []int
	ServerNames []string
	HasSSL      bool
	Roots       []string
	ProxyPasses []string
	Redirects   []string
	SslCerts    []string
}

// ParsedConfig is the summary of one nginx configuration file.
type ParsedConfig struct {
	Servers    []ServerBlock
	Upstreams  []Upstream
	AccessLogs []string
	ErrorLogs  []string
}

// ParseConfig parses an nginx config file into server blocks, upstreams and
// log directives. It never fails: malformed fragments are ignored.
func ParseConfig(content string) *ParsedConfig {
	p := &ParsedConfig{
		Servers:    []ServerBlock{},
		Upstreams:  []Upstream{},
		AccessLogs: []string{},
		ErrorLogs:  []string{},
	}
	walkTop(parseDirectives(tokenize(content)), p)
	return p
}

func walkTop(dirs []*Directive, p *ParsedConfig) {
	for _, d := range dirs {
		switch {
		case d.Name == "upstream" && d.HasBlock:
			if u, ok := parseUpstreamBlock(d); ok {
				p.Upstreams = append(p.Upstreams, u)
			}
		case d.Name == "server" && d.HasBlock:
			p.Servers = append(p.Servers, parseServerBlock(d))
			// server blocks can also contain upstream-ish or log directives; keep
			// scanning only for log directives via collectLogs below.
		case d.HasBlock:
			walkTop(d.Block, p)
		}
		if d.Name == "access_log" && len(d.Args) > 0 && validAbsPath(d.Args[0]) {
			p.AccessLogs = appendUniqueStr(p.AccessLogs, d.Args[0])
		}
		if d.Name == "error_log" && len(d.Args) > 0 && validAbsPath(d.Args[0]) {
			p.ErrorLogs = appendUniqueStr(p.ErrorLogs, d.Args[0])
		}
	}
	// Log directives may appear inside server / http blocks; scan them too.
	walkLogs(dirs, p)
}

func walkLogs(dirs []*Directive, p *ParsedConfig) {
	for _, d := range dirs {
		if d.HasBlock {
			if d.Name == "upstream" {
				continue
			}
			walkLogs(d.Block, p)
			continue
		}
		if d.Name == "access_log" && len(d.Args) > 0 && validAbsPath(d.Args[0]) {
			p.AccessLogs = appendUniqueStr(p.AccessLogs, d.Args[0])
		}
		if d.Name == "error_log" && len(d.Args) > 0 && validAbsPath(d.Args[0]) {
			p.ErrorLogs = appendUniqueStr(p.ErrorLogs, d.Args[0])
		}
	}
}

func validAbsPath(s string) bool {
	if !strings.HasPrefix(s, "/") {
		return false
	}
	if strings.ContainsAny(s, "\n\r\x00") {
		return false
	}
	return true
}

func parseServerBlock(d *Directive) ServerBlock {
	sb := ServerBlock{
		Listens:     []string{},
		ListenPorts: []int{},
		ServerNames: []string{},
		Roots:       []string{},
		ProxyPasses: []string{},
		Redirects:   []string{},
		SslCerts:    []string{},
	}
	seenListen := map[string]bool{}
	for _, c := range d.Block {
		switch c.Name {
		case "listen":
			if len(c.Args) > 0 {
				raw := strings.Join(c.Args, " ")
				if !seenListen[raw] {
					seenListen[raw] = true
					sb.Listens = append(sb.Listens, raw)
				}
				if port, ssl := parseListenArgs(c.Args); port > 0 {
					sb.ListenPorts = appendUniqueInt(sb.ListenPorts, port)
					if ssl {
						sb.HasSSL = true
					}
				}
			}
		case "server_name":
			for _, a := range c.Args {
				if a != "" && a != "_" {
					sb.ServerNames = appendUniqueStr(sb.ServerNames, a)
				} else if a == "_" {
					sb.ServerNames = appendUniqueStr(sb.ServerNames, a)
				}
			}
		case "ssl_certificate":
			sb.HasSSL = true
			if len(c.Args) > 0 {
				sb.SslCerts = appendUniqueStr(sb.SslCerts, c.Args[0])
			}
		}
	}
	collectServerTargets(d.Block, &sb, 0)
	return sb
}

func collectServerTargets(children []*Directive, sb *ServerBlock, depth int) {
	if depth > 32 {
		return
	}
	for _, c := range children {
		if c.Name == "upstream" {
			continue
		}
		switch c.Name {
		case "root":
			if len(c.Args) > 0 {
				sb.Roots = appendUniqueStr(sb.Roots, c.Args[0])
			}
		case "proxy_pass":
			if len(c.Args) > 0 {
				sb.ProxyPasses = appendUniqueStr(sb.ProxyPasses, c.Args[0])
			}
		case "return":
			if len(c.Args) > 0 {
				sb.Redirects = appendUniqueStr(sb.Redirects, strings.Join(c.Args, " "))
			}
		case "ssl_certificate":
			sb.HasSSL = true
			if len(c.Args) > 0 {
				sb.SslCerts = appendUniqueStr(sb.SslCerts, c.Args[0])
			}
		}
		if c.HasBlock && c.Name != "server" {
			collectServerTargets(c.Block, sb, depth+1)
		}
	}
}

// parseListenArgs extracts the port and ssl flag from a listen directive.
func parseListenArgs(args []string) (port int, ssl bool) {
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
		} else {
			portStr = ""
		}
	case strings.Contains(addr, ":"):
		idx := strings.LastIndex(addr, ":")
		portStr = addr[idx+1:]
	case isAllDigits(addr):
		portStr = addr
	case addr == "*" || addr == "" || strings.Contains(addr, "."):
		portStr = "80"
	}
	if isAllDigits(portStr) {
		if v, err := strconv.Atoi(portStr); err == nil && v >= 1 && v <= 65535 {
			return v, ssl
		}
	}
	return 0, ssl
}

func parseUpstreamBlock(d *Directive) (Upstream, bool) {
	if len(d.Args) == 0 || d.Args[0] == "" {
		return Upstream{}, false
	}
	u := Upstream{Name: d.Args[0], Servers: []UpstreamServer{}}
	for _, c := range d.Block {
		if c.Name != "server" || len(c.Args) == 0 {
			continue
		}
		srv := UpstreamServer{Addr: c.Args[0]}
		for _, opt := range c.Args[1:] {
			switch {
			case opt == "backup":
				srv.Backup = true
			case opt == "down":
				srv.Down = true
			case strings.HasPrefix(opt, "weight="):
				if v, err := strconv.Atoi(strings.TrimPrefix(opt, "weight=")); err == nil && v > 0 {
					srv.Weight = v
				}
			}
		}
		u.Servers = append(u.Servers, srv)
	}
	return u, true
}

// ParseUpstreams extracts upstream blocks from a config file.
func ParseUpstreams(content string) []Upstream {
	return ParseConfig(content).Upstreams
}

/* ------------------------------ helpers ------------------------------ */

func isAllDigits(s string) bool {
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

func appendUniqueStr(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

func appendUniqueInt(list []int, v int) []int {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

func hasArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}
