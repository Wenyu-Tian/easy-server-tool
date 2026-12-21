// Package ngssl implements the built-in "nginx-ssl" plugin: SSL certificate
// management for nginx sites over SSH (Let's Encrypt / self-signed issuance,
// custom certificate upload, force-HTTPS toggle, expiry overview, renewal).
package ngssl

import (
	"strconv"
	"strings"
)

/* ------------------------------ tokenizer ------------------------------ */

type token struct {
	val    string
	quoted bool
	start  int // byte offset of first char
	end    int // byte offset just past last char
}

// tokenize splits nginx config into words and punctuation tokens with byte
// offsets. Comments and whitespace are skipped. Quotes are stripped from val.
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
			out = append(out, token{val: string(c), start: i, end: i + 1})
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
			out = append(out, token{val: b.String(), quoted: true, start: start, end: i})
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
			out = append(out, token{val: src[start:i], start: start, end: i})
		}
	}
	return out
}

/* ------------------------------ AST ------------------------------ */

// Directive is one nginx directive (simple or block).
type Directive struct {
	Name      string
	Args      []string
	HasBlock  bool
	Block     []*Directive
	Start     int // offset of directive name token
	End       int // offset just past ';' or '}' (or last arg)
	BodyStart int // offset just past '{' (blocks only)
	BodyEnd   int // offset of '}' (blocks only)
	ArgsRaw   []string
}

func parseDirectives(tokens []token, srcLen int) []*Directive {
	pos := 0
	return parseList(tokens, &pos, 0, srcLen)
}

func parseList(tokens []token, pos *int, depth int, srcLen int) []*Directive {
	var list []*Directive
	var words []string
	var startOff, lastEnd int
	hasWords := false
	flush := func(endOff int) {
		if len(words) > 0 {
			list = append(list, &Directive{Name: words[0], Args: words[1:], Start: startOff, End: endOff})
			words = nil
			hasWords = false
		}
	}
	for *pos < len(tokens) {
		t := tokens[*pos]
		if !t.quoted {
			switch t.val {
			case ";":
				*pos++
				if hasWords {
					flush(t.end)
				} else {
					lastEnd = t.end
				}
				continue
			case "{":
				*pos++
				d := &Directive{HasBlock: true, BodyStart: t.end}
				if hasWords {
					d.Name = words[0]
					d.Args = words[1:]
					d.Start = startOff
					words = nil
					hasWords = false
				} else {
					d.Start = t.start
				}
				if depth < 64 {
					d.Block = parseList(tokens, pos, depth+1, srcLen)
				}
				// closing brace position: the token just consumed that was '}'
				closeEnd := srcLen
				if *pos-1 >= 0 && *pos-1 < len(tokens) {
					closeEnd = tokens[*pos-1].end
				}
				d.End = closeEnd
				d.BodyEnd = closeEnd - 1
				if d.BodyEnd < d.BodyStart {
					d.BodyEnd = d.BodyStart
				}
				list = append(list, d)
				continue
			case "}":
				*pos++
				if hasWords {
					flush(lastEnd)
				}
				return list
			}
		}
		if !hasWords {
			startOff = t.start
			hasWords = true
		}
		lastEnd = t.end
		words = append(words, t.val)
		*pos++
	}
	flush(lastEnd)
	return list
}

// ParsedConfig summarizes the SSL-relevant parts of one site config file.
type ParsedConfig struct {
	Servers []ServerBlock
	Raw     string
}

// ServerBlock captures SSL information of one server { ... } block.
type ServerBlock struct {
	ListenRaw      []string // raw listen argument strings
	ListenPorts    []int
	HasSSLListen   bool
	ServerNames    []string
	CertPath       string
	KeyPath        string
	Roots          []string
	ForceHTTPS     bool
	HasSchemeIf    bool
	IsPureRedirect bool
	Index          int // ordinal among server blocks
}

// ParseConfig parses an nginx config file into SSL-relevant server blocks.
// It never fails: malformed fragments are ignored.
func ParseConfig(content string) *ParsedConfig {
	p := &ParsedConfig{Servers: []ServerBlock{}, Raw: content}
	dirs := parseDirectives(tokenize(content), len(content))
	walkServers(dirs, p)
	return p
}

func walkServers(dirs []*Directive, p *ParsedConfig) {
	for _, d := range dirs {
		if d.Name == "server" && d.HasBlock {
			p.Servers = append(p.Servers, parseServerBlock(d, len(p.Servers)))
			continue
		}
		if d.HasBlock && d.Name != "upstream" && d.Name != "location" {
			walkServers(d.Block, p)
		}
	}
}

func parseServerBlock(d *Directive, index int) ServerBlock {
	sb := ServerBlock{Index: index}
	for _, c := range d.Block {
		switch c.Name {
		case "listen":
			if len(c.Args) > 0 {
				sb.ListenRaw = append(sb.ListenRaw, strings.Join(c.Args, " "))
				if port, ssl := ParseListenArgs(c.Args); port > 0 {
					sb.ListenPorts = appendUniqueInt(sb.ListenPorts, port)
					if ssl {
						sb.HasSSLListen = true
					}
				} else if ssl {
					sb.HasSSLListen = true
				}
			}
		case "server_name":
			for _, a := range c.Args {
				if a != "" && a != "_" {
					sb.ServerNames = appendUniqueStr(sb.ServerNames, strings.ToLower(a))
				}
			}
		case "ssl_certificate":
			if len(c.Args) > 0 && sb.CertPath == "" {
				sb.CertPath = c.Args[0]
			}
		case "ssl_certificate_key":
			if len(c.Args) > 0 && sb.KeyPath == "" {
				sb.KeyPath = c.Args[0]
			}
		case "root":
			if len(c.Args) > 0 {
				sb.Roots = appendUniqueStr(sb.Roots, c.Args[0])
			}
		case "return":
			if len(c.Args) > 0 {
				s := strings.Join(c.Args, " ")
				if isHTTPSRedirectReturn(c.Args) {
					sb.ForceHTTPS = true
					sb.IsPureRedirect = true
				}
				_ = s
			}
		case "if":
			if c.HasBlock && isSchemeHTTPSIf(c) {
				sb.HasSchemeIf = true
				for _, cc := range c.Block {
					if cc.Name == "return" && isHTTPSRedirectReturn(cc.Args) {
						sb.ForceHTTPS = true
					}
				}
			}
		case "error_page":
			if len(c.Args) >= 2 && c.Args[0] == "497" {
				joined := strings.Join(c.Args[1:], " ")
				if strings.Contains(joined, "=301") && strings.Contains(joined, "https://") {
					sb.ForceHTTPS = true
				}
			}
		}
	}
	// A server block that has locations / proxy_pass etc. is not "pure redirect"
	// even if it contains a return 301 (e.g. via "if").
	for _, c := range d.Block {
		switch c.Name {
		case "location", "proxy_pass", "try_files", "root", "alias":
			if c.Name == "root" {
				continue
			}
			sb.IsPureRedirect = false
		}
	}
	return sb
}

func isHTTPSRedirectReturn(args []string) bool {
	if len(args) == 0 {
		return false
	}
	code := args[0]
	if code != "301" && code != "308" {
		return false
	}
	if len(args) < 2 {
		return false
	}
	return strings.HasPrefix(strings.ToLower(args[1]), "https://")
}

func isSchemeHTTPSIf(d *Directive) bool {
	if d.Name != "if" || len(d.Args) == 0 {
		return false
	}
	joined := strings.Join(d.Args, " ")
	if !strings.Contains(joined, "$scheme") {
		return false
	}
	// "$scheme != https" or "$scheme = http"
	return strings.Contains(joined, "!=") || strings.Contains(joined, "= http") || strings.Contains(joined, "=http")
}

// ParseListenArgs extracts the port and ssl flag from a listen directive.
func ParseListenArgs(args []string) (port int, ssl bool) {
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
