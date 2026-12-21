package ngssl

import (
	"fmt"
	"strings"
)

/* ------------------------------ edits ------------------------------ */

type edit struct {
	start int
	end   int
	text  string
}

func applyEdits(content string, edits []edit) string {
	if len(edits) == 0 {
		return content
	}
	// Insertion sort descending by start (lists are small: tens of edits).
	for i := 1; i < len(edits); i++ {
		for j := i; j > 0 && edits[j].start > edits[j-1].start; j-- {
			edits[j], edits[j-1] = edits[j-1], edits[j]
		}
	}
	out := content
	for _, e := range edits {
		if e.start < 0 || e.end > len(out) || e.start > e.end {
			continue
		}
		out = out[:e.start] + e.text + out[e.end:]
	}
	return out
}

// lineExpand expands a directive span [start,end) to cover its whole line when
// the directive is alone on that line (leading spaces + trailing whitespace +
// newline). Used for clean removals.
func lineExpand(content string, start, end int) (int, int) {
	ls := strings.LastIndexByte(content[:start], '\n') + 1
	le := end
	for le < len(content) && (content[le] == ' ' || content[le] == '\t' || content[le] == '\r') {
		le++
	}
	if le < len(content) && content[le] == '\n' {
		le++
		if strings.TrimSpace(content[ls:start]) == "" {
			return ls, le
		}
	}
	if strings.TrimSpace(content[ls:start]) == "" {
		ls = start
	}
	return ls, end
}

// lineStartEnd returns offsets around the line containing pos for insertions.
func lineIndent(content string, pos int) string {
	ls := strings.LastIndexByte(content[:pos], '\n') + 1
	i := ls
	for i < len(content) && (content[i] == ' ' || content[i] == '\t') {
		i++
	}
	indent := content[ls:i]
	if indent == "" {
		// Single-line configs: derive indent from directive start
		return "    "
	}
	return indent
}

/* ------------------------------ AST helpers ------------------------------ */

type serverAST struct {
	d      *Directive
	block  ServerBlock
	inner  []*Directive
	hasSSL bool
	ports  []int
}

func parseServerASTs(content string) []*serverAST {
	dirs := parseDirectives(tokenize(content), len(content))
	var out []*serverAST
	var walk func(list []*Directive)
	walk = func(list []*Directive) {
		for _, d := range list {
			if d.Name == "server" && d.HasBlock {
				sb := parseServerBlock(d, len(out))
				sa := &serverAST{d: d, block: sb, inner: d.Block}
				sa.hasSSL = sb.CertPath != "" || sb.HasSSLListen
				sa.ports = sb.ListenPorts
				out = append(out, sa)
				continue
			}
			if d.HasBlock && d.Name != "upstream" && d.Name != "location" {
				walk(d.Block)
			}
		}
	}
	walk(dirs)
	return out
}

func (sa *serverAST) hasPort(p int) bool {
	for _, x := range sa.ports {
		if x == p {
			return true
		}
	}
	return false
}

func findDirectives(list []*Directive, name string) []*Directive {
	var out []*Directive
	for _, d := range list {
		if d.Name == name {
			out = append(out, d)
		}
	}
	return out
}

// isListenAddrHelper reports whether the listen address covers all addresses
// (no explicit host/IP) and returns the address prefix ("" for wildcard).
func listenParts(args []string) (addr string, port int, flags []string) {
	if len(args) == 0 {
		return "", 0, nil
	}
	addr = args[0]
	flags = append([]string{}, args[1:]...)
	p, _ := ParseListenArgs(args)
	return addr, p, flags
}

func hasFlag(flags []string, f string) bool {
	for _, x := range flags {
		if x == f {
			return true
		}
	}
	return false
}

func listenHasSSLArgs(args []string) bool {
	return hasFlag(args[1:], "ssl")
}

// listenWithSSL returns the listen directive args with "ssl" appended.
func listenWithSSL(args []string) []string {
	if listenHasSSLArgs(args) {
		return args
	}
	out := append([]string{}, args...)
	out = append(out, "ssl")
	return out
}

func listenWithoutSSL(args []string) []string {
	out := make([]string, 0, len(args))
	for i, a := range args {
		if i > 0 && a == "ssl" {
			continue
		}
		out = append(out, a)
	}
	return out
}

/* ------------------------------ SSL block generation ------------------------------ */

const sslCommonDirectives = `ssl_protocols TLSv1.2 TLSv1.3;
ssl_ciphers HIGH:!aNULL:!MD5;
ssl_session_cache shared:NebulaSSL:10m;
ssl_session_timeout 10m;`

// buildSSLDirectives renders certificate + TLS directives for insertion.
func buildSSLDirectives(certPath, keyPath, indent string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\n%sssl_certificate %s;\n", indent, certPath)
	fmt.Fprintf(&b, "%sssl_certificate_key %s;\n", indent, keyPath)
	for _, line := range strings.Split(sslCommonDirectives, "\n") {
		fmt.Fprintf(&b, "%s%s\n", indent, line)
	}
	return b.String()
}

const forceHTTPSIf = `if ($scheme != https) { return 301 https://$host$request_uri; }`

func forceHTTPS497(port int) string {
	if port == 443 {
		return `error_page 497 =301 https://$host$request_uri;`
	}
	return `error_page 497 =301 https://$host:$server_port$request_uri;`
}

const plainFallback497 = `error_page 497 =200 $uri;`

// insertAfterListensAndNames finds an insertion point inside the block: after
// the last listen/server_name directive, else right after '{'.
func insertAfterListensAndNames(d *Directive) int {
	pos := d.BodyStart
	for _, c := range d.Block {
		if c.Name == "listen" || c.Name == "server_name" {
			if c.End > pos {
				pos = c.End
			}
		}
	}
	return pos
}

/* ------------------------------ EnableSSLConfig ------------------------------ */

// SSLConfigParams controls rewriting a site config to enable SSL.
type SSLConfigParams struct {
	CertPath   string
	KeyPath    string
	ForceHTTPS bool
}

// EnableSSLConfig rewrites a site config to enable SSL using certPath/keyPath.
// Rules:
//   - Server blocks with a non-80 listen (e.g. 127.0.0.1:18094) get "ssl"
//     appended to the listen directive (nginx cannot multiplex plain HTTP and
//     HTTPS on one port, so plain-HTTP behaviour is handled via error_page 497).
//   - Server blocks with a port-80 listen keep it and gain "listen 443 ssl;"
//     (plus "[::]:443 ssl;" when the block listens on [::]:80 or on bare 80).
//   - ssl_certificate / ssl_certificate_key and TLS directives are inserted.
//   - Existing SSL blocks have their certificate paths replaced.
//   - ForceHTTPS adds either "if ($scheme != https) { return 301 ... }" (for
//     blocks with a port-80 listen) or "error_page 497 =301 ..." (SSL-only
//     ports). When disabled on an SSL-only port, error_page 497 =200 $uri
//     keeps plain HTTP working on the same port.
func EnableSSLConfig(content string, p SSLConfigParams) (string, error) {
	if !ValidateCertPath(p.CertPath) || !ValidateCertPath(p.KeyPath) {
		return "", fmt.Errorf("证书路径不合法")
	}
	asts := parseServerASTs(content)
	if len(asts) == 0 {
		return "", fmt.Errorf("站点配置中未找到 server 块，无法启用 SSL")
	}
	// Determine target blocks: existing SSL blocks, else non-pure-redirect blocks.
	var targets []*serverAST
	for _, sa := range asts {
		if sa.hasSSL {
			targets = append(targets, sa)
		}
	}
	existingSSL := len(targets) > 0
	if !existingSSL {
		for _, sa := range asts {
			if sa.block.IsPureRedirect || sa.block.HasSchemeIf {
				continue
			}
			targets = append(targets, sa)
		}
		if len(targets) == 0 {
			for _, sa := range asts {
				if !sa.block.IsPureRedirect {
					targets = append(targets, sa)
				}
			}
		}
		if len(targets) == 0 {
			targets = asts
		}
	}

	edits := []edit{}
	for _, sa := range targets {
		indent := "    "
		if len(sa.inner) > 0 {
			indent = lineIndent(content, sa.inner[0].Start)
			if indent == "" || len(indent) > 24 {
				indent = "    "
			}
		} else {
			indent = lineIndent(content, sa.d.Start)
			indent += "    "
		}

		if !existingSSL {
			// 1. Rewrite listens.
			haveExplicitAddr80 := false
			hasV6Listen80 := false
			hasAny80 := false
			hasNon80 := false
			added443 := false
			var certInsertPos = -1
			for _, c := range sa.inner {
				if c.Name != "listen" || len(c.Args) == 0 {
					continue
				}
				addr, port, _ := listenParts(c.Args)
				switch {
				case port == 80:
					hasAny80 = true
					if addr == "[::]:80" || strings.HasPrefix(addr, "[::]") {
						hasV6Listen80 = true
					}
					if addr != "80" && !strings.HasPrefix(addr, "[::]") {
						haveExplicitAddr80 = true
					}
				case port > 0 && port != 80:
					hasNon80 = true
					newArgs := listenWithSSL(c.Args)
					edits = append(edits, edit{start: c.Start, end: c.End, text: "listen " + strings.Join(newArgs, " ") + ";"})
				}
			}
			if hasAny80 {
				// Add 443 listens right after the last listen directive (or after
				// server_name / body start).
				insPos := sa.d.BodyStart
				for _, c := range sa.inner {
					if (c.Name == "listen" || c.Name == "server_name") && c.End > insPos {
						insPos = c.End
					}
				}
				var lb strings.Builder
				if !haveExplicitAddr80 {
					lb.WriteString("\n" + indent + "listen 443 ssl;")
					if hasV6Listen80 {
						lb.WriteString("\n" + indent + "listen [::]:443 ssl;")
					} else {
						// Also add IPv6 when only bare "listen 80;" exists.
						lb.WriteString("\n" + indent + "listen [::]:443 ssl;")
					}
				} else {
					// Explicit IP on 80: derive matching 443 listens.
					seen := map[string]bool{}
					for _, c := range sa.inner {
						if c.Name != "listen" || len(c.Args) == 0 {
							continue
						}
						addr, port, _ := listenParts(c.Args)
						if port != 80 {
							continue
						}
						var newAddr string
						switch {
						case strings.HasPrefix(addr, "[::]"):
							newAddr = "[::]:443"
						case strings.HasSuffix(addr, ":80"):
							newAddr = strings.TrimSuffix(addr, ":80") + ":443"
						case addr == "80":
							newAddr = "443"
						default:
							continue
						}
						line := "listen " + newAddr + " ssl;"
						if !seen[line] {
							seen[line] = true
							lb.WriteString("\n" + indent + line)
						}
					}
					added443 = lb.Len() > 0
				}
				_ = added443
				edits = append(edits, edit{start: insPos, end: insPos, text: lb.String()})
				certInsertPos = insPos
			}
			if !hasAny80 && hasNon80 {
				// certInsertPos will be after listens/server_name.
				certInsertPos = insertAfterListensAndNames(sa.d)
			}
			if certInsertPos < 0 {
				certInsertPos = insertAfterListensAndNames(sa.d)
			}
			// 2. Insert cert directives (+ TLS).
			edits = append(edits, edit{start: certInsertPos, end: certInsertPos, text: buildSSLDirectives(p.CertPath, p.KeyPath, indent)})
		} else {
			// Existing SSL block: replace cert paths or add if missing.
			certs := findDirectives(sa.inner, "ssl_certificate")
			keys := findDirectives(sa.inner, "ssl_certificate_key")
			if len(certs) > 0 {
				edits = append(edits, edit{start: certs[0].Start, end: certs[0].End, text: "ssl_certificate " + p.CertPath + ";"})
				for _, extra := range certs[1:] {
					ls, le := lineExpand(content, extra.Start, extra.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
			} else {
				pos := insertAfterListensAndNames(sa.d)
				edits = append(edits, edit{start: pos, end: pos, text: "\n" + indent + "ssl_certificate " + p.CertPath + ";"})
			}
			if len(keys) > 0 {
				edits = append(edits, edit{start: keys[0].Start, end: keys[0].End, text: "ssl_certificate_key " + p.KeyPath + ";"})
				for _, extra := range keys[1:] {
					ls, le := lineExpand(content, extra.Start, extra.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
			} else {
				pos := insertAfterListensAndNames(sa.d)
				edits = append(edits, edit{start: pos, end: pos, text: "\n" + indent + "ssl_certificate_key " + p.KeyPath + ";"})
			}
			// Ensure an SSL listen exists; if none, add ssl to first non-80 listen.
			if !sa.block.HasSSLListen {
				for _, c := range sa.inner {
					if c.Name == "listen" && len(c.Args) > 0 {
						_, port, _ := listenParts(c.Args)
						if port != 80 {
							edits = append(edits, edit{start: c.Start, end: c.End, text: "listen " + strings.Join(listenWithSSL(c.Args), " ") + ";"})
							break
						}
					}
				}
			}
		}
	}
	out := applyEdits(content, edits)
	// Apply force-HTTPS toggle as a separate pass (parse fresh AST).
	out2, err := SetForceHTTPSConfig(out, p.ForceHTTPS)
	if err != nil {
		return "", err
	}
	return out2, nil
}

/* ------------------------------ SetForceHTTPSConfig ------------------------------ */

// SetForceHTTPSConfig enables or disables forced HTTPS redirects on all
// SSL-enabled server blocks of a site config.
func SetForceHTTPSConfig(content string, enabled bool) (string, error) {
	asts := parseServerASTs(content)
	if len(asts) == 0 {
		return "", fmt.Errorf("站点配置中未找到 server 块")
	}
	edits := []edit{}
	anySSL := false
	for _, sa := range asts {
		if !sa.hasSSL {
			continue
		}
		anySSL = true
		indent := "    "
		if len(sa.inner) > 0 {
			if ind := lineIndent(content, sa.inner[0].Start); ind != "" && len(ind) <= 24 {
				indent = ind
			}
		}
		has80 := sa.hasPort(80)
		// Locate existing force-HTTPS elements.
		var existingIfs []*Directive
		for _, c := range sa.inner {
			if c.Name == "if" && isSchemeHTTPSIf(c) {
				existingIfs = append(existingIfs, c)
			}
		}
		var e497 []*Directive
		for _, c := range sa.inner {
			if c.Name == "error_page" && len(c.Args) >= 2 && c.Args[0] == "497" {
				e497 = append(e497, c)
			}
		}
		var redirectReturns []*Directive
		if has80 && !sa.hasPort(443) {
			// SSL-only off-80? Not applicable.
		}
		for _, c := range sa.inner {
			if c.Name == "return" && isHTTPSRedirectReturn(c.Args) && len(sa.inner) == 1 {
				redirectReturns = append(redirectReturns, c)
			}
		}
		_ = redirectReturns
		if enabled {
			if has80 {
				// Use "if ($scheme != https)" inside the block.
				if len(existingIfs) == 0 {
					pos := insertAfterListensAndNames(sa.d)
					edits = append(edits, edit{start: pos, end: pos, text: "\n" + indent + forceHTTPSIf})
				}
				// Remove 497 redirect if present (81-style blocks don't need it).
				for _, c := range e497 {
					ls, le := lineExpand(content, c.Start, c.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
			} else {
				// SSL-only port: error_page 497 =301.
				port := 0
				for _, p := range sa.ports {
					if p != 80 {
						port = p
						break
					}
				}
				want := forceHTTPS497(port)
				if len(e497) > 0 {
					cur := strings.TrimSpace(content[e497[0].Start:e497[0].End])
					if cur != want {
						edits = append(edits, edit{start: e497[0].Start, end: e497[0].End, text: want})
					}
					for _, extra := range e497[1:] {
						ls, le := lineExpand(content, extra.Start, extra.End)
						edits = append(edits, edit{start: ls, end: le, text: ""})
					}
				} else {
					pos := insertAfterListensAndNames(sa.d)
					edits = append(edits, edit{start: pos, end: pos, text: "\n" + indent + want})
				}
				// remove scheme ifs if any
				for _, c := range existingIfs {
					ls, le := lineExpand(content, c.Start, c.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
			}
		} else {
			// Disable forced redirects.
			if has80 {
				for _, c := range existingIfs {
					ls, le := lineExpand(content, c.Start, c.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
				for _, c := range e497 {
					if strings.Contains(content[c.Start:c.End], "=301") {
						ls, le := lineExpand(content, c.Start, c.End)
						edits = append(edits, edit{start: ls, end: le, text: ""})
					}
				}
			} else {
				// SSL-only port: keep plain HTTP reachable with 200 fallback.
				if len(e497) > 0 {
					cur := strings.TrimSpace(content[e497[0].Start:e497[0].End])
					if cur != plainFallback497 {
						edits = append(edits, edit{start: e497[0].Start, end: e497[0].End, text: plainFallback497})
					}
					for _, extra := range e497[1:] {
						ls, le := lineExpand(content, extra.Start, extra.End)
						edits = append(edits, edit{start: ls, end: le, text: ""})
					}
				} else {
					pos := insertAfterListensAndNames(sa.d)
					edits = append(edits, edit{start: pos, end: pos, text: "\n" + indent + plainFallback497})
				}
				for _, c := range existingIfs {
					ls, le := lineExpand(content, c.Start, c.End)
					edits = append(edits, edit{start: ls, end: le, text: ""})
				}
			}
		}
	}
	if !anySSL {
		return "", fmt.Errorf("站点尚未启用 SSL，请先申请或上传证书")
	}
	return applyEdits(content, edits), nil
}

/* ------------------------------ RemoveSSLConfig ------------------------------ */

// RemoveSSLConfig strips SSL directives from a site config: certificate paths,
// TLS directives, force-HTTPS redirects, and listen ... ssl flags / added 443
// listens.
func RemoveSSLConfig(content string) (string, error) {
	asts := parseServerASTs(content)
	if len(asts) == 0 {
		return "", fmt.Errorf("站点配置中未找到 server 块")
	}
	edits := []edit{}
	for _, sa := range asts {
		if !sa.hasSSL {
			continue
		}
		// Determine whether this block has an explicit port 80 listen.
		has80 := sa.hasPort(80)
		// Remove SSL-related directives.
		for _, c := range sa.inner {
			remove := false
			switch c.Name {
			case "ssl_certificate", "ssl_certificate_key", "ssl_protocols", "ssl_ciphers", "ssl_session_cache", "ssl_session_timeout", "ssl_prefer_server_ciphers", "ssl_dhparam", "ssl_trusted_certificate", "ssl_stapling", "ssl_stapling_verify":
				remove = true
			case "if":
				if isSchemeHTTPSIf(c) {
					remove = true
				}
			case "error_page":
				if len(c.Args) >= 2 && c.Args[0] == "497" {
					remove = true
				}
			case "listen":
				if len(c.Args) == 0 {
					continue
				}
				addr, port, _ := listenParts(c.Args)
				if port == 443 && listenHasSSLArgs(c.Args) && has80 {
					// Added 443 listen for an 80 site: remove.
					remove = true
					_ = addr
				} else if listenHasSSLArgs(c.Args) && port > 0 && port != 80 && port != 443 {
					// Non-80 listen: strip ssl flag.
					newArgs := listenWithoutSSL(c.Args)
					edits = append(edits, edit{start: c.Start, end: c.End, text: "listen " + strings.Join(newArgs, " ") + ";"})
				} else if port == 443 && listenHasSSLArgs(c.Args) && !has80 {
					// Site only listened on 443; nothing sensible to fall back to,
					// leave the listen but ssl flag removed would yield a plain
					// 443 listener block; keep listen ssl removed? Remove the listen.
					remove = true
				}
			}
			if remove {
				ls, le := lineExpand(content, c.Start, c.End)
				edits = append(edits, edit{start: ls, end: le, text: ""})
			}
		}
	}
	if len(edits) == 0 {
		return content, nil
	}
	out := applyEdits(content, edits)
	// Clean up blank-line runs left by removals (cosmetic, max 2 newlines).
	out = collapseBlankLines(out)
	return out, nil
}

func collapseBlankLines(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	blank := 0
	for _, l := range lines {
		if strings.TrimSpace(l) == "" {
			blank++
			if blank > 1 {
				continue
			}
		} else {
			blank = 0
		}
		out = append(out, l)
	}
	return strings.Join(out, "\n")
}

/* ------------------------------ analysis ------------------------------ */

// SiteSSLSnapshot is the parsed SSL state of one site.
type SiteSSLSnapshot struct {
	SSLEnabled  bool
	CertPath    string
	KeyPath     string
	ForceHTTPS  bool
	Domains     []string
	Webroot     string
	ListenPorts []int
}

// AnalyzeSite extracts SSL state, domains and webroot from a site config.
func AnalyzeSite(content string) SiteSSLSnapshot {
	p := ParseConfig(content)
	snap := SiteSSLSnapshot{Domains: []string{}, ListenPorts: []int{}}
	for _, sb := range p.Servers {
		if sb.CertPath != "" || sb.HasSSLListen {
			snap.SSLEnabled = true
			if snap.CertPath == "" && sb.CertPath != "" {
				snap.CertPath = sb.CertPath
			}
			if snap.KeyPath == "" && sb.KeyPath != "" {
				snap.KeyPath = sb.KeyPath
			}
		}
		if sb.ForceHTTPS {
			snap.ForceHTTPS = true
		}
		for _, n := range sb.ServerNames {
			snap.Domains = appendUniqueStr(snap.Domains, n)
		}
		if snap.Webroot == "" {
			for _, r := range sb.Roots {
				if r != "" {
					snap.Webroot = r
					break
				}
			}
		}
		for _, pt := range sb.ListenPorts {
			snap.ListenPorts = appendUniqueInt(snap.ListenPorts, pt)
		}
	}
	if snap.SSLEnabled && snap.CertPath == "" {
		// SSL listen without ssl_certificate (invalid config) — still enabled.
	}
	if snap.KeyPath == "" && snap.CertPath != "" {
		// Best-effort sibling key path.
		snap.KeyPath = ""
	}
	return snap
}
