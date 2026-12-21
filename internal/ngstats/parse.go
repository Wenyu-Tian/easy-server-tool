// Package ngstats implements the built-in "nginx-stats" plugin: Nginx access
// log analytics (PV/UV, status distribution, top paths/referers/UA/IPs, traffic
// trend, error log summary) over SSH. Log samples are tailed from the target
// host (with line/byte caps) and parsed/aggregated in the Go service.
package ngstats

import (
	"net"
	"strconv"
	"strings"
	"time"
)

// AccessEntry is one parsed access_log record.
type AccessEntry struct {
	IP           string
	Time         time.Time
	Method       string
	Path         string // normalized path (query string stripped)
	RawRequest   string
	Status       int
	Bytes        int64
	Referer      string
	UserAgent    string
	Host         string
	Bot          bool
	UALabel      string // Chrome / Firefox / Safari / Edge / Opera / IE / Bot / curl / ...
	IsBrowser    bool
	IsBotOrAgent bool // bot, crawler, probe, curl/wget, kube-probe etc.
}

var accessTimeLayout = "02/Jan/2006:15:04:05 -0700"

// ParseAccessLine parses one Nginx combined-format access log line, including
// the common optional trailing "$host" (or other quoted) fields:
//
//	$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent" ["$host"]
//
// It tolerates IPv6 addresses, escaped quotes/backslashes inside quoted fields
// and extra trailing fields. Malformed lines return ok=false.
func ParseAccessLine(line string) (AccessEntry, bool) {
	var e AccessEntry
	line = strings.TrimRight(line, "\r")
	line = strings.TrimSpace(line)
	if line == "" || strings.HasPrefix(line, "#") {
		return e, false
	}
	n := len(line)
	pos := 0
	// 1. remote_addr
	start := pos
	for pos < n && line[pos] != ' ' && line[pos] != '\t' {
		pos++
	}
	ip := line[start:pos]
	if ip == "" || strings.ContainsAny(ip, "\"[]") {
		return e, false
	}
	e.IP = ip
	// 2. ident + remote_user (two tokens before '[')
	if !skipFields(line, &pos, 2) {
		return e, false
	}
	// 3. [time_local]
	for pos < n && (line[pos] == ' ' || line[pos] == '\t') {
		pos++
	}
	if pos >= n || line[pos] != '[' {
		return e, false
	}
	pos++
	end := strings.IndexByte(line[pos:], ']')
	if end < 0 {
		return e, false
	}
	tsRaw := line[pos : pos+end]
	pos += end + 1
	ts, err := time.Parse(accessTimeLayout, tsRaw)
	if err != nil {
		return e, false
	}
	e.Time = ts
	// 4. "request"
	if !skipSpaces(line, &pos) {
		return e, false
	}
	req, ok := readQuoted(line, &pos)
	if !ok {
		return e, false
	}
	e.RawRequest = req
	e.Method, e.Path = parseRequest(req)
	// 5. status
	if !skipSpaces(line, &pos) {
		return e, false
	}
	tok, ok := readToken(line, &pos)
	if !ok {
		return e, false
	}
	status, err := strconv.Atoi(tok)
	if err != nil || status < 0 || status > 999 {
		return e, false
	}
	e.Status = status
	// 6. body_bytes_sent
	if !skipSpaces(line, &pos) {
		return e, false
	}
	tok, ok = readToken(line, &pos)
	if !ok {
		return e, false
	}
	if tok != "-" {
		b, err := strconv.ParseInt(tok, 10, 64)
		if err != nil || b < 0 {
			return e, false
		}
		e.Bytes = b
	}
	// 7. "referer" (optional)
	if skipSpaces(line, &pos) && pos < n {
		if line[pos] == '"' {
			if ref, ok2 := readQuoted(line, &pos); ok2 {
				e.Referer = ref
			} else {
				return e, false
			}
		} else if t, ok2 := readToken(line, &pos); ok2 {
			e.Referer = t
		}
	}
	// 8. "user_agent" (optional)
	if skipSpaces(line, &pos) && pos < n {
		if line[pos] == '"' {
			if ua, ok2 := readQuoted(line, &pos); ok2 {
				e.UserAgent = ua
			} else {
				return e, false
			}
		} else if t, ok2 := readToken(line, &pos); ok2 {
			e.UserAgent = t
		}
	}
	// 9. optional trailing fields (e.g. "$host" or request time); we pick the
	// first quoted token as host if present.
	if skipSpaces(line, &pos) && pos < n {
		if line[pos] == '"' {
			if h, ok2 := readQuoted(line, &pos); ok2 {
				e.Host = h
			}
		} else if t, ok2 := readToken(line, &pos); ok2 {
			e.Host = t
		}
	}
	if e.Referer == "" {
		e.Referer = "-"
	}
	e.UALabel, e.IsBotOrAgent, e.IsBrowser = ClassifyUA(e.UserAgent)
	e.Bot = e.IsBotOrAgent
	return e, true
}

func skipSpaces(s string, pos *int) bool {
	n := len(s)
	for *pos < n && (s[*pos] == ' ' || s[*pos] == '\t') {
		*pos++
	}
	return *pos < n
}

// skipFields skips count whitespace-separated tokens (quoted tokens count as
// one). Returns false if the line ends before all tokens are consumed.
func skipFields(s string, pos *int, count int) bool {
	for i := 0; i < count; i++ {
		if !skipSpaces(s, pos) {
			return false
		}
		if s[*pos] == '"' {
			if _, ok := readQuoted(s, pos); !ok {
				return false
			}
			continue
		}
		if _, ok := readToken(s, pos); !ok {
			return false
		}
	}
	return true
}

func readToken(s string, pos *int) (string, bool) {
	start := *pos
	n := len(s)
	for *pos < n && s[*pos] != ' ' && s[*pos] != '\t' {
		*pos++
	}
	if *pos == start {
		return "", false
	}
	return s[start:*pos], true
}

// readQuoted reads a double-quoted string starting at *pos, honoring
// backslash escapes (\" and \\, plus \xNN hex escapes written by nginx).
func readQuoted(s string, pos *int) (string, bool) {
	n := len(s)
	if *pos >= n || s[*pos] != '"' {
		return "", false
	}
	*pos++
	var b strings.Builder
	for *pos < n {
		c := s[*pos]
		if c == '"' {
			*pos++
			return b.String(), true
		}
		if c == '\\' && *pos+1 < n {
			next := s[*pos+1]
			if next == 'x' && *pos+3 < n {
				if v, err := strconv.ParseUint(s[*pos+2:*pos+4], 16, 8); err == nil {
					b.WriteByte(byte(v))
					*pos += 4
					continue
				}
			}
			b.WriteByte(next)
			*pos += 2
			continue
		}
		b.WriteByte(c)
		*pos++
	}
	return "", false
}

// parseRequest splits an HTTP request line into method and normalized path.
// The request may contain spaces inside the path and is often "-" for
// malformed requests.
func parseRequest(req string) (method, path string) {
	req = strings.TrimSpace(req)
	if req == "" || req == "-" {
		return "-", "-"
	}
	fields := strings.Fields(req)
	if len(fields) == 1 {
		if strings.HasPrefix(fields[0], "/") {
			return "-", NormalizePath(fields[0])
		}
		return fields[0], "-"
	}
	method = fields[0]
	rest := fields[1:]
	if len(rest) > 1 && strings.HasPrefix(rest[len(rest)-1], "HTTP/") {
		rest = rest[:len(rest)-1]
	}
	rawPath := strings.Join(rest, " ")
	// nginx may log the full absolute URI for proxy requests.
	lower := strings.ToLower(rawPath)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		if idx := strings.Index(rawPath, "://"); idx >= 0 {
			after := rawPath[idx+3:]
			if slash := strings.IndexByte(after, '/'); slash >= 0 {
				rawPath = after[slash:]
			} else {
				rawPath = "/"
			}
		}
	}
	return method, NormalizePath(rawPath)
}

// NormalizePath strips the query string/fragment and keeps the path component.
// Empty paths become "/".
func NormalizePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return "/"
	}
	if i := strings.IndexAny(p, "?#"); i >= 0 {
		p = p[:i]
	}
	if p == "" {
		return "/"
	}
	if len(p) > 1024 {
		p = p[:1024]
	}
	return p
}

/* ------------------------------ UA classification ------------------------------ */

// IsBotUA reports whether the User-Agent looks like a bot, crawler, monitoring
// probe or command-line HTTP client (curl/wget/python-requests...).
func IsBotUA(ua string) bool {
	_, bot, _ := ClassifyUA(ua)
	return bot
}

// ClassifyUA returns a display label (Chrome/Firefox/Safari/Edge/Opera/IE/Bot/
// curl/...), whether the UA is a bot/automation client, and whether it is a
// real browser UA (used by the source=web filter).
func ClassifyUA(ua string) (label string, isBotOrAgent bool, isBrowser bool) {
	raw := strings.TrimSpace(ua)
	if raw == "" || raw == "-" {
		return "Unknown", false, false
	}
	l := strings.ToLower(raw)
	// "cubot" is a phone brand, not a bot.
	l = strings.ReplaceAll(l, "cubot", "phone")
	for _, p := range botPatterns {
		if strings.Contains(l, p) {
			// Real browsers sometimes carry "bot" only in rare tokens; all
			// patterns below are specific enough.
			switch {
			case strings.Contains(l, "curl/"):
				return "curl", true, false
			case strings.Contains(l, "wget/"):
				return "Wget", true, false
			case strings.Contains(l, "python"):
				return "Python", true, false
			case strings.Contains(l, "go-http-client"):
				return "Go", true, false
			case strings.Contains(l, "okhttp"):
				return "OkHttp", true, false
			case strings.Contains(l, "java/"):
				return "Java", true, false
			}
			return "Bot", true, false
		}
	}
	switch {
	case strings.Contains(l, "edg/") || strings.Contains(l, "edge/"):
		return "Edge", false, true
	case strings.Contains(l, "opr/") || strings.Contains(l, "opera"):
		return "Opera", false, true
	case strings.Contains(l, "chrome/") || strings.Contains(l, "crios/"):
		return "Chrome", false, true
	case strings.Contains(l, "firefox/") || strings.Contains(l, "fxios/"):
		return "Firefox", false, true
	case strings.Contains(l, "safari/"):
		return "Safari", false, true
	case strings.Contains(l, "msie ") || strings.Contains(l, "trident/"):
		return "IE", false, true
	case strings.Contains(l, "node") || strings.Contains(l, "undici"):
		return "Node", true, false
	}
	return "Other", false, false
}

var botPatterns = []string{
	"bot", "crawler", "spider", "slurp", "crawl", "archiver",
	"facebookexternalhit", "embedly", "quora link preview", "pinterest",
	"w3c_validator", "redditbot", "applebot", "kube-probe", "kubelet",
	"curl/", "wget/", "python-requests", "python-urllib", "aiohttp",
	"go-http-client", "okhttp", "java/", "apache-httpclient", "libwww",
	"scrapy", "headlesschrome", "phantomjs", "postmanruntime", "insomnia",
	"node-fetch", "undici", "httpx", "axios/", "lighthouse", "pagespeed",
	"gtmetrix", "uptime", "check_http", "nagios", "zabbix", "prometheus",
	"blackbox", "pingdom", "newrelic", "datadog", "elb-healthchecker",
	"googlehc", "consul", "healthcheck", "node",
}

/* ------------------------------ IP helpers ------------------------------ */

// IsPrivateIP reports whether ip is a loopback/private/link-local address.
func IsPrivateIP(ip string) bool {
	parsed := net.ParseIP(strings.Trim(ip, "[]"))
	if parsed == nil {
		return false
	}
	if parsed.IsLoopback() || parsed.IsPrivate() || parsed.IsLinkLocalUnicast() || parsed.IsLinkLocalMulticast() || parsed.IsUnspecified() {
		return true
	}
	if v4 := parsed.To4(); v4 != nil && v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
		return true // CGNAT 100.64.0.0/10
	}
	return false
}
