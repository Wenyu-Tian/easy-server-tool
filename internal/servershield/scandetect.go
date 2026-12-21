package servershield

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
)

/*
 * Scan detection ("扫描感知"): collect host log/connection evidence, run the
 * pure detectors and persist findings in ss_scans (kind='scan-detect') plus
 * ss_alerts, with optional automatic blocking.
 */

const (
	sdPortScanWindow   = 60 * time.Second
	sdPortScanMinPorts = 15
	sdProbeWindow      = 10 * time.Minute
	sdProbeMinBlocks   = 100
	sdSynScanMin       = 20
	sdSSHScanWindow    = 10 * time.Minute
	sdSSHScanMin       = 10
	sdWeb404Window     = 60 * time.Second
	sdWeb404Min        = 30
	sdWebSensitiveMin  = 10
	sdMaxFindingPorts  = 128
)

// ScanEvent is a single normalized observation fed to DetectPortScans.
type ScanEvent struct {
	Ts      time.Time `json:"ts"`
	SrcIP   string    `json:"srcIp"`
	DstPort int       `json:"dpt,omitempty"`
	Kind    string    `json:"kind"` // ufw_block|syn_recv|auth_invalid|nginx
	Path    string    `json:"path,omitempty"`
	Status  int       `json:"status,omitempty"`
	Raw     string    `json:"-"`
}

// ScanFinding is one detected scanning source.
type ScanFinding struct {
	Type         string   `json:"type"` // port_scan|probe|syn_scan|ssh_scan|web_scan
	SrcIP        string   `json:"srcIp"`
	Ports        []int    `json:"ports"`
	PortCount    int      `json:"portCount"`
	Hits         int      `json:"hits"`
	FirstAt      string   `json:"firstAt"`
	LastAt       string   `json:"lastAt"`
	Severity     string   `json:"severity"` // high|medium|low
	SuggestBlock bool     `json:"suggestBlock"`
	Detail       string   `json:"detail,omitempty"`
	Paths        []string `json:"paths,omitempty"`
}

// PortScanFinding is the finding type returned by DetectPortScans.
type PortScanFinding = ScanFinding

// ScanSummary is stored in ss_scans.summary_json for scan-detect runs.
type ScanSummary struct {
	Sources       map[string]int `json:"sources"`
	Events        int            `json:"events"`
	FindingsCount int            `json:"findingsCount"`
	BlockedIPs    []string       `json:"blockedIps,omitempty"`
	Alerts        int            `json:"alerts,omitempty"`
	DurationMs    int64          `json:"durationMs,omitempty"`
	DryRun        bool           `json:"dryRun,omitempty"`
}

// ScanRun is a history row returned by GET /scan-detect.
type ScanRun struct {
	ID            string      `json:"id"`
	Kind          string      `json:"kind"`
	Status        string      `json:"status"`
	StartedAt     string      `json:"startedAt"`
	FinishedAt    string      `json:"finishedAt"`
	FindingsCount int         `json:"findingsCount"`
	Summary       ScanSummary `json:"summary,omitempty"`
}

// ScanDetectView is the response of GET /scan-detect.
type ScanDetectView struct {
	LastRunAt string        `json:"lastRunAt"`
	RunID     string        `json:"runId,omitempty"`
	Status    string        `json:"status,omitempty"`
	Findings  []ScanFinding `json:"findings"`
	Summary   ScanSummary   `json:"summary"`
	Scans     []ScanRun     `json:"scans"`
}

// ScanAnalyzeResult is the response of POST /scan-detect/analyze.
type ScanAnalyzeResult struct {
	OK        bool          `json:"ok"`
	ScanID    string        `json:"scanId,omitempty"`
	DryRun    bool          `json:"dryRun,omitempty"`
	LastRunAt string        `json:"lastRunAt"`
	Findings  []ScanFinding `json:"findings"`
	Summary   ScanSummary   `json:"summary"`
	Message   string        `json:"message,omitempty"`
}

func sdFormatTS(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func sdSeverityRank(sev string) int {
	switch sev {
	case "high":
		return 0
	case "medium":
		return 1
	case "low":
		return 2
	}
	return 3
}

// sdIsSensitivePath reports whether a request path probes a well-known
// sensitive location.
var sdSensitivePrefixes = []string{
	"/.git", "/.env", "/wp-admin", "/phpmyadmin", "/.aws", "/.svn", "/admin.php", "/backup",
}

func sdIsSensitivePath(p string) bool {
	if p == "" {
		return false
	}
	if idx := strings.Index(p, "?"); idx >= 0 {
		p = p[:idx]
	}
	lower := strings.ToLower(p)
	for _, pre := range sdSensitivePrefixes {
		if strings.HasPrefix(lower, pre) {
			return true
		}
	}
	return false
}

// DetectPortScans runs every pure scan-detection rule over the collected
// events:
//   - ufw_block: >= minPorts distinct destination ports from one source within
//     window (default 60s / 15 ports) => port_scan (high, suggestBlock);
//   - ufw_block: >= 100 blocks from one source within 10 minutes => probe (high);
//   - syn_recv: >= 20 half-open sockets from one source => syn_scan (medium);
//   - auth_invalid: >= 10 invalid-user lines from one source within 10 minutes
//     => ssh_scan (medium);
//   - nginx: >= 30 responses with status 404 from one client within 60s, or
//     >= 10 distinct sensitive paths => web_scan (medium).
func DetectPortScans(events []ScanEvent, window time.Duration, minPorts int) []PortScanFinding {
	if window <= 0 {
		window = sdPortScanWindow
	}
	if minPorts <= 0 {
		minPorts = sdPortScanMinPorts
	}
	type srcEvents struct {
		ufw  []ScanEvent
		syn  []ScanEvent
		auth []ScanEvent
		web  []ScanEvent
	}
	bySrc := map[string]*srcEvents{}
	for _, ev := range events {
		ip := strings.TrimSpace(ev.SrcIP)
		if ip == "" {
			continue
		}
		g := bySrc[ip]
		if g == nil {
			g = &srcEvents{}
			bySrc[ip] = g
		}
		switch ev.Kind {
		case "ufw_block":
			g.ufw = append(g.ufw, ev)
		case "syn_recv":
			g.syn = append(g.syn, ev)
		case "auth_invalid":
			g.auth = append(g.auth, ev)
		case "nginx":
			g.web = append(g.web, ev)
		}
	}
	findings := make([]ScanFinding, 0)
	for ip, g := range bySrc {
		if f, ok := sdPortScanFinding(ip, g.ufw, window, minPorts); ok {
			findings = append(findings, f)
		}
		if f, ok := sdProbeFinding(ip, g.ufw); ok {
			findings = append(findings, f)
		}
		if f, ok := sdSynScanFinding(ip, g.syn); ok {
			findings = append(findings, f)
		}
		if f, ok := sdSSHScanFinding(ip, g.auth); ok {
			findings = append(findings, f)
		}
		if f, ok := sdWebScanFinding(ip, g.web); ok {
			findings = append(findings, f)
		}
	}
	sort.SliceStable(findings, func(i, j int) bool {
		ri, rj := sdSeverityRank(findings[i].Severity), sdSeverityRank(findings[j].Severity)
		if ri != rj {
			return ri < rj
		}
		if findings[i].SrcIP != findings[j].SrcIP {
			return findings[i].SrcIP < findings[j].SrcIP
		}
		return findings[i].Type < findings[j].Type
	})
	return findings
}

func sdEventTimes(evs []ScanEvent) (time.Time, time.Time) {
	var first, last time.Time
	for _, e := range evs {
		if e.Ts.IsZero() {
			continue
		}
		if first.IsZero() || e.Ts.Before(first) {
			first = e.Ts
		}
		if last.IsZero() || e.Ts.After(last) {
			last = e.Ts
		}
	}
	return first, last
}

func sdPortSet(evs []ScanEvent) []int {
	seen := map[int]bool{}
	ports := make([]int, 0)
	for _, e := range evs {
		if e.DstPort <= 0 || seen[e.DstPort] {
			continue
		}
		seen[e.DstPort] = true
		ports = append(ports, e.DstPort)
	}
	sort.Ints(ports)
	if len(ports) > sdMaxFindingPorts {
		ports = ports[:sdMaxFindingPorts]
	}
	return ports
}

func sdPortCountAll(evs []ScanEvent) int {
	seen := map[int]bool{}
	for _, e := range evs {
		if e.DstPort > 0 {
			seen[e.DstPort] = true
		}
	}
	return len(seen)
}

// sdSlidingWindow returns the densest window [start,end] of at most `window`
// for the given events, maximizing score. If distinctPorts is true the score
// is distinct non-zero DstPort count, otherwise the event count.
func sdSlidingWindow(evs []ScanEvent, window time.Duration, distinctPorts bool) (count int, ports int, start, end time.Time, best []ScanEvent) {
	if len(evs) == 0 {
		return 0, 0, time.Time{}, time.Time{}, nil
	}
	sorted := make([]ScanEvent, len(evs))
	copy(sorted, evs)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Ts.Before(sorted[j].Ts) })
	portCounts := map[int]int{}
	distinct := 0
	left := 0
	bestScore := 0
	bestI, bestJ := -1, -1
	for right := 0; right < len(sorted); right++ {
		if p := sorted[right].DstPort; p > 0 {
			if portCounts[p] == 0 {
				distinct++
			}
			portCounts[p]++
		}
		for left <= right && sorted[right].Ts.Sub(sorted[left].Ts) > window {
			if p := sorted[left].DstPort; p > 0 {
				portCounts[p]--
				if portCounts[p] == 0 {
					distinct--
				}
			}
			left++
		}
		n := right - left + 1
		score := n
		if distinctPorts {
			score = distinct
		}
		if score > bestScore {
			bestScore = score
			bestI, bestJ = left, right
		}
	}
	if bestI < 0 {
		return 0, 0, time.Time{}, time.Time{}, nil
	}
	win := make([]ScanEvent, 0, bestJ-bestI+1)
	pset := map[int]bool{}
	for i := bestI; i <= bestJ; i++ {
		win = append(win, sorted[i])
		if sorted[i].DstPort > 0 {
			pset[sorted[i].DstPort] = true
		}
	}
	return bestJ - bestI + 1, len(pset), sorted[bestI].Ts, sorted[bestJ].Ts, win
}

func sdPortScanFinding(ip string, evs []ScanEvent, window time.Duration, minPorts int) (ScanFinding, bool) {
	// Only windowed events with timestamps contribute.
	valid := make([]ScanEvent, 0, len(evs))
	for _, e := range evs {
		if !e.Ts.IsZero() && e.DstPort > 0 {
			valid = append(valid, e)
		}
	}
	if len(valid) == 0 {
		return ScanFinding{}, false
	}
	_, bestPorts, _, _, _ := sdSlidingWindow(valid, window, true)
	if bestPorts < minPorts {
		return ScanFinding{}, false
	}
	first, last := sdEventTimes(evs)
	ports := sdPortSet(evs)
	portCount := sdPortCountAll(evs)
	return ScanFinding{
		Type:         "port_scan",
		SrcIP:        ip,
		Ports:        ports,
		PortCount:    portCount,
		Hits:         len(evs),
		FirstAt:      sdFormatTS(first),
		LastAt:       sdFormatTS(last),
		Severity:     "high",
		SuggestBlock: true,
		Detail:       fmt.Sprintf("%s 内扫描 %d 个不同端口（被 UFW 拦截 %d 次）", window.String(), bestPorts, len(evs)),
	}, true
}

func sdProbeFinding(ip string, evs []ScanEvent) (ScanFinding, bool) {
	valid := make([]ScanEvent, 0, len(evs))
	for _, e := range evs {
		if !e.Ts.IsZero() {
			valid = append(valid, e)
		}
	}
	if len(valid) == 0 {
		return ScanFinding{}, false
	}
	bestCount, _, _, _, _ := sdSlidingWindow(valid, sdProbeWindow, false)
	if bestCount < sdProbeMinBlocks {
		return ScanFinding{}, false
	}
	first, last := sdEventTimes(evs)
	return ScanFinding{
		Type:         "probe",
		SrcIP:        ip,
		Ports:        sdPortSet(evs),
		PortCount:    sdPortCountAll(evs),
		Hits:         len(evs),
		FirstAt:      sdFormatTS(first),
		LastAt:       sdFormatTS(last),
		Severity:     "high",
		SuggestBlock: true,
		Detail:       fmt.Sprintf("%s 内被拦截 %d 次（疑似扫描/探测泛洪）", sdProbeWindow.String(), bestCount),
	}, true
}

func sdSynScanFinding(ip string, evs []ScanEvent) (ScanFinding, bool) {
	if len(evs) < sdSynScanMin {
		return ScanFinding{}, false
	}
	first, last := sdEventTimes(evs)
	return ScanFinding{
		Type:         "syn_scan",
		SrcIP:        ip,
		Ports:        sdPortSet(evs),
		PortCount:    sdPortCountAll(evs),
		Hits:         len(evs),
		FirstAt:      sdFormatTS(first),
		LastAt:       sdFormatTS(last),
		Severity:     "medium",
		SuggestBlock: true,
		Detail:       fmt.Sprintf("检测到 %d 个 SYN_RECV 半开连接（疑似 SYN 扫描或 SYN 洪泛）", len(evs)),
	}, true
}

func sdSSHScanFinding(ip string, evs []ScanEvent) (ScanFinding, bool) {
	valid := make([]ScanEvent, 0, len(evs))
	for _, e := range evs {
		if !e.Ts.IsZero() {
			valid = append(valid, e)
		}
	}
	if len(valid) == 0 {
		return ScanFinding{}, false
	}
	bestCount, _, _, _, _ := sdSlidingWindow(valid, sdSSHScanWindow, false)
	if bestCount < sdSSHScanMin {
		return ScanFinding{}, false
	}
	first, last := sdEventTimes(evs)
	return ScanFinding{
		Type:         "ssh_scan",
		SrcIP:        ip,
		Ports:        make([]int, 0),
		PortCount:    0,
		Hits:         len(evs),
		FirstAt:      sdFormatTS(first),
		LastAt:       sdFormatTS(last),
		Severity:     "medium",
		SuggestBlock: true,
		Detail:       fmt.Sprintf("%s 内 %d 次无效用户登录尝试（疑似 SSH 扫描/爆破）", sdSSHScanWindow.String(), bestCount),
	}, true
}

func sdWebScanFinding(ip string, evs []ScanEvent) (ScanFinding, bool) {
	if len(evs) == 0 {
		return ScanFinding{}, false
	}
	// 404 burst within 60s.
	evs404 := make([]ScanEvent, 0)
	for _, e := range evs {
		if e.Status == 404 && !e.Ts.IsZero() {
			evs404 = append(evs404, e)
		}
	}
	best404, _, _, _, _ := sdSlidingWindow(evs404, sdWeb404Window, false)
	// Distinct sensitive paths.
	sensitive := make([]string, 0)
	seenPath := map[string]bool{}
	for _, e := range evs {
		if !sdIsSensitivePath(e.Path) {
			continue
		}
		clean := e.Path
		if idx := strings.Index(clean, "?"); idx >= 0 {
			clean = clean[:idx]
		}
		if !seenPath[clean] {
			seenPath[clean] = true
			sensitive = append(sensitive, clean)
		}
	}
	sort.Strings(sensitive)
	if best404 < sdWeb404Min && len(sensitive) < sdWebSensitiveMin {
		return ScanFinding{}, false
	}
	first, last := sdEventTimes(evs)
	parts := make([]string, 0, 2)
	if best404 >= sdWeb404Min {
		parts = append(parts, fmt.Sprintf("%s 内 %d 次 404 请求", sdWeb404Window.String(), best404))
	}
	if len(sensitive) >= sdWebSensitiveMin {
		parts = append(parts, fmt.Sprintf("探测 %d 个敏感路径", len(sensitive)))
	}
	if len(sensitive) > 20 {
		sensitive = sensitive[:20]
	}
	return ScanFinding{
		Type:         "web_scan",
		SrcIP:        ip,
		Ports:        make([]int, 0),
		PortCount:    0,
		Hits:         len(evs),
		FirstAt:      sdFormatTS(first),
		LastAt:       sdFormatTS(last),
		Severity:     "medium",
		SuggestBlock: true,
		Detail:       "Web 扫描特征：" + strings.Join(parts, "；"),
		Paths:        sensitive,
	}, true
}

/* ------------------------------ collection ------------------------------ */

// sdCollectEvents gathers scan evidence from host logs and socket state.
// Returns events and per-source raw observation counts.
func (a *App) sdCollectEvents(ctx context.Context, now time.Time) ([]ScanEvent, map[string]int) {
	events := make([]ScanEvent, 0)
	sources := map[string]int{
		"ufwLog":      0,
		"journalctl":  0,
		"synRecv":     0,
		"authLog":     0,
		"nginxAccess": 0,
	}
	// 1) UFW log file (+ rotated).
	ufwSeen := map[string]bool{}
	for _, path := range []string{"/var/log/ufw.log", "/var/log/ufw.log.1"} {
		data, err := a.readHostLogTail(path, 4<<20)
		if err != nil || len(data) == 0 {
			continue
		}
		entries := ParseUFWLog(string(data))
		sources["ufwLog"] += len(entries)
		for _, e := range entries {
			if e.DstPort <= 0 {
				continue
			}
			events = append(events, ScanEvent{
				Ts:      e.Ts,
				SrcIP:   e.SrcIP,
				DstPort: e.DstPort,
				Kind:    "ufw_block",
				Raw:     e.Raw,
			})
			ufwSeen[sdUFWDedupKey(e)] = true
		}
	}
	// 2) Kernel journal (best effort; shell returns empty in fake mode).
	if res := a.shell(ctx, "journalctl -k --no-pager -n 5000 2>/dev/null | grep 'UFW BLOCK' | tail -n 2000", 8*time.Second); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		entries := ParseUFWLog(res.Stdout)
		added := 0
		for _, e := range entries {
			if e.DstPort <= 0 {
				continue
			}
			if ufwSeen[sdUFWDedupKey(e)] {
				continue
			}
			ufwSeen[sdUFWDedupKey(e)] = true
			added++
			events = append(events, ScanEvent{
				Ts:      e.Ts,
				SrcIP:   e.SrcIP,
				DstPort: e.DstPort,
				Kind:    "ufw_block",
				Raw:     e.Raw,
			})
		}
		sources["journalctl"] += added
	}
	// 3) SYN_RECV sockets from ss.
	if res := a.run(ctx, "ss", "-tan", "state", "syn-recv"); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		syn := ParseSSSynRecv(res.Stdout, now)
		sources["synRecv"] += len(syn)
		events = append(events, syn...)
	}
	// 4) auth.log invalid-user lines.
	for _, path := range []string{"/var/log/auth.log", "/var/log/secure"} {
		data, err := a.readHostLogTail(path, 4<<20)
		if err != nil || len(data) == 0 {
			continue
		}
		auth := ParseAuthInvalidLog(string(data), now)
		sources["authLog"] += len(auth)
		events = append(events, auth...)
	}
	// 5) nginx access logs.
	patterns := []string{"/var/log/nginx/*access*.log"}
	files := make([]string, 0)
	for _, pat := range patterns {
		if m, err := globHostPath(a.hostPath(pat)); err == nil {
			files = append(files, m...)
		}
	}
	sort.Strings(files)
	for _, f := range files {
		data, err := readFileTail(f, 4<<20)
		if err != nil || len(data) == 0 {
			continue
		}
		entries := ParseNginxAccessLog(string(data))
		sources["nginxAccess"] += len(entries)
		for _, e := range entries {
			if e.IP == "" {
				continue
			}
			events = append(events, ScanEvent{
				Ts:     e.Ts,
				SrcIP:  e.IP,
				Kind:   "nginx",
				Path:   e.Path,
				Status: e.Status,
				Raw:    e.Raw,
			})
		}
	}
	return events, sources
}

func sdUFWDedupKey(e UFWLogEntry) string {
	sec := int64(0)
	if !e.Ts.IsZero() {
		sec = e.Ts.Unix()
	}
	return fmt.Sprintf("%s|%d|%d", e.SrcIP, e.DstPort, sec)
}

/* ------------------------------ settings ------------------------------ */

func (a *App) sdSettingRaw(ctx context.Context, key string) (string, bool) {
	if a == nil || a.db == nil {
		return "", false
	}
	rows, err := a.db.QueryContext(ctx, `SELECT value FROM ss_settings WHERE key=?`, key)
	if err != nil {
		return "", false
	}
	defer rows.Close()
	if !rows.Next() {
		return "", false
	}
	var v string
	if err := rows.Scan(&v); err != nil {
		return "", false
	}
	return v, true
}

func sdParseBool(raw string, def bool) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return def
	}
	var v any
	if err := json.Unmarshal([]byte(s), &v); err == nil {
		switch x := v.(type) {
		case bool:
			return x
		case float64:
			return x != 0
		case string:
			return sdParseBoolString(x, def)
		}
	}
	return sdParseBoolString(s, def)
}

func sdParseBoolString(s string, def bool) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "true", "1", "yes", "on", "enabled":
		return true
	case "false", "0", "no", "off", "disabled":
		return false
	}
	return def
}

func sdParseInt(raw string, def int) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return def
	}
	var v any
	if err := json.Unmarshal([]byte(s), &v); err == nil {
		switch x := v.(type) {
		case float64:
			return int(x)
		case string:
			s = x
		case bool:
			if x {
				return 1
			}
			return 0
		}
	}
	var n int
	if _, err := fmt.Sscanf(strings.Trim(s, `"'`), "%d", &n); err == nil {
		return n
	}
	return def
}

func (a *App) sdSettingBool(ctx context.Context, key string, def bool) bool {
	raw, ok := a.sdSettingRaw(ctx, key)
	if !ok {
		return def
	}
	return sdParseBool(raw, def)
}

func (a *App) sdSettingInt(ctx context.Context, key string, def int) int {
	raw, ok := a.sdSettingRaw(ctx, key)
	if !ok {
		return def
	}
	return sdParseInt(raw, def)
}

/* ------------------------------ analyze / persist ------------------------------ */

// AnalyzeScans runs scan detection, stores the result in ss_scans, raises
// alerts and optionally blocks sources (settings: scan_block_enabled,
// scan_block_threshold, protection_enabled). With dryRun nothing is stored
// and no blocks are applied.
func (a *App) AnalyzeScans(ctx context.Context, dryRun bool) (ScanAnalyzeResult, error) {
	if a == nil {
		return ScanAnalyzeResult{}, fmt.Errorf("插件未初始化")
	}
	started := time.Now()
	startedAt := sdFormatTS(started)
	events, sources := a.sdCollectEvents(ctx, started)
	findings := DetectPortScans(events, sdPortScanWindow, sdPortScanMinPorts)
	if findings == nil {
		findings = make([]ScanFinding, 0)
	}
	finished := time.Now()
	summary := ScanSummary{
		Sources:       sources,
		Events:        len(events),
		FindingsCount: len(findings),
		DurationMs:    finished.Sub(started).Milliseconds(),
		DryRun:        dryRun,
	}
	result := ScanAnalyzeResult{
		OK:        true,
		DryRun:    dryRun,
		LastRunAt: startedAt,
		Findings:  findings,
		Summary:   summary,
	}
	if dryRun {
		result.Message = "预览：仅分析未保存结果，也未封禁任何 IP（dryRun）"
		return result, nil
	}
	scanID := newID("scan")
	result.ScanID = scanID
	blocked := make([]string, 0)
	alertsCreated := 0
	// Persist the scan row first so alerts/blocks produced below can reference
	// the scan ID and appear consistently in history.
	preSummaryJSON, _ := json.Marshal(summary)
	preFindingsJSON, _ := json.Marshal(findings)
	if a.db != nil {
		if _, err := a.db.ExecContext(ctx,
			`INSERT INTO ss_scans(id, kind, status, summary_json, findings_json, started_at, finished_at) VALUES(?,?,?,?,?,?,?)`,
			scanID, "scan-detect", "completed", string(preSummaryJSON), string(preFindingsJSON), startedAt, sdFormatTS(time.Now())); err != nil {
			return ScanAnalyzeResult{}, fmt.Errorf("保存扫描结果失败：%w", err)
		}
	}
	// appendBlocked persists an auto-blocked IP into the scan findings JSON
	// summary as soon as it is applied so GET /scan-detect reflects it even if
	// the final UPDATE below fails.
	appendBlocked := func(ip string) {
		blocked = append(blocked, ip)
		summary.BlockedIPs = blocked
		if a.db == nil {
			return
		}
		if b, err := json.Marshal(summary); err == nil {
			_, _ = a.db.ExecContext(ctx, `UPDATE ss_scans SET summary_json=? WHERE id=?`, string(b), scanID)
		}
	}
	// Alerts for findings.
	for _, f := range findings {
		detail := f.Detail
		if len(f.Ports) > 0 {
			detail += fmt.Sprintf("；目标端口：%v", f.Ports)
		}
		if len(f.Paths) > 0 {
			detail += fmt.Sprintf("；敏感路径：%s", strings.Join(f.Paths, ", "))
		}
		title := fmt.Sprintf("检测到来自 %s 的 %s", f.SrcIP, f.Type)
		a.alert(ctx, "scan_detected", "high", title, detail, "scan-detect", scanID)
		alertsCreated++
	}
	// Optional auto-block (per-IP finding count above threshold).
	autoBlock := a.sdSettingBool(ctx, "scan_block_enabled", false) &&
		a.sdSettingBool(ctx, "protection_enabled", true)
	if autoBlock && len(findings) > 0 {
		threshold := a.sdSettingInt(ctx, "scan_block_threshold", 3)
		if threshold < 0 {
			threshold = 0
		}
		byIP := map[string][]ScanFinding{}
		ips := make([]string, 0)
		for _, f := range findings {
			if _, ok := byIP[f.SrcIP]; !ok {
				ips = append(ips, f.SrcIP)
			}
			byIP[f.SrcIP] = append(byIP[f.SrcIP], f)
		}
		sort.Strings(ips)
		for _, ip := range ips {
			fs := byIP[ip]
			if len(fs) <= threshold {
				continue
			}
			types := make([]string, 0, len(fs))
			for _, f := range fs {
				types = append(types, f.Type)
			}
			reason := "扫描感知自动封禁：" + strings.Join(types, ",")
			if err := a.firewallBlockIP(ctx, ip, false, 60, reason, "scan"); err != nil {
				continue
			}
			appendBlocked(ip)
		}
	}
	summary.BlockedIPs = blocked
	summary.Alerts = alertsCreated
	summary.DurationMs = time.Since(started).Milliseconds()
	result.Summary = summary
	findingsJSON, err := json.Marshal(findings)
	if err != nil {
		findingsJSON = []byte("[]")
	}
	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		summaryJSON = []byte("{}")
	}
	finishedAt := sdFormatTS(time.Now())
	if a.db != nil {
		if _, err := a.db.ExecContext(ctx,
			`UPDATE ss_scans SET summary_json=?, findings_json=?, finished_at=? WHERE id=?`,
			string(summaryJSON), string(findingsJSON), finishedAt, scanID); err != nil {
			return ScanAnalyzeResult{}, fmt.Errorf("保存扫描结果失败：%w", err)
		}
	}
	a.audit("shield-scan", fmt.Sprintf("扫描感知分析完成：发现 %d 项，封禁 %d 个 IP", len(findings), len(blocked)), "", "", map[string]any{
		"scanId":     scanID,
		"findings":   len(findings),
		"events":     len(events),
		"blockedIps": blocked,
		"sources":    sources,
	})
	if len(findings) == 0 {
		result.Message = "分析完成，未发现扫描行为"
	} else {
		result.Message = fmt.Sprintf("分析完成，发现 %d 项扫描行为，已封禁 %d 个 IP", len(findings), len(blocked))
	}
	return result, nil
}

// sdLatestScan loads the most recent scan-detect row.
func (a *App) sdLatestScan(ctx context.Context) (ScanRun, []ScanFinding, bool) {
	if a == nil || a.db == nil {
		return ScanRun{}, []ScanFinding{}, false
	}
	rows, err := a.db.QueryContext(ctx, `SELECT id, status, summary_json, findings_json, started_at, finished_at FROM ss_scans WHERE kind='scan-detect' ORDER BY started_at DESC, rowid DESC LIMIT 1`)
	if err != nil {
		return ScanRun{}, []ScanFinding{}, false
	}
	defer rows.Close()
	if !rows.Next() {
		return ScanRun{}, []ScanFinding{}, false
	}
	var run ScanRun
	var summaryJSON, findingsJSON string
	if err := rows.Scan(&run.ID, &run.Status, &summaryJSON, &findingsJSON, &run.StartedAt, &run.FinishedAt); err != nil {
		return ScanRun{}, []ScanFinding{}, false
	}
	run.Kind = "scan-detect"
	findings := make([]ScanFinding, 0)
	_ = json.Unmarshal([]byte(findingsJSON), &findings)
	if findings == nil {
		findings = make([]ScanFinding, 0)
	}
	var summary ScanSummary
	_ = json.Unmarshal([]byte(summaryJSON), &summary)
	if summary.Sources == nil {
		summary.Sources = map[string]int{}
	}
	run.FindingsCount = len(findings)
	if summary.FindingsCount > run.FindingsCount {
		run.FindingsCount = summary.FindingsCount
	}
	run.Summary = summary
	return run, findings, true
}

// GetScanDetect returns the latest scan-detect result plus history (20).
func (a *App) GetScanDetect(ctx context.Context) ScanDetectView {
	view := ScanDetectView{
		Findings: make([]ScanFinding, 0),
		Summary:  ScanSummary{Sources: map[string]int{}},
		Scans:    make([]ScanRun, 0),
	}
	if a == nil || a.db == nil {
		return view
	}
	if run, findings, ok := a.sdLatestScan(ctx); ok {
		view.LastRunAt = run.StartedAt
		view.RunID = run.ID
		view.Status = run.Status
		view.Findings = findings
		view.Summary = run.Summary
	}
	rows, err := a.db.QueryContext(ctx, `SELECT id, status, summary_json, findings_json, started_at, finished_at FROM ss_scans WHERE kind='scan-detect' ORDER BY started_at DESC, rowid DESC LIMIT 20`)
	if err != nil {
		return view
	}
	defer rows.Close()
	for rows.Next() {
		var run ScanRun
		var summaryJSON, findingsJSON string
		if err := rows.Scan(&run.ID, &run.Status, &summaryJSON, &findingsJSON, &run.StartedAt, &run.FinishedAt); err != nil {
			continue
		}
		run.Kind = "scan-detect"
		var summary ScanSummary
		_ = json.Unmarshal([]byte(summaryJSON), &summary)
		if summary.Sources == nil {
			summary.Sources = map[string]int{}
		}
		var findings []ScanFinding
		_ = json.Unmarshal([]byte(findingsJSON), &findings)
		run.FindingsCount = len(findings)
		if summary.FindingsCount > run.FindingsCount {
			run.FindingsCount = summary.FindingsCount
		}
		run.Summary = summary
		view.Scans = append(view.Scans, run)
	}
	return view
}

// GetScanHistory returns scan-detect run history (up to limit, default 50).
func (a *App) GetScanHistory(ctx context.Context, limit int) []ScanRun {
	view := a.GetScanDetect(ctx)
	if limit <= 0 {
		limit = 50
	}
	if len(view.Scans) > limit {
		// GetScanDetect already caps to 20; fetch more if a larger limit was asked.
		out := make([]ScanRun, 0, limit)
		if a == nil || a.db == nil {
			return out
		}
		rows, err := a.db.QueryContext(ctx, `SELECT id, status, summary_json, findings_json, started_at, finished_at FROM ss_scans WHERE kind='scan-detect' ORDER BY started_at DESC, rowid DESC LIMIT ?`, limit)
		if err != nil {
			return view.Scans
		}
		defer rows.Close()
		for rows.Next() {
			var run ScanRun
			var summaryJSON, findingsJSON string
			if err := rows.Scan(&run.ID, &run.Status, &summaryJSON, &findingsJSON, &run.StartedAt, &run.FinishedAt); err != nil {
				continue
			}
			run.Kind = "scan-detect"
			var summary ScanSummary
			_ = json.Unmarshal([]byte(summaryJSON), &summary)
			if summary.Sources == nil {
				summary.Sources = map[string]int{}
			}
			var findings []ScanFinding
			_ = json.Unmarshal([]byte(findingsJSON), &findings)
			run.FindingsCount = len(findings)
			if summary.FindingsCount > run.FindingsCount {
				run.FindingsCount = summary.FindingsCount
			}
			run.Summary = summary
			out = append(out, run)
		}
		return out
	}
	return view.Scans
}
