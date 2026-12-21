package servershield

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime"
	"sort"
	"strings"
	"time"
)

// DetectSummary aggregates finding counts and the 0..100 security score.
type DetectSummary struct {
	High      int `json:"high"`
	Medium    int `json:"medium"`
	Low       int `json:"low"`
	Info      int `json:"info"`
	Total     int `json:"total"`
	Dismissed int `json:"dismissed"`
	Score     int `json:"score"`
}

// DetectScanItem is one row of GET /detect/scans.
type DetectScanItem struct {
	ID         string        `json:"id"`
	Status     string        `json:"status,omitempty"`
	StartedAt  string        `json:"startedAt"`
	FinishedAt string        `json:"finishedAt"`
	Summary    DetectSummary `json:"summary"`
}

// detectAllTypes is the ordered default list of scan types.
func detectAllTypes() []string {
	return []string{"exposure", "weak-password", "web-files", "baseline", "cron", "malware"}
}

func detectNormalizeTypes(requested []string) ([]string, error) {
	if len(requested) == 0 {
		return detectAllTypes(), nil
	}
	valid := map[string]bool{}
	for _, t := range detectAllTypes() {
		valid[t] = true
	}
	seen := map[string]bool{}
	out := []string{}
	for _, t := range requested {
		t = strings.ToLower(strings.TrimSpace(t))
		if t == "" || seen[t] {
			continue
		}
		if !valid[t] {
			return nil, fmt.Errorf("未知的检测类型：%s", t)
		}
		seen[t] = true
		out = append(out, t)
	}
	return out, nil
}

// computeDetectSummary computes counts and score for the given (non-dismissed)
// findings.
func computeDetectSummary(findings []Finding) DetectSummary {
	s := DetectSummary{Total: len(findings)}
	for _, f := range findings {
		switch f.Severity {
		case "high":
			s.High++
		case "medium":
			s.Medium++
		case "low":
			s.Low++
		default:
			s.Info++
		}
	}
	s.Score = detectScore(s.High, s.Medium, s.Low)
	return s
}

func detectScore(high, medium, low int) int {
	score := 100 - (high*20 + medium*10 + low*3)
	if score < 0 {
		score = 0
	}
	if score > 100 {
		score = 100
	}
	return score
}

func detectSeverityRank(sev string) int {
	switch sev {
	case "high":
		return 0
	case "medium":
		return 1
	case "low":
		return 2
	default:
		return 3
	}
}

// sortFindings orders findings by severity high > medium > low > info.
func sortFindings(findings []Finding) {
	sort.SliceStable(findings, func(i, j int) bool {
		ri, rj := detectSeverityRank(findings[i].Severity), detectSeverityRank(findings[j].Severity)
		if ri != rj {
			return ri < rj
		}
		if findings[i].Type != findings[j].Type {
			return findings[i].Type < findings[j].Type
		}
		return findings[i].ID < findings[j].ID
	})
}

// detectFilterDismissed splits findings into visible and dismissed sets.
func detectFilterDismissed(findings []Finding, dismissed map[string]bool) (visible []Finding, dismissedCount int) {
	visible = []Finding{}
	for _, f := range findings {
		if dismissed != nil && dismissed[f.ID] {
			dismissedCount++
			continue
		}
		visible = append(visible, f)
	}
	return visible, dismissedCount
}

// detectInput carries probe outputs gathered by the App layer.
type detectInput struct {
	root          string
	ssOutput      string
	psOutput      string
	crontabOutput string
	sitesJSON     string
	hardening     []HardeningCheck
}

// runDetectChecks runs the selected pure check functions and returns all
// (undismissed and not yet filtered) findings sorted by severity.
func runDetectChecks(types []string, in detectInput) []Finding {
	var all []Finding
	for _, typ := range types {
		var fs []Finding
		switch typ {
		case "exposure":
			fs = detectExposure(in.root, nil, in.ssOutput)
		case "weak-password":
			fs = detectWeakPasswords(in.root)
		case "web-files":
			fs = detectWebFiles(in.root, in.sitesJSON)
		case "baseline":
			fs = baselineFindings(in.hardening)
		case "cron":
			fs = detectCron(in.root, in.crontabOutput)
		case "malware":
			fs = detectMalware(in.root, in.psOutput)
		}
		all = append(all, fs...)
	}
	sortFindings(all)
	if all == nil {
		all = []Finding{}
	}
	return all
}

// collectDetectInput gathers host command outputs and settings.
func (a *App) collectDetectInput(ctx context.Context, types []string) detectInput {
	in := detectInput{root: a.root}
	if ctx == nil {
		ctx = context.Background()
	}
	goos := runtime.GOOS
	if info := a.osInfo(); info.GOOS != "" {
		goos = strings.ToLower(info.GOOS)
	}
	needs := map[string]bool{}
	for _, t := range types {
		needs[t] = true
	}
	if goos != "windows" {
		if needs["exposure"] {
			res := a.run(ctx, "ss", "-ltnup")
			in.ssOutput = res.Stdout
		}
		if needs["malware"] {
			res := a.run(ctx, "ps", "-eo", "pid,user,args")
			in.psOutput = res.Stdout
		}
		if needs["cron"] {
			res := a.shell(ctx, "crontab -l 2>/dev/null", 5*time.Second)
			if res.ExitCode == 0 {
				in.crontabOutput = res.Stdout
			}
		}
	}
	if needs["web-files"] {
		if v, ok := a.detectGetSetting(ctx, "sites"); ok {
			in.sitesJSON = v
		}
	}
	if needs["baseline"] {
		in.hardening = a.collectHardeningChecks(ctx)
	}
	return in
}

func (a *App) detectGetSetting(ctx context.Context, key string) (string, bool) {
	if a.db == nil {
		return "", false
	}
	rows, err := a.db.QueryContext(ctx, "SELECT value FROM ss_settings WHERE key = ?", key)
	if err != nil {
		return "", false
	}
	defer rows.Close()
	if rows.Next() {
		var v string
		if err := rows.Scan(&v); err == nil {
			return v, true
		}
	}
	return "", false
}

func (a *App) detectDismissedSet(ctx context.Context) map[string]bool {
	out := map[string]bool{}
	if a.db == nil {
		return out
	}
	rows, err := a.db.QueryContext(ctx, "SELECT check_id FROM ss_dismissed")
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil && id != "" {
			out[id] = true
		}
	}
	return out
}

func (a *App) detectProtectionEnabled(ctx context.Context) bool {
	v, ok := a.detectGetSetting(ctx, "protection_enabled")
	if !ok {
		return true
	}
	t := strings.TrimSpace(strings.ToLower(v))
	return t != "false" && t != "0"
}

// detectRun executes a scan, persists it (unless dryRun) and raises an alert
// when high findings are present.
func (a *App) detectRun(ctx context.Context, types []string, dryRun bool) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	in := a.collectDetectInput(ctx, types)
	all := runDetectChecks(types, in)
	dismissed := a.detectDismissedSet(ctx)
	visible, dismissedCount := detectFilterDismissed(all, dismissed)
	summary := computeDetectSummary(visible)
	summary.Dismissed = dismissedCount
	startedAt := nowISO()
	scanID := newID("scan")
	finishedAt := nowISO()

	if !dryRun {
		if a.db == nil {
			return nil, fmt.Errorf("数据库不可用")
		}
		summaryJSON, _ := json.Marshal(summary)
		findingsJSON, _ := json.Marshal(all)
		if _, err := a.db.ExecContext(ctx,
			`INSERT INTO ss_scans(id, kind, status, summary_json, findings_json, started_at, finished_at) VALUES (?, 'detect', 'done', ?, ?, ?, ?)`,
			scanID, string(summaryJSON), string(findingsJSON), startedAt, finishedAt); err != nil {
			return nil, fmt.Errorf("保存检测结果失败：%v", err)
		}
		a.hdDetectAudit(ctx, fmt.Sprintf("运行安全检测：%s（发现 %d 项问题，评分 %d）", strings.Join(types, "/"), summary.Total, summary.Score),
			map[string]any{"scanId": scanID, "types": types, "summary": summary})
		if summary.High > 0 && a.detectProtectionEnabled(ctx) {
			a.alert(ctx, "detect", "high",
				fmt.Sprintf("安全检测发现 %d 项高危问题", summary.High),
				fmt.Sprintf("安全检测（%s）共发现 %d 项高危、%d 项中危问题，安全评分 %d，请及时处理。", strings.Join(types, "/"), summary.High, summary.Medium, summary.Score),
				"detect", scanID)
		}
	}
	return map[string]any{
		"scanId":     scanID,
		"dryRun":     dryRun,
		"summary":    summary,
		"findings":   visible,
		"startedAt":  startedAt,
		"finishedAt": finishedAt,
	}, nil
}

// detectLatest returns the most recent stored scan with current dismissals
// applied.
func (a *App) detectLatest(ctx context.Context) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	empty := map[string]any{
		"scanId":     "",
		"summary":    DetectSummary{Score: 100},
		"findings":   []Finding{},
		"startedAt":  "",
		"finishedAt": "",
	}
	if a.db == nil {
		return empty, nil
	}
	rows, err := a.db.QueryContext(ctx,
		`SELECT id, findings_json, started_at, finished_at FROM ss_scans WHERE kind = 'detect' ORDER BY started_at DESC, id DESC LIMIT 1`)
	if err != nil {
		return nil, fmt.Errorf("读取检测结果失败：%v", err)
	}
	defer rows.Close()
	if !rows.Next() {
		return empty, nil
	}
	var id, findingsJSON, startedAt, finishedAt string
	if err := rows.Scan(&id, &findingsJSON, &startedAt, &finishedAt); err != nil {
		rows.Close()
		return nil, fmt.Errorf("读取检测结果失败：%v", err)
	}
	// 单连接 SQLite：先关闭结果集再查询忽略列表，否则会占住唯一连接导致超时
	rows.Close()
	var all []Finding
	if strings.TrimSpace(findingsJSON) != "" {
		_ = json.Unmarshal([]byte(findingsJSON), &all)
	}
	sortFindings(all)
	dismissed := a.detectDismissedSet(ctx)
	visible, dismissedCount := detectFilterDismissed(all, dismissed)
	summary := computeDetectSummary(visible)
	summary.Dismissed = dismissedCount
	return map[string]any{
		"scanId":     id,
		"summary":    summary,
		"findings":   visible,
		"startedAt":  startedAt,
		"finishedAt": finishedAt,
	}, nil
}

func (a *App) detectScans(ctx context.Context) ([]DetectScanItem, error) {
	if a.db == nil {
		return []DetectScanItem{}, nil
	}
	rows, err := a.db.QueryContext(ctx,
		`SELECT id, status, summary_json, started_at, finished_at FROM ss_scans WHERE kind = 'detect' ORDER BY started_at DESC, id DESC LIMIT 50`)
	if err != nil {
		return nil, fmt.Errorf("读取检测历史失败：%v", err)
	}
	defer rows.Close()
	items := []DetectScanItem{}
	for rows.Next() {
		var it DetectScanItem
		var summaryJSON string
		if err := rows.Scan(&it.ID, &it.Status, &summaryJSON, &it.StartedAt, &it.FinishedAt); err != nil {
			continue
		}
		if strings.TrimSpace(summaryJSON) != "" {
			_ = json.Unmarshal([]byte(summaryJSON), &it.Summary)
		}
		items = append(items, it)
	}
	return items, nil
}

func (a *App) detectIgnored(ctx context.Context) ([]map[string]any, error) {
	items := []map[string]any{}
	if a.db == nil {
		return items, nil
	}
	rows, err := a.db.QueryContext(ctx, `SELECT id, check_id, created_at FROM ss_dismissed ORDER BY created_at DESC`)
	if err != nil {
		return nil, fmt.Errorf("读取忽略列表失败：%v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, checkID, createdAt string
		if err := rows.Scan(&id, &checkID, &createdAt); err != nil {
			continue
		}
		items = append(items, map[string]any{"id": id, "findingId": checkID, "createdAt": createdAt})
	}
	return items, nil
}

func (a *App) detectDismiss(ctx context.Context, findingID string) (string, error) {
	if a.db == nil {
		return "", fmt.Errorf("数据库不可用")
	}
	if _, err := a.db.ExecContext(ctx, `DELETE FROM ss_dismissed WHERE check_id = ?`, findingID); err != nil {
		return "", fmt.Errorf("保存忽略项失败：%v", err)
	}
	id := newID("dis")
	if _, err := a.db.ExecContext(ctx,
		`INSERT INTO ss_dismissed(id, check_id, created_at) VALUES (?, ?, ?)`,
		id, findingID, nowISO()); err != nil {
		return "", fmt.Errorf("保存忽略项失败：%v", err)
	}
	return id, nil
}

func (a *App) detectUndismiss(ctx context.Context, findingID string) (int64, error) {
	if a.db == nil {
		return 0, fmt.Errorf("数据库不可用")
	}
	res, err := a.db.ExecContext(ctx, `DELETE FROM ss_dismissed WHERE check_id = ?`, findingID)
	if err != nil {
		return 0, fmt.Errorf("取消忽略失败：%v", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

func (a *App) hdDetectAudit(ctx context.Context, message string, meta map[string]any) {
	if a == nil {
		return
	}
	a.audit("shield-detect", message, "", "", meta)
}
