package nginxwiz

import (
	"strconv"
	"strings"
)

/* ------------------------------ lightweight nginx parser ------------------------------ */

type token struct {
	val    string
	quoted bool
}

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
				i++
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

// ServerBlock summarizes one server { } block.
type ServerBlock struct {
	Listens     []string
	ListenPorts []int
	ServerNames []string
	HasSSL      bool
	Roots       []string
	ProxyPasses []string
	Redirects   []string
}

// ParsedConfig summarizes one nginx config file.
type ParsedConfig struct {
	Servers []ServerBlock
}

// ParseConfig never fails: malformed fragments are ignored.
func ParseConfig(content string) *ParsedConfig {
	p := &ParsedConfig{Servers: []ServerBlock{}}
	walkTop(parseDirectives(tokenize(content)), p)
	return p
}

func walkTop(dirs []*Directive, p *ParsedConfig) {
	for _, d := range dirs {
		if d.Name == "server" && d.HasBlock {
			p.Servers = append(p.Servers, parseServerBlock(d))
		} else if d.HasBlock {
			walkTop(d.Block, p)
		}
	}
}

func parseServerBlock(d *Directive) ServerBlock {
	sb := ServerBlock{
		Listens: []string{}, ListenPorts: []int{}, ServerNames: []string{},
		Roots: []string{}, ProxyPasses: []string{}, Redirects: []string{},
	}
	var walk func(list []*Directive)
	walk = func(list []*Directive) {
		for _, dd := range list {
			switch dd.Name {
			case "listen":
				if len(dd.Args) > 0 {
					sb.Listens = append(sb.Listens, strings.Join(dd.Args, " "))
					if port := parseListenPort(dd.Args[0]); port > 0 {
						sb.ListenPorts = appendUniqueInt(sb.ListenPorts, port)
					}
					if containsStr(dd.Args[1:], "ssl") {
						sb.HasSSL = true
					}
				}
			case "server_name":
				for _, a := range dd.Args {
					if a != "" && a != "_" {
						sb.ServerNames = appendUniqueStr(sb.ServerNames, a)
					}
				}
			case "ssl_certificate":
				sb.HasSSL = true
			case "ssl":
				if len(dd.Args) > 0 && dd.Args[0] == "on" {
					sb.HasSSL = true
				}
			case "root":
				if len(dd.Args) > 0 {
					sb.Roots = appendUniqueStr(sb.Roots, dd.Args[0])
				}
			case "proxy_pass":
				if len(dd.Args) > 0 {
					sb.ProxyPasses = appendUniqueStr(sb.ProxyPasses, dd.Args[0])
				}
			case "return":
				if len(dd.Args) > 0 {
					sb.Redirects = appendUniqueStr(sb.Redirects, strings.Join(dd.Args, " "))
				}
			}
			if dd.HasBlock && dd.Name != "upstream" {
				walk(dd.Block)
			}
		}
	}
	walk(d.Block)
	return sb
}

func parseListenPort(addr string) int {
	s := addr
	if strings.HasPrefix(s, "[") {
		if idx := strings.LastIndex(s, "]:"); idx >= 0 {
			s = s[idx+2:]
		} else {
			return 80
		}
	} else if idx := strings.LastIndex(s, ":"); idx >= 0 {
		s = s[idx+1:]
	}
	// strip trailing flags like "default_server" (won't be in addr) or "http2"
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n < 1 || n > 65535 {
		return 0
	}
	return n
}

func containsStr(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

func appendUniqueStr(list []string, v string) []string {
	for _, s := range list {
		if s == v {
			return list
		}
	}
	return append(list, v)
}

func appendUniqueInt(list []int, v int) []int {
	for _, s := range list {
		if s == v {
			return list
		}
	}
	return append(list, v)
}
