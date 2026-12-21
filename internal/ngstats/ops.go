package ngstats

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner ------------------------------ */

// Runner executes a shell command on the target host and returns its exit
// code and captured output. Abstracted so unit tests can inject a fake.
type Runner interface {
	Run(command string, timeout time.Duration, maxBytes int) (sshpkg.ExecResult, error)
}

type sshRunner struct {
	conn *sshpkg.Conn
}

func (r *sshRunner) Run(command string, timeout time.Duration, maxBytes int) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if maxBytes <= 0 {
		maxBytes = 4 << 20
	}
	return r.conn.Exec(command, timeout, maxBytes)
}

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error carrying an HTTP status and Chinese message.
type OpError struct {
	Status int
	Msg    string
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ config ------------------------------ */

// Settings holds tunables resolved from the environment.
type Settings struct {
	MaxLines   int
	MaxBytes   int
	CacheTTL   time.Duration
	MaxLogFile int // maximum number of log files to read per request
}

// SettingsFromEnv reads NEBULA_NGSTATS_* environment variables with defaults.
func SettingsFromEnv() Settings {
	s := Settings{
		MaxLines:   100000,
		MaxBytes:   32 << 20,
		CacheTTL:   10 * time.Second,
		MaxLogFile: 16,
	}
	if v := strings.TrimSpace(os.Getenv("NEBULA_NGSTATS_MAX_LINES")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			s.MaxLines = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("NEBULA_NGSTATS_MAX_BYTES")); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			s.MaxBytes = int(n)
		}
	}
	if v := strings.TrimSpace(os.Getenv("NEBULA_NGSTATS_CACHE_TTL")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			s.CacheTTL = time.Duration(n) * time.Second
		}
	}
	return s
}

/* ------------------------------ remote scripts ------------------------------ */

const shSudoPrologue = `if [ "$(id -u)" = "0" ]; then SUDO=''; elif sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
`

// b64Pipe emits `gzip -c | base64 | tr -d '\n'` when gzip exists, else plain
// base64; the marker NEBULA_ENC tells the server which decoder to use.
const shEncodeTail = `if command -v gzip >/dev/null 2>&1; then echo 'NEBULA_ENC=gzip'; gzip -c | base64 | tr -d '\n'; else echo 'NEBULA_ENC=plain'; base64 | tr -d '\n'; fi`

// buildDiscoverScript dumps the full nginx configuration (via `nginx -T`,
// falling back to reading nginx.conf + sites-enabled + conf.d directly).
func buildDiscoverScript() string {
	return shSudoPrologue + `echo 'NEBULA_DISCOVER_BEGIN'
DUMP=''
if command -v nginx >/dev/null 2>&1; then
  DUMP=$($SUDO nginx -T 2>/dev/null) || DUMP=''
fi
if [ -n "$DUMP" ] && printf '%s\n' "$DUMP" | grep -q '^# configuration file '; then
  echo 'NEBULA_MODE=T'
  printf '%s\n' "$DUMP" | ` + shEncodeTail + `
  echo
  echo 'NEBULA_DISCOVER_END'
  exit 0
fi
echo 'NEBULA_MODE=files'
emit_file() {
  f="$1"; [ -f "$f" ] || return 0
  printf '\n# configuration file %s:\n' "$f"
  $SUDO cat -- "$f" 2>/dev/null
}
{
  emit_file /etc/nginx/nginx.conf
  for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
    [ -f "$f" ] && emit_file "$f"
  done
} | ` + shEncodeTail + `
echo
echo 'NEBULA_DISCOVER_END'
`
}

// extractSample returns the decoded sample payload between begin/end markers.
// Marker lines (NEBULA_ENC=...) inside the section are stripped before base64
// decoding; the encoding marker is read from the full output.
func extractSample(stdout, begin, end string) ([]byte, error) {
	section := sectionBetween(stdout, begin, end)
	enc := markerValue(stdout, "NEBULA_ENC")
	var b strings.Builder
	for _, ln := range strings.Split(section, "\n") {
		t := strings.TrimSpace(ln)
		if t == "" || strings.HasPrefix(t, "NEBULA_") {
			continue
		}
		b.WriteString(t)
	}
	return decodeSample(b.String(), enc)
}

// ParseDiscoverOutput decodes the output of buildDiscoverScript into ConfigFiles.
func ParseDiscoverOutput(stdout string) (ConfigFiles, error) {
	raw, err := extractSample(stdout, "NEBULA_DISCOVER_BEGIN", "NEBULA_DISCOVER_END")
	if err != nil {
		return ConfigFiles{}, err
	}
	if len(raw) > 4<<20 {
		raw = raw[:4<<20]
	}
	cfg := ConfigFiles{Files: map[string]string{}}
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	const prefix = "# configuration file "
	curPath := ""
	var cur strings.Builder
	flush := func() {
		if curPath == "" {
			return
		}
		content := cur.String()
		if curPath == defaultNginxConf || strings.HasSuffix(curPath, "/nginx.conf") {
			if cfg.Main == "" {
				cfg.Main = content
			}
		}
		if _, exists := cfg.Files[curPath]; !exists {
			cfg.Files[curPath] = content
		}
		cur.Reset()
	}
	for _, ln := range lines {
		if strings.HasPrefix(ln, prefix) && strings.HasSuffix(ln, ":") {
			maybe := strings.TrimSuffix(strings.TrimPrefix(ln, prefix), ":")
			if strings.HasPrefix(maybe, "/") {
				flush()
				curPath = maybe
				continue
			}
		}
		if curPath != "" {
			cur.WriteString(ln)
			cur.WriteByte('\n')
		}
	}
	flush()
	return cfg, nil
}

// buildStatScript stats the given (already validated) paths and reports size
// or "missing". Paths are single-quoted via ShellQuote.
func buildStatScript(paths []string) string {
	var b strings.Builder
	b.WriteString(shSudoPrologue)
	for _, p := range paths {
		q := ShellQuote(p)
		fmt.Fprintf(&b, "P=%s\n", q)
		b.WriteString(`if [ -f "$P" ]; then SZ=$($SUDO stat -c '%s' -- "$P" 2>/dev/null || echo 0); echo "NEBULA_STAT|$(printf '%s' "$P" | base64 | tr -d '\n')|$SZ"; else echo "NEBULA_STAT|$(printf '%s' "$P" | base64 | tr -d '\n')|missing"; fi
`)
	}
	return b.String()
}

// buildReadSampleScript tails at most maxLines+1 lines and at most maxBytes+1
// bytes (keeping the newest data) from path, compressed+base64 encoded.
func buildReadSampleScript(path string, maxLines, maxBytes int) string {
	if maxLines <= 0 {
		maxLines = 100000
	}
	if maxBytes <= 0 {
		maxBytes = 32 << 20
	}
	q := ShellQuote(path)
	return shSudoPrologue + fmt.Sprintf(`P=%s
if ! $SUDO test -f "$P"; then echo 'NEBULA_MISSING'; exit 0; fi
if ! $SUDO test -r "$P"; then echo 'NEBULA_NO_PERM'; exit 96; fi
echo 'NEBULA_READ_BEGIN'
$SUDO tail -n %d -- "$P" 2>/dev/null | tail -c %d | %s
echo
echo 'NEBULA_READ_END'
`, q, maxLines+1, maxBytes+1, shEncodeTail)
}

/* ------------------------------ section/marker helpers ------------------------------ */

func sectionBetween(s, begin, end string) string {
	if begin != "" {
		i := strings.Index(s, begin)
		if i < 0 {
			return ""
		}
		s = s[i+len(begin):]
	}
	if end != "" {
		j := strings.Index(s, end)
		if j < 0 {
			return ""
		}
		s = s[:j]
	}
	return s
}

func markerValue(s, key string) string {
	prefix := key + "="
	for _, ln := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(ln, prefix) {
			return strings.TrimSpace(strings.TrimPrefix(ln, prefix))
		}
	}
	return ""
}

// decodeSample decodes base64 (optionally gzip-compressed) sample body.
func decodeSample(body, enc string) ([]byte, error) {
	clean := strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == ' ' || r == '\t' {
			return -1
		}
		return r
	}, body)
	if clean == "" {
		return nil, nil
	}
	raw, err := base64.StdEncoding.DecodeString(clean)
	if err != nil {
		return nil, fmt.Errorf("样本数据解码失败：%v", err)
	}
	if enc == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, fmt.Errorf("样本解压失败：%v", err)
		}
		defer zr.Close()
		out, err := io.ReadAll(zr)
		if err != nil {
			return nil, fmt.Errorf("样本解压失败：%v", err)
		}
		return out, nil
	}
	return raw, nil
}

// ShellQuote wraps s in single quotes for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func execChecked(r Runner, cmd string, timeout time.Duration, maxBytes int) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	res, err := r.Run(cmd, timeout, maxBytes)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	return res, nil
}

/* ------------------------------ discovery ------------------------------ */

// LogFileInfo describes one discovered log file.
type LogFileInfo struct {
	Path      string   `json:"path"`
	SizeBytes int64    `json:"sizeBytes"`
	Sites     []string `json:"sites,omitempty"`
	Missing   bool     `json:"missing,omitempty"`
}

// SourcesResult is the response of GET /logs/sources.
type SourcesResult struct {
	AccessLogs []LogFileInfo `json:"accessLogs"`
	ErrorLogs  []LogFileInfo `json:"errorLogs"`
	Available  bool          `json:"available"`
	Notices    []string      `json:"notices"`
}

// DiscoverLogs reads the nginx configuration over SSH, resolves access_log /
// error_log paths, and stats each candidate file.
func DiscoverLogs(r Runner) (*SourcesResult, *ConfigFiles, error) {
	res, err := execChecked(r, buildDiscoverScript(), 30*time.Second, 16<<20)
	if err != nil {
		return nil, nil, err
	}
	cfg := ConfigFiles{Files: map[string]string{}}
	if res.Code == 0 {
		if parsed, perr := ParseDiscoverOutput(res.Stdout); perr == nil {
			cfg = parsed
		}
	}
	accessDirs, errDirs := ResolveLogsFromFiles(cfg)
	// Stat all discovered files in one round trip.
	var paths []string
	seen := map[string]bool{}
	for _, d := range accessDirs {
		if !seen[d.Path] {
			seen[d.Path] = true
			paths = append(paths, d.Path)
		}
	}
	for _, d := range errDirs {
		if !seen[d.Path] {
			seen[d.Path] = true
			paths = append(paths, d.Path)
		}
	}
	sizes := map[string]string{}
	if len(paths) > 0 {
		sres, serr := execChecked(r, buildStatScript(paths), 20*time.Second, 1<<20)
		if serr != nil {
			return nil, nil, serr
		}
		for _, ln := range strings.Split(sres.Stdout, "\n") {
			if !strings.HasPrefix(ln, "NEBULA_STAT|") {
				continue
			}
			parts := strings.SplitN(strings.TrimSpace(ln), "|", 3)
			if len(parts) != 3 {
				continue
			}
			rawPath, derr := base64.StdEncoding.DecodeString(parts[1])
			if derr != nil {
				continue
			}
			sizes[string(rawPath)] = parts[2]
		}
	}
	out := &SourcesResult{AccessLogs: []LogFileInfo{}, ErrorLogs: []LogFileInfo{}, Notices: []string{}}
	for _, d := range accessDirs {
		info := LogFileInfo{Path: d.Path, Sites: d.Sites}
		raw, ok := sizes[d.Path]
		switch {
		case !ok || raw == "missing":
			info.Missing = true
		default:
			if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
				info.SizeBytes = n
			}
		}
		if !info.Missing {
			out.Available = true
		}
		out.AccessLogs = append(out.AccessLogs, info)
	}
	for _, d := range errDirs {
		info := LogFileInfo{Path: d.Path, Sites: d.Sites}
		raw, ok := sizes[d.Path]
		switch {
		case !ok || raw == "missing":
			info.Missing = true
		default:
			if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
				info.SizeBytes = n
			}
		}
		out.ErrorLogs = append(out.ErrorLogs, info)
	}
	if !out.Available {
		out.Notices = append(out.Notices, "未找到可读取的 Nginx 访问日志文件（请确认 Nginx 已运行并产生访问日志）。")
	}
	return out, &cfg, nil
}

/* ------------------------------ sample reading ------------------------------ */

// SampleResult is the parsed content read from one access log file.
type SampleResult struct {
	Path      string
	Entries   []AccessEntry
	Skipped   int
	Truncated bool
	Notice    string
	Missing   bool
	SizeBytes int64
}

// ReadAccessSample reads and parses the tail of one access log file.
func ReadAccessSample(r Runner, path string, maxLines, maxBytes int) (*SampleResult, error) {
	out := &SampleResult{Path: path}
	res, err := execChecked(r, buildReadSampleScript(path, maxLines, maxBytes), 45*time.Second, 64<<20)
	if err != nil {
		return nil, err
	}
	if strings.Contains(res.Stdout, "NEBULA_MISSING") {
		out.Missing = true
		return out, nil
	}
	if res.Code == 96 || strings.Contains(res.Stdout, "NEBULA_NO_PERM") {
		return nil, &OpError{Status: 403, Msg: "没有权限读取日志文件：" + path + "（需要 sudo -n 权限）"}
	}
	if res.Code != 0 && !strings.Contains(res.Stdout, "NEBULA_READ_BEGIN") {
		msg := strings.TrimSpace(res.Stderr + res.Stdout)
		if msg == "" {
			msg = "读取日志失败（退出码非 0）"
		}
		return nil, &OpError{Status: 502, Msg: "读取访问日志失败：" + msg}
	}
	raw, derr := extractSample(res.Stdout, "NEBULA_READ_BEGIN", "NEBULA_READ_END")
	if derr != nil {
		return nil, &OpError{Status: 502, Msg: derr.Error()}
	}
	truncated := false
	if len(raw) > maxBytes {
		truncated = true
		raw = raw[len(raw)-maxBytes:]
		// Drop the partial first line.
		if idx := bytes.IndexByte(raw, '\n'); idx >= 0 {
			raw = raw[idx+1:]
		} else {
			raw = nil
		}
	}
	if bytes.HasPrefix(raw, []byte("\n")) || bytes.HasPrefix(raw, []byte("\r\n")) {
		// Leading newline only: harmless for parsing.
	}
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	// Trailing empty line from final newline.
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > maxLines {
		truncated = true
		lines = lines[len(lines)-maxLines:]
	}
	out.Truncated = truncated
	if truncated {
		out.Notice = fmt.Sprintf("样本仅包含 %s 最近 %d 行（最多 %d MB），更早的日志未参与统计。", path, maxLines, maxBytes/(1<<20))
	}
	entries := make([]AccessEntry, 0, len(lines))
	skipped := 0
	for _, ln := range lines {
		if strings.TrimSpace(ln) == "" {
			continue
		}
		e, ok := ParseAccessLine(ln)
		if !ok {
			skipped++
			continue
		}
		entries = append(entries, e)
	}
	out.Entries = entries
	out.Skipped = skipped
	return out, nil
}

// ReadErrorSample tails raw error log lines from the host.
func ReadErrorSample(r Runner, path string, maxLines, maxBytes int) (lines []string, truncated bool, missing bool, err error) {
	res, err := execChecked(r, buildReadSampleScript(path, maxLines, maxBytes), 45*time.Second, 32<<20)
	if err != nil {
		return nil, false, false, err
	}
	if strings.Contains(res.Stdout, "NEBULA_MISSING") {
		return nil, false, true, nil
	}
	if res.Code == 96 || strings.Contains(res.Stdout, "NEBULA_NO_PERM") {
		return nil, false, false, &OpError{Status: 403, Msg: "没有权限读取错误日志：" + path + "（需要 sudo -n 权限）"}
	}
	raw, derr := extractSample(res.Stdout, "NEBULA_READ_BEGIN", "NEBULA_READ_END")
	if derr != nil {
		return nil, false, false, &OpError{Status: 502, Msg: derr.Error()}
	}
	if len(raw) > maxBytes {
		truncated = true
		raw = raw[len(raw)-maxBytes:]
		if idx := bytes.IndexByte(raw, '\n'); idx >= 0 {
			raw = raw[idx+1:]
		} else {
			raw = nil
		}
	}
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	all := strings.Split(text, "\n")
	if len(all) > 0 && all[len(all)-1] == "" {
		all = all[:len(all)-1]
	}
	if len(all) > maxLines {
		truncated = true
		all = all[len(all)-maxLines:]
	}
	return all, truncated, false, nil
}

/* ------------------------------ cache ------------------------------ */

type cacheEntry struct {
	expires time.Time
	val     any
}

// Cache is a tiny in-memory TTL cache.
type Cache struct {
	mu      sync.Mutex
	items   map[string]cacheEntry
	ttl     time.Duration
	maxSize int
}

// NewCache returns a cache with the given TTL.
func NewCache(ttl time.Duration) *Cache {
	return &Cache{items: map[string]cacheEntry{}, ttl: ttl, maxSize: 128}
}

func (c *Cache) Get(key string) (any, bool) {
	if c == nil || c.ttl <= 0 {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.items[key]
	if !ok {
		return nil, false
	}
	if time.Now().After(e.expires) {
		delete(c.items, key)
		return nil, false
	}
	return e.val, true
}

func (c *Cache) Set(key string, val any) {
	if c == nil || c.ttl <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.items) >= c.maxSize {
		// Evict expired first, else drop an arbitrary entry.
		now := time.Now()
		for k, e := range c.items {
			if now.After(e.expires) {
				delete(c.items, k)
			}
		}
		if len(c.items) >= c.maxSize {
			for k := range c.items {
				delete(c.items, k)
				break
			}
		}
	}
	c.items[key] = cacheEntry{expires: time.Now().Add(c.ttl), val: val}
}

// Clear drops all cached entries.
func (c *Cache) Clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = map[string]cacheEntry{}
}

/* ------------------------------ collection ------------------------------ */

// AccessCollection is the cached parsed sample for one host/site selection.
type AccessCollection struct {
	Sources    *SourcesResult
	Entries    []AccessEntry
	LinesSkip  int
	SourcePath []string
	Truncated  bool
	Notices    []string
	Available  bool
	Matched    []LogFileInfo
}

func selectAccessLogs(sources *SourcesResult, site, logFile string) ([]LogFileInfo, error) {
	if sources == nil {
		return nil, nil
	}
	if logFile != "" {
		var found *LogFileInfo
		for i := range sources.AccessLogs {
			if sources.AccessLogs[i].Path == logFile {
				found = &sources.AccessLogs[i]
				break
			}
		}
		if found == nil {
			return nil, errBad("非法日志路径：仅允许读取 Nginx 配置解析出的已知日志文件")
		}
		return []LogFileInfo{*found}, nil
	}
	if site != "" {
		// 1) exact path match
		for _, lf := range sources.AccessLogs {
			if lf.Path == site {
				return []LogFileInfo{lf}, nil
			}
		}
		// 2) match by site/config file name
		var matched []LogFileInfo
		for _, lf := range sources.AccessLogs {
			for _, s := range lf.Sites {
				base := s
				base = strings.TrimSuffix(base, ".conf")
				base = strings.TrimSuffix(base, ".disabled")
				if s == site || base == site {
					matched = append(matched, lf)
					break
				}
			}
		}
		if len(matched) == 0 {
			return nil, errBad("未知站点：" + site + "（不在 Nginx 配置解析出的日志来源中）")
		}
		return matched, nil
	}
	return sources.AccessLogs, nil
}

// CollectAccess discovers logs and reads/parses the tail of the selected
// access log files. Results are cached in cache keyed by hostID|site|logFile.
func CollectAccess(r Runner, cache *Cache, hostID, site, logFile string, settings Settings, refresh bool) (*AccessCollection, error) {
	key := "access|" + hostID + "|" + site + "|" + logFile
	if !refresh {
		if v, ok := cache.Get(key); ok {
			if col, ok2 := v.(*AccessCollection); ok2 {
				return col, nil
			}
		}
	}
	sources, _, err := DiscoverLogs(r)
	if err != nil {
		return nil, err
	}
	selected, err := selectAccessLogs(sources, site, logFile)
	if err != nil {
		return nil, err
	}
	col := &AccessCollection{Sources: sources, SourcePath: []string{}, Notices: []string{}}
	if len(selected) > settings.MaxLogFile {
		col.Notices = append(col.Notices, fmt.Sprintf("发现的访问日志文件过多，仅读取前 %d 个。", settings.MaxLogFile))
		selected = selected[:settings.MaxLogFile]
	}
	for _, lf := range selected {
		sample, serr := ReadAccessSample(r, lf.Path, settings.MaxLines, settings.MaxBytes)
		if serr != nil {
			return nil, serr
		}
		if sample.Missing {
			col.Notices = append(col.Notices, "日志文件不存在："+lf.Path)
			continue
		}
		col.SourcePath = append(col.SourcePath, lf.Path)
		col.Matched = append(col.Matched, lf)
		col.Entries = append(col.Entries, sample.Entries...)
		col.LinesSkip += sample.Skipped
		if sample.Truncated {
			col.Truncated = true
			if sample.Notice != "" {
				col.Notices = append(col.Notices, sample.Notice)
			}
		}
	}
	if len(col.SourcePath) == 0 {
		col.Notices = append(col.Notices, "未找到可读取的访问日志文件。")
	} else {
		col.Available = true
	}
	// Sort combined entries by time ascending (stable) so "all" spans work
	// even when multiple files are merged.
	sortEntriesByTime(col.Entries)
	cache.Set(key, col)
	return col, nil
}

func sortEntriesByTime(entries []AccessEntry) {
	// Insertion-like merge: sort.SliceStable is fine for <= 200k entries.
	if len(entries) < 2 {
		return
	}
	quickSortEntries(entries, 0, len(entries)-1)
}

func quickSortEntries(a []AccessEntry, lo, hi int) {
	for lo < hi {
		if hi-lo < 16 {
			for i := lo + 1; i <= hi; i++ {
				for j := i; j > lo && a[j].Time.Before(a[j-1].Time); j-- {
					a[j], a[j-1] = a[j-1], a[j]
				}
			}
			return
		}
		mid := lo + (hi-lo)/2
		pivot := a[mid].Time
		i, j := lo, hi
		for i <= j {
			for a[i].Time.Before(pivot) {
				i++
			}
			for a[j].Time.After(pivot) {
				j--
			}
			if i <= j {
				a[i], a[j] = a[j], a[i]
				i++
				j--
			}
		}
		if j-lo < hi-i {
			if lo < j {
				quickSortEntries(a, lo, j)
			}
			lo = i
		} else {
			if i < hi {
				quickSortEntries(a, i, hi)
			}
			hi = j
		}
	}
}

// ErrorCollection is the cached raw error log sample for a selection.
type ErrorCollection struct {
	Lines     []string
	Paths     []string
	Truncated bool
	Notices   []string
	Sources   *SourcesResult
}

// CollectErrors discovers logs and reads/parses the selected error log files.
func CollectErrors(r Runner, cache *Cache, hostID, site, logFile string, settings Settings, refresh bool) (*ErrorCollection, error) {
	key := "errors|" + hostID + "|" + site + "|" + logFile
	if !refresh {
		if v, ok := cache.Get(key); ok {
			if c, ok2 := v.(*ErrorCollection); ok2 {
				return c, nil
			}
		}
	}
	sources, _, err := DiscoverLogs(r)
	if err != nil {
		return nil, err
	}
	var selected []LogFileInfo
	if logFile != "" {
		found := false
		for _, lf := range sources.ErrorLogs {
			if lf.Path == logFile {
				found = true
				break
			}
		}
		if !found {
			return nil, errBad("非法日志路径：仅允许读取 Nginx 配置解析出的已知错误日志文件")
		}
		for _, lf := range sources.ErrorLogs {
			if lf.Path == logFile {
				selected = append(selected, lf)
			}
		}
	} else if site != "" && site != "all" {
		for _, lf := range sources.ErrorLogs {
			if lf.Path == site {
				selected = append(selected, lf)
				continue
			}
			for _, s := range lf.Sites {
				base := strings.TrimSuffix(strings.TrimSuffix(s, ".conf"), ".disabled")
				if s == site || base == site {
					selected = append(selected, lf)
					break
				}
			}
		}
		// Error logs are usually shared across configs; fall back to all when
		// the site has no dedicated error_log directive.
		if len(selected) == 0 {
			selected = sources.ErrorLogs
		}
	} else {
		selected = sources.ErrorLogs
	}
	c := &ErrorCollection{Paths: []string{}, Notices: []string{}, Sources: sources}
	seenPath := map[string]bool{}
	for _, lf := range selected {
		if seenPath[lf.Path] {
			continue
		}
		seenPath[lf.Path] = true
		lines, truncated, missing, rerr := ReadErrorSample(r, lf.Path, settings.MaxLines, settings.MaxBytes)
		if rerr != nil {
			return nil, rerr
		}
		if missing {
			c.Notices = append(c.Notices, "错误日志文件不存在："+lf.Path)
			continue
		}
		c.Paths = append(c.Paths, lf.Path)
		c.Lines = append(c.Lines, lines...)
		if truncated {
			c.Truncated = true
			c.Notices = append(c.Notices, fmt.Sprintf("错误日志样本仅包含 %s 最近 %d 行，更早的日志未参与统计。", lf.Path, settings.MaxLines))
		}
	}
	if len(c.Paths) == 0 {
		c.Notices = append(c.Notices, "未找到可读取的错误日志文件。")
	}
	cache.Set(key, c)
	return c, nil
}
