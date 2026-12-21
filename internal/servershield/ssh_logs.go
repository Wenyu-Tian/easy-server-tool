package servershield

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// SSHLoginRecord is one parsed SSH authentication event.
type SSHLoginRecord struct {
	TS         string `json:"ts"`
	Status     string `json:"status"` // success | failed
	User       string `json:"user"`
	IP         string `json:"ip"`
	Port       int    `json:"port"`
	AuthMethod string `json:"authMethod"`
	PID        int    `json:"pid,omitempty"`
	Raw        string `json:"raw,omitempty"`
}

// LoginBucket is a success/failure pair.
type LoginBucket struct {
	Success int `json:"success"`
	Failed  int `json:"failed"`
}

// LoginHourly is an hour bucket (0-23) for today's logins.
type LoginHourly struct {
	Hour    int `json:"hour"`
	Success int `json:"success"`
	Failed  int `json:"failed"`
}

// TopFailedIP aggregates failed attempts by source IP.
type TopFailedIP struct {
	IP     string `json:"ip"`
	Count  int    `json:"count"`
	LastAt string `json:"lastAt"`
}

// TopFailedUser aggregates failed attempts by username.
type TopFailedUser struct {
	User  string `json:"user"`
	Count int    `json:"count"`
}

// LoginStats matches GET /ssh/stats JSON (contract §3.1).
type LoginStats struct {
	SuccessTotal   int             `json:"successTotal"`
	FailedTotal    int             `json:"failedTotal"`
	Today          LoginBucket     `json:"today"`
	Yesterday      LoginBucket     `json:"yesterday"`
	Last7d         LoginBucket     `json:"last7d"`
	Hourly         []LoginHourly   `json:"hourly"`
	TopFailedIps   []TopFailedIP   `json:"topFailedIps"`
	TopFailedUsers []TopFailedUser `json:"topFailedUsers"`
}

// loginLogsCacheTTL controls the parse cache (contract: 15s).
const loginLogsCacheTTL = 15 * time.Second

// sshLogsSnapshot is the cached parse result.
type sshLogsSnapshot struct {
	records []SSHLoginRecord
	stats   LoginStats
	source  string
}

/* ------------------------------ parsing ------------------------------ */

var (
	// "Dec 21 12:00:00 host sshd[123]: message" (classic syslog)
	classicAuthLogRe = regexp.MustCompile(`^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+(\S+)\s+sshd(?:-session)?\[(\d+)\]:\s*(.*)$`)
	// "2026-12-21T12:00:00+0800 host sshd[123]: message" (journalctl short-iso)
	// "2026-12-21T12:00:00.123456+08:00 host sshd[123]: message"
	isoAuthLogRe = regexp.MustCompile(`^(\S+)\s+(\S+)\s+sshd(?:-session)?\[(\d+)\]:\s*(.*)$`)
	syslogDateRe = regexp.MustCompile(`^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})$`)
	isoDateRe    = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$`)

	acceptedRe         = regexp.MustCompile(`^Accepted\s+(\S+)\s+for\s+(\S+)\s+from\s+(\S+)\s+port\s+(\d+)`)
	failedPwRe         = regexp.MustCompile(`^Failed\s+(\S+)\s+for\s+(?:invalid\s+user\s+)?(\S+)\s+from\s+(\S+)\s+port\s+(\d+)`)
	invalidUserRe      = regexp.MustCompile(`^Invalid user\s+(\S*)\s+from\s+(\S+)(?:\s+port\s+(\d+))?`)
	connClosedAuthRe   = regexp.MustCompile(`^Connection closed by\s+(?:authenticating|invalid)\s+user\s+(\S+)\s+(\S+)\s+port\s+(\d+)`)
	disconnectedAuthRe = regexp.MustCompile(`^Disconnected from\s+(?:authenticating|invalid)\s+user\s+(\S+)\s+(\S+)\s+port\s+(\d+)`)
	maxAttemptsRe      = regexp.MustCompile(`^maximum authentication attempts exceeded for\s+(?:invalid\s+user\s+)?(\S+)\s+from\s+(\S+)\s+port\s+(\d+)`)
	pamAuthFailRe      = regexp.MustCompile(`pam_unix\(sshd:auth\):\s*authentication failure;.*?rhost=(\S*).*?user=(\S+)`)
	pamAuthFailRe2     = regexp.MustCompile(`pam_unix\(sshd:auth\):\s*authentication failure;.*?user=(\S+).*?rhost=(\S*)`)
)

var monthNames = map[string]time.Month{
	"Jan": time.January, "Feb": time.February, "Mar": time.March, "Apr": time.April,
	"May": time.May, "Jun": time.June, "Jul": time.July, "Aug": time.August,
	"Sep": time.September, "Oct": time.October, "Nov": time.November, "Dec": time.December,
}

// parseAuthTimestamp parses a syslog short or ISO timestamp into a time.Time (UTC when
// no zone is present). year is used for classic syslog lines; if the resulting month is
// after the current month it is assumed to be from the previous year (log rotation).
func parseAuthTimestamp(s string, year int, loc *time.Location) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if m := syslogDateRe.FindStringSubmatch(s); m != nil {
		mon, ok := monthNames[m[1]]
		if !ok {
			return time.Time{}, false
		}
		day, _ := strconv.Atoi(m[2])
		hh, _ := strconv.Atoi(m[3])
		mm, _ := strconv.Atoi(m[4])
		ss, _ := strconv.Atoi(m[5])
		y := year
		if y <= 0 {
			y = time.Now().Year()
		}
		now := time.Now()
		// Handle year boundary: log written in December viewed in January.
		if int(mon) > int(now.Month()) {
			y--
		}
		if loc == nil {
			loc = time.UTC
		}
		return time.Date(y, mon, day, hh, mm, ss, 0, loc), true
	}
	if m := isoDateRe.FindStringSubmatch(s); m != nil {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		hh, _ := strconv.Atoi(m[4])
		mi, _ := strconv.Atoi(m[5])
		se, _ := strconv.Atoi(m[6])
		zone := m[7]
		l := time.UTC
		if zone != "" && zone != "Z" {
			if len(zone) == 5 && zone[0] != '+' && zone[0] != '-' {
				zone = zone[:3] + ":" + zone[3:]
			}
			if off, err := time.Parse("-0700", strings.ReplaceAll(zone, ":", "")); err == nil {
				_, secs := off.Zone()
				l = time.FixedZone("", secs)
			}
		} else if zone == "" && loc != nil {
			l = loc
		}
		return time.Date(y, time.Month(mo), d, hh, mi, se, 0, l).UTC(), true
	}
	return time.Time{}, false
}

type rawAuthEvent struct {
	ts     time.Time
	pid    int
	status string
	user   string
	ip     string
	port   int
	method string
	raw    string
	order  int
	// invalidOnly marks events synthesized from "Invalid user" lines, to be dropped
	// when a matching "Failed password for invalid user" for the same pid follows.
	invalidOnly bool
}

// ParseAuthLog parses syslog/journal auth log lines into SSH login records, sorted
// oldest first. year is used for classic syslog timestamps ("Dec 21 12:00:00").
// Timestamps are returned in RFC3339 format (UTC).
func ParseAuthLog(text string, year int) []SSHLoginRecord {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	events := make([]rawAuthEvent, 0, len(lines)/2)
	now := time.Now()
	for i, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		m := classicAuthLogRe.FindStringSubmatch(line)
		if m == nil {
			m = isoAuthLogRe.FindStringSubmatch(line)
		}
		if m == nil {
			continue
		}
		ts, ok := parseAuthTimestamp(m[1], year, now.Location())
		if !ok {
			continue
		}
		pid, _ := strconv.Atoi(m[3])
		msg := strings.TrimSpace(m[4])
		msg = strings.TrimPrefix(msg, "error: ")
		msg = strings.TrimSpace(msg)
		raw := line
		if len(raw) > 400 {
			raw = raw[:400]
		}
		ev := rawAuthEvent{ts: ts, pid: pid, raw: raw, order: i}
		switch {
		case acceptedRe.MatchString(msg):
			sm := acceptedRe.FindStringSubmatch(msg)
			ev.status = "success"
			ev.method = normalizeAuthMethod(sm[1])
			ev.user = sm[2]
			ev.ip = sm[3]
			ev.port = atoiSafe(sm[4])
		case failedPwRe.MatchString(msg):
			sm := failedPwRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.method = normalizeAuthMethod(sm[1])
			ev.user = sm[2]
			ev.ip = sm[3]
			ev.port = atoiSafe(sm[4])
		case maxAttemptsRe.MatchString(msg):
			sm := maxAttemptsRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.user = sm[1]
			ev.ip = sm[2]
			ev.port = atoiSafe(sm[3])
		case connClosedAuthRe.MatchString(msg):
			sm := connClosedAuthRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.user = sm[1]
			ev.ip = sm[2]
			ev.port = atoiSafe(sm[3])
		case disconnectedAuthRe.MatchString(msg):
			sm := disconnectedAuthRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.user = sm[1]
			ev.ip = sm[2]
			ev.port = atoiSafe(sm[3])
		case invalidUserRe.MatchString(msg):
			sm := invalidUserRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.user = sm[1]
			ev.ip = sm[2]
			ev.port = atoiSafe(sm[3])
			ev.invalidOnly = true
		case pamAuthFailRe.MatchString(msg):
			sm := pamAuthFailRe.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.ip = sm[1]
			ev.user = sm[2]
		case pamAuthFailRe2.MatchString(msg):
			sm := pamAuthFailRe2.FindStringSubmatch(msg)
			ev.status = "failed"
			ev.user = sm[1]
			ev.ip = sm[2]
		default:
			continue
		}
		if ev.ip == "" {
			continue
		}
		events = append(events, ev)
	}

	// Dedupe "Invalid user X from IP port P" with the following "Failed password for
	// invalid user X" from the same pid within 2 seconds.
	drop := make([]bool, len(events))
	for i := range events {
		if !events[i].invalidOnly {
			continue
		}
		for j := range events {
			if i == j || drop[j] {
				continue
			}
			o := events[j]
			if o.invalidOnly || o.pid != events[i].pid {
				continue
			}
			if o.status != "failed" || o.user != events[i].user || o.ip != events[i].ip {
				continue
			}
			d := o.ts.Sub(events[i].ts)
			if d < 0 {
				d = -d
			}
			if d <= 2*time.Second {
				// Prefer keeping the richer "Failed password" record (j); drop invalid-only i.
				drop[i] = true
				break
			}
		}
	}
	// Also dedupe consecutive identical Connection closed/disconnected for same pid+ip.
	records := make([]SSHLoginRecord, 0, len(events))
	for i, ev := range events {
		if drop[i] {
			continue
		}
		records = append(records, SSHLoginRecord{
			TS:         ev.ts.UTC().Format(time.RFC3339),
			Status:     ev.status,
			User:       ev.user,
			IP:         ev.ip,
			Port:       ev.port,
			AuthMethod: ev.method,
			PID:        ev.pid,
			Raw:        ev.raw,
		})
	}
	return records
}

func normalizeAuthMethod(m string) string {
	switch strings.ToLower(m) {
	case "password":
		return "password"
	case "publickey", "publickey(2)":
		return "publickey"
	case "keyboard-interactive", "keyboard-interactive/pam":
		return "keyboard-interactive"
	case "hostbased", "gssapi-with-mic", "none":
		return strings.ToLower(m)
	}
	return strings.ToLower(m)
}

func atoiSafe(s string) int {
	n, _ := strconv.Atoi(s)
	return n
}

/* ------------------------------ stats ------------------------------ */

// statsFor aggregates records into LoginStats relative to now (in now's location for
// day/hour bucketing).
func statsFor(records []SSHLoginRecord, now time.Time) LoginStats {
	st := LoginStats{
		Hourly:         make([]LoginHourly, 24),
		TopFailedIps:   []TopFailedIP{},
		TopFailedUsers: []TopFailedUser{},
	}
	for h := 0; h < 24; h++ {
		st.Hourly[h].Hour = h
	}
	loc := now.Location()
	y, mo, d := now.Date()
	todayStart := time.Date(y, mo, d, 0, 0, 0, 0, loc)
	tomorrowStart := todayStart.AddDate(0, 0, 1)
	yesterdayStart := todayStart.AddDate(0, 0, -1)
	sevenStart := todayStart.AddDate(0, 0, -6)

	ipAgg := map[string]*TopFailedIP{}
	userAgg := map[string]int{}
	for _, rec := range records {
		t, err := time.Parse(time.RFC3339, rec.TS)
		if err != nil {
			continue
		}
		t = t.In(loc)
		if rec.Status == "success" {
			st.SuccessTotal++
		} else {
			st.FailedTotal++
		}
		if !t.Before(todayStart) && t.Before(tomorrowStart) {
			if rec.Status == "success" {
				st.Today.Success++
				st.Hourly[t.Hour()].Success++
			} else {
				st.Today.Failed++
				st.Hourly[t.Hour()].Failed++
			}
		} else if !t.Before(yesterdayStart) && t.Before(todayStart) {
			if rec.Status == "success" {
				st.Yesterday.Success++
			} else {
				st.Yesterday.Failed++
			}
		}
		if !t.Before(sevenStart) && t.Before(tomorrowStart) {
			if rec.Status == "success" {
				st.Last7d.Success++
			} else {
				st.Last7d.Failed++
			}
		}
		if rec.Status != "success" {
			ip := rec.IP
			if ip != "" {
				agg, ok := ipAgg[ip]
				if !ok {
					agg = &TopFailedIP{IP: ip}
					ipAgg[ip] = agg
				}
				agg.Count++
				if rec.TS > agg.LastAt {
					agg.LastAt = rec.TS
				}
			}
			u := rec.User
			if u == "" {
				u = "(unknown)"
			}
			userAgg[u]++
		}
	}
	ips := make([]TopFailedIP, 0, len(ipAgg))
	for _, v := range ipAgg {
		ips = append(ips, *v)
	}
	sort.Slice(ips, func(i, j int) bool {
		if ips[i].Count != ips[j].Count {
			return ips[i].Count > ips[j].Count
		}
		if ips[i].LastAt != ips[j].LastAt {
			return ips[i].LastAt > ips[j].LastAt
		}
		return ips[i].IP < ips[j].IP
	})
	if len(ips) > 10 {
		ips = ips[:10]
	}
	st.TopFailedIps = ips

	users := make([]TopFailedUser, 0, len(userAgg))
	for u, c := range userAgg {
		users = append(users, TopFailedUser{User: u, Count: c})
	}
	sort.Slice(users, func(i, j int) bool {
		if users[i].Count != users[j].Count {
			return users[i].Count > users[j].Count
		}
		return users[i].User < users[j].User
	})
	if len(users) > 10 {
		users = users[:10]
	}
	st.TopFailedUsers = users
	return st
}

/* ------------------------------ collection ------------------------------ */

// collectSSHLogText returns the raw auth log text and its source description.
// Order: journalctl (non-fake), then /var/log/auth.log, /var/log/secure (plus .1).
// In fake mode only host-rooted files under a.hostPath are read.
func (a *App) collectSSHLogText(ctx context.Context) (string, string) {
	if !a.isFake() {
		res := a.run(ctx, "journalctl", "-u", "ssh", "-u", "sshd", "--no-pager", "-o", "short-iso", "-n", "20000")
		// Only use journal output when it carries sshd lines (it may contain only
		// service start/stop notices); otherwise fall through to the log files.
		if res.ExitCode == 0 && res.Err == "" && strings.Contains(res.Stdout, "sshd") {
			return res.Stdout, "journalctl"
		}
	}
	for _, p := range []string{"/var/log/auth.log", "/var/log/secure"} {
		if data, err := a.readHostFile(p); err == nil && len(data) > 0 {
			text := string(data)
			if rot, err2 := a.readHostFile(p + ".1"); err2 == nil && len(rot) > 0 {
				// Older rotated content goes first so records sort chronologically.
				text = string(rot) + "\n" + text
			}
			return text, p
		}
	}
	return "", ""
}

// sshLogsOverrides holds snapshots freshly computed by ?refresh=1 so subsequent
// non-refresh calls within the TTL see them (a.cached has no invalidate operation).
var (
	sshLogsOverrideMu sync.Mutex
	sshLogsOverrides  = map[*App]struct {
		snap *sshLogsSnapshot
		at   time.Time
	}{}
)

func setSSHLogsOverride(a *App, snap *sshLogsSnapshot) {
	sshLogsOverrideMu.Lock()
	defer sshLogsOverrideMu.Unlock()
	sshLogsOverrides[a] = struct {
		snap *sshLogsSnapshot
		at   time.Time
	}{snap: snap, at: time.Now()}
}

func getSSHLogsOverride(a *App, ttl time.Duration) *sshLogsSnapshot {
	sshLogsOverrideMu.Lock()
	defer sshLogsOverrideMu.Unlock()
	e, ok := sshLogsOverrides[a]
	if !ok {
		return nil
	}
	if time.Since(e.at) > ttl {
		delete(sshLogsOverrides, a)
		return nil
	}
	return e.snap
}

// resetSSHLogsCache clears the per-App refresh override (used by tests).
func resetSSHLogsCache(a *App) {
	sshLogsOverrideMu.Lock()
	defer sshLogsOverrideMu.Unlock()
	delete(sshLogsOverrides, a)
}

// loadSSHLogs returns the parsed log snapshot, using the 15s cache unless refresh.
func (a *App) loadSSHLogs(ctx context.Context, refresh bool) (*sshLogsSnapshot, error) {
	if !refresh {
		if snap := getSSHLogsOverride(a, loginLogsCacheTTL); snap != nil {
			return snap, nil
		}
		if v, err := a.cached("ssh_logs", loginLogsCacheTTL, func() (any, error) {
			return a.buildSSHLogsSnapshot(ctx)
		}); err == nil {
			if snap, ok := v.(*sshLogsSnapshot); ok && snap != nil {
				return snap, nil
			}
		}
	}
	snap, err := a.buildSSHLogsSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	if refresh {
		setSSHLogsOverride(a, snap)
	}
	return snap, nil
}

func (a *App) buildSSHLogsSnapshot(ctx context.Context) (*sshLogsSnapshot, error) {
	text, source := a.collectSSHLogText(ctx)
	now := time.Now()
	records := ParseAuthLog(text, now.Year())
	sort.SliceStable(records, func(i, j int) bool {
		if records[i].TS != records[j].TS {
			return records[i].TS < records[j].TS
		}
		return false
	})
	stats := statsFor(records, now)
	return &sshLogsSnapshot{records: records, stats: stats, source: source}, nil
}

// loginStats returns aggregated SSH login statistics. refresh=true bypasses the 15s
// cache. Safe to call from S01 (overview) and the HTTP handlers.
func (a *App) loginStats(ctx context.Context, refresh bool) (LoginStats, error) {
	if a == nil {
		return LoginStats{Hourly: []LoginHourly{}, TopFailedIps: []TopFailedIP{}, TopFailedUsers: []TopFailedUser{}}, errors.New("app 未初始化")
	}
	snap, err := a.loadSSHLogs(ctx, refresh)
	if err != nil {
		return LoginStats{Hourly: []LoginHourly{}, TopFailedIps: []TopFailedIP{}, TopFailedUsers: []TopFailedUser{}}, err
	}
	if snap == nil {
		return LoginStats{Hourly: make([]LoginHourly, 24), TopFailedIps: []TopFailedIP{}, TopFailedUsers: []TopFailedUser{}}, nil
	}
	return snap.stats, nil
}

/* ------------------------------ HTTP handlers ------------------------------ */

type loginLogItem struct {
	TS         string `json:"ts"`
	Status     string `json:"status"`
	User       string `json:"user"`
	IP         string `json:"ip"`
	Port       int    `json:"port"`
	AuthMethod string `json:"authMethod"`
	PID        int    `json:"pid,omitempty"`
	Raw        string `json:"raw,omitempty"`
}

func (a *App) handleSSHLogsGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	refresh := q.Get("refresh") == "1" || q.Get("refresh") == "true"
	snap, err := a.loadSSHLogs(ctx, refresh)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 SSH 日志失败: "+err.Error())
		return
	}
	status := strings.ToLower(strings.TrimSpace(q.Get("status")))
	if status == "" {
		status = "all"
	}
	if status != "all" && status != "success" && status != "failed" {
		writeErr(w, http.StatusBadRequest, "status 必须为 all|success|failed")
		return
	}
	userFilter := strings.TrimSpace(q.Get("user"))
	ipFilter := strings.TrimSpace(q.Get("ip"))
	search := strings.ToLower(strings.TrimSpace(q.Get("q")))
	fromT, toT, hasFrom, hasTo, ferr := parseDateRange(q.Get("from"), q.Get("to"))
	if ferr != nil {
		writeErr(w, http.StatusBadRequest, ferr.Error())
		return
	}
	page := atoiSafe(q.Get("page"))
	if page < 1 {
		page = 1
	}
	pageSize := atoiSafe(q.Get("pageSize"))
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 500 {
		pageSize = 500
	}
	// raw 原文默认随记录返回（verify 与前端排查需要；请求 raw=0 可省略）
	includeRaw := q.Get("raw") != "0" && q.Get("raw") != "false"

	// Filter; newest first.
	matched := make([]SSHLoginRecord, 0, len(snap.records))
	for _, rec := range snap.records {
		if status != "all" && rec.Status != status {
			continue
		}
		if userFilter != "" && !strings.EqualFold(rec.User, userFilter) {
			continue
		}
		if ipFilter != "" && rec.IP != ipFilter && !strings.HasPrefix(rec.IP, ipFilter) {
			continue
		}
		if search != "" {
			if !strings.Contains(strings.ToLower(rec.User), search) &&
				!strings.Contains(strings.ToLower(rec.IP), search) &&
				!strings.Contains(strings.ToLower(rec.Raw), search) {
				continue
			}
		}
		if hasFrom || hasTo {
			t, perr := time.Parse(time.RFC3339, rec.TS)
			if perr != nil {
				continue
			}
			if hasFrom && t.Before(fromT) {
				continue
			}
			if hasTo && !t.Before(toT) {
				continue
			}
		}
		matched = append(matched, rec)
	}
	// Reverse to newest first (stable for equal timestamps).
	for i, j := 0, len(matched)-1; i < j; i, j = i+1, j-1 {
		matched[i], matched[j] = matched[j], matched[i]
	}
	total := len(matched)
	start := (page - 1) * pageSize
	if start > total {
		start = total
	}
	end := start + pageSize
	if end > total {
		end = total
	}
	items := make([]loginLogItem, 0, end-start)
	for _, rec := range matched[start:end] {
		it := loginLogItem{
			TS: rec.TS, Status: rec.Status, User: rec.User, IP: rec.IP, Port: rec.Port,
			AuthMethod: rec.AuthMethod, PID: rec.PID,
		}
		if includeRaw {
			it.Raw = rec.Raw
		}
		items = append(items, it)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": total, "page": page, "pageSize": pageSize,
		"source": snap.source, "refreshAt": nowISO(),
	})
}

// parseDateRange parses YYYY-MM-DD from/to values into [from, to+1day) in local time.
func parseDateRange(from, to string) (fromT, toT time.Time, hasFrom, hasTo bool, err error) {
	loc := time.Now().Location()
	if s := strings.TrimSpace(from); s != "" {
		t, perr := time.ParseInLocation("2006-01-02", s, loc)
		if perr != nil {
			return time.Time{}, time.Time{}, false, false, errors.New("from 日期格式应为 YYYY-MM-DD")
		}
		fromT = t
		hasFrom = true
	}
	if s := strings.TrimSpace(to); s != "" {
		t, perr := time.ParseInLocation("2006-01-02", s, loc)
		if perr != nil {
			return time.Time{}, time.Time{}, false, false, errors.New("to 日期格式应为 YYYY-MM-DD")
		}
		toT = t.AddDate(0, 0, 1)
		hasTo = true
	}
	return fromT, toT, hasFrom, hasTo, nil
}

func (a *App) handleSSHStatsGet(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	st, err := a.loginStats(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "统计 SSH 登录日志失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// sshPortsFromConfig extracts configured sshd ports as ints (defaults to [22]).
func (a *App) sshPortsFromConfig(ctx context.Context) []int {
	m, err := a.EffectiveSSHDConfig(ctx)
	if err != nil {
		return []int{22}
	}
	out := []int{}
	for _, p := range m["port"] {
		if n, e := strconv.Atoi(strings.TrimSpace(p)); e == nil && n > 0 && n < 65536 {
			out = appendUniqueInt(out, n)
		}
	}
	if len(out) == 0 {
		out = []int{22}
	}
	sort.Ints(out)
	return out
}

func appendUniqueInt(list []int, v int) []int {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}
