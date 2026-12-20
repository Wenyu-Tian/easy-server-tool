package api

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- constants (aligned with Node lib/batch/runner.mjs) ---------------- */

const (
	batchMaxHistory       = 50
	batchDefaultTimeoutMs = 15000
	batchMaxTimeoutMs     = 120000
	batchMinTimeoutMs     = 100
	batchDefaultConcur    = 8
	batchMaxConcurrency   = 16
	batchStdoutLimit      = 200 * 1024
	batchStderrLimit      = 64 * 1024
	batchMaxCommandLen    = 16000
	batchMaxHosts         = 200
)

/* ---------------- JSON model ---------------- */

type batchHostResult struct {
	HostID     string `json:"hostId"`
	HostName   string `json:"hostName"`
	Host       string `json:"host"`
	Status     string `json:"status"` // pending | running | success | error | timeout
	ExitCode   *int   `json:"exitCode,omitempty"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	Error      string `json:"error,omitempty"`
	StartedAt  string `json:"startedAt,omitempty"`
	EndedAt    string `json:"endedAt,omitempty"`
	DurationMs *int64 `json:"durationMs,omitempty"`
}

type batchExecution struct {
	ID          string            `json:"id"`
	Command     string            `json:"command"`
	StartedAt   string            `json:"startedAt"`
	EndedAt     string            `json:"endedAt,omitempty"`
	Status      string            `json:"status"` // running | done | canceled
	Total       int               `json:"total"`
	Finished    int               `json:"finished"`
	TimeoutMs   int               `json:"timeoutMs"`
	Concurrency int               `json:"concurrency"`
	DurationMs  *int64            `json:"durationMs,omitempty"`
	Canceled    bool              `json:"canceled,omitempty"`
	Interrupted bool              `json:"interrupted,omitempty"`
	Results     []batchHostResult `json:"results"`
}

type batchCounts struct {
	Success int `json:"success"`
	Error   int `json:"error"`
	Timeout int `json:"timeout"`
	Running int `json:"running"`
	Pending int `json:"pending"`
}

type batchHostSummary struct {
	HostID     string `json:"hostId"`
	HostName   string `json:"hostName"`
	Host       string `json:"host"`
	Status     string `json:"status"`
	ExitCode   *int   `json:"exitCode,omitempty"`
	DurationMs *int64 `json:"durationMs,omitempty"`
	Error      string `json:"error,omitempty"`
}

type batchExecutionSummary struct {
	ID          string             `json:"id"`
	Command     string             `json:"command"`
	StartedAt   string             `json:"startedAt"`
	EndedAt     string             `json:"endedAt,omitempty"`
	Status      string             `json:"status"`
	Total       int                `json:"total"`
	Finished    int                `json:"finished"`
	TimeoutMs   int                `json:"timeoutMs"`
	Concurrency int                `json:"concurrency"`
	DurationMs  *int64             `json:"durationMs,omitempty"`
	Canceled    bool               `json:"canceled,omitempty"`
	Counts      batchCounts        `json:"counts"`
	Hosts       []batchHostSummary `json:"hosts"`
}

func batchSummaryOf(e *batchExecution) batchExecutionSummary {
	s := batchExecutionSummary{
		ID: e.ID, Command: e.Command, StartedAt: e.StartedAt, EndedAt: e.EndedAt,
		Status: e.Status, Total: e.Total, Finished: e.Finished,
		TimeoutMs: e.TimeoutMs, Concurrency: e.Concurrency,
		DurationMs: e.DurationMs, Canceled: e.Canceled,
		Hosts: make([]batchHostSummary, 0, len(e.Results)),
	}
	for _, r := range e.Results {
		switch r.Status {
		case "success":
			s.Counts.Success++
		case "error":
			s.Counts.Error++
		case "timeout":
			s.Counts.Timeout++
		case "running":
			s.Counts.Running++
		case "pending":
			s.Counts.Pending++
		}
		s.Hosts = append(s.Hosts, batchHostSummary{
			HostID: r.HostID, HostName: r.HostName, Host: r.Host, Status: r.Status,
			ExitCode: r.ExitCode, DurationMs: r.DurationMs, Error: r.Error,
		})
	}
	return s
}

func cloneExecution(e *batchExecution) *batchExecution {
	c := *e
	c.Results = make([]batchHostResult, len(e.Results))
	copy(c.Results, e.Results)
	return &c
}

/* ---------------- runtime state ---------------- */

type batchActive struct {
	mu       sync.Mutex
	canceled bool
	conns    map[*sshpkg.Conn]struct{}
}

func (a *batchActive) isCanceled() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.canceled
}

func (a *batchActive) addConn(c *sshpkg.Conn) {
	a.mu.Lock()
	a.conns[c] = struct{}{}
	a.mu.Unlock()
}

func (a *batchActive) removeConn(c *sshpkg.Conn) {
	a.mu.Lock()
	delete(a.conns, c)
	a.mu.Unlock()
}

func (a *batchActive) cancel() {
	a.mu.Lock()
	a.canceled = true
	conns := make([]*sshpkg.Conn, 0, len(a.conns))
	for c := range a.conns {
		conns = append(conns, c)
	}
	a.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

type opsState struct {
	srv *Server

	mu         sync.Mutex
	executions map[string]*batchExecution
	active     map[string]*batchActive
}

func newOpsState(s *Server) *opsState {
	st := &opsState{
		srv:        s,
		executions: make(map[string]*batchExecution),
		active:     make(map[string]*batchActive),
	}
	st.loadHistory()
	return st
}

func (st *opsState) persist(e *batchExecution) {
	if st.srv == nil || st.srv.DB == nil {
		return
	}
	b, err := json.Marshal(e)
	if err != nil {
		log.Printf("[batch] 序列化历史失败: %v", err)
		return
	}
	if err := st.srv.DB.SaveBatchHistory(e.ID, e.StartedAt, string(b)); err != nil {
		log.Printf("[batch] 写入历史失败: %v", err)
	}
}

func (st *opsState) trimLocked() {
	if len(st.executions) <= batchMaxHistory {
		return
	}
	list := make([]*batchExecution, 0, len(st.executions))
	for _, e := range st.executions {
		list = append(list, e)
	}
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].StartedAt != list[j].StartedAt {
			return list[i].StartedAt < list[j].StartedAt
		}
		return list[i].ID < list[j].ID
	})
	for len(list) > batchMaxHistory {
		delete(st.executions, list[0].ID)
		list = list[1:]
	}
}

// loadHistory loads persisted executions from SQLite and marks interrupted running ones.
func (st *opsState) loadHistory() {
	if st.srv == nil || st.srv.DB == nil {
		return
	}
	entries, err := st.srv.DB.ListBatchHistory()
	if err != nil {
		log.Printf("[batch] 读取历史失败: %v", err)
		return
	}
	for _, row := range entries {
		var e batchExecution
		if err := json.Unmarshal([]byte(row.Payload), &e); err != nil || e.ID == "" {
			continue
		}
		if _, ok := st.executions[e.ID]; ok {
			continue
		}
		if e.Status == "running" {
			e.Status = "done"
			if e.EndedAt == "" {
				e.EndedAt = store.NowISO()
			}
			e.Interrupted = true
			finished := 0
			for i := range e.Results {
				r := &e.Results[i]
				if r.Status == "pending" || r.Status == "running" {
					r.Status = "error"
					if r.Error == "" {
						r.Error = "服务重启，任务已中断"
					}
					if r.EndedAt == "" {
						r.EndedAt = e.EndedAt
					}
				}
				if r.Status != "pending" && r.Status != "running" {
					finished++
				}
			}
			e.Finished = finished
		}
		if e.Results == nil {
			e.Results = []batchHostResult{}
		}
		st.executions[e.ID] = &e
	}
	st.trimLocked()
}

func (st *opsState) get(id string) *batchExecution {
	st.mu.Lock()
	defer st.mu.Unlock()
	e := st.executions[id]
	if e == nil {
		return nil
	}
	return cloneExecution(e)
}

func (st *opsState) list(limit int) []batchExecutionSummary {
	if limit <= 0 {
		limit = 20
	}
	if limit > batchMaxHistory {
		limit = batchMaxHistory
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	all := make([]*batchExecution, 0, len(st.executions))
	for _, e := range st.executions {
		all = append(all, cloneExecution(e))
	}
	sort.SliceStable(all, func(i, j int) bool {
		if all[i].StartedAt != all[j].StartedAt {
			return all[i].StartedAt > all[j].StartedAt
		}
		return all[i].ID > all[j].ID
	})
	if len(all) > limit {
		all = all[:limit]
	}
	out := make([]batchExecutionSummary, 0, len(all))
	for _, e := range all {
		out = append(out, batchSummaryOf(e))
	}
	return out
}

/* ---------------- helpers ---------------- */

// truncateOutput cuts s to limit bytes and appends a truncation hint.
func truncateOutput(s string, limit int, truncated bool) string {
	if len(s) <= limit && !truncated {
		return s
	}
	if len(s) > limit {
		s = s[:limit]
	}
	total := len(s)
	if truncated {
		total = len(s) + 1 // actual output was longer; exact size unknown
	}
	return fmt.Sprintf("%s\n…[输出过长已截断，共 %d 字节]", s, total)
}

func parseBatchNumber(v *float64) (float64, bool) {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v <= 0 {
		return 0, false
	}
	return *v, true
}

/* ---------------- execution engine ---------------- */

func (st *opsState) start(hosts []*storeHostMeta, command string, timeoutMs, concurrency int) *batchExecution {
	results := make([]batchHostResult, len(hosts))
	for i, h := range hosts {
		results[i] = batchHostResult{
			HostID:   h.id,
			HostName: h.name,
			Host:     h.host,
			Status:   "pending",
		}
	}
	startedAt := store.NowISO()
	exec := &batchExecution{
		ID:          store.NewID("batch"),
		Command:     command,
		StartedAt:   startedAt,
		Status:      "running",
		Total:       len(results),
		Finished:    0,
		TimeoutMs:   timeoutMs,
		Concurrency: concurrency,
		Results:     results,
	}
	active := &batchActive{conns: make(map[*sshpkg.Conn]struct{})}

	st.mu.Lock()
	st.executions[exec.ID] = exec
	st.active[exec.ID] = active
	st.trimLocked()
	snap := cloneExecution(exec)
	st.mu.Unlock()
	// Persist initial running record so a crash/restart can mark it interrupted.
	st.persist(snap)

	go st.run(exec, active)
	return snap
}

type storeHostMeta struct {
	id   string
	name string
	host string
}

func (st *opsState) run(exec *batchExecution, active *batchActive) {
	startedAtMs := time.Now()

	defer func() {
		if r := recover(); r != nil {
			log.Printf("[batch] 执行异常: %v", r)
			st.mu.Lock()
			exec.Status = "done"
			if exec.EndedAt == "" {
				exec.EndedAt = store.NowISO()
			}
			for i := range exec.Results {
				r := &exec.Results[i]
				if r.Status == "pending" || r.Status == "running" {
					r.Status = "error"
					if r.Error == "" {
						r.Error = "执行器内部错误"
					}
				}
			}
			st.recountLocked(exec)
			snap := cloneExecution(exec)
			st.mu.Unlock()
			st.persist(snap)
		}
		st.mu.Lock()
		delete(st.active, exec.ID)
		st.mu.Unlock()
	}()

	workers := exec.Concurrency
	if workers > len(exec.Results) {
		workers = len(exec.Results)
	}
	if workers < 1 {
		workers = 1
	}

	var cursorMu sync.Mutex
	cursor := 0
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if active.isCanceled() {
					return
				}
				cursorMu.Lock()
				idx := cursor
				cursor++
				cursorMu.Unlock()
				if idx >= len(exec.Results) {
					return
				}
				st.runHost(exec, idx, active)
			}
		}()
	}
	wg.Wait()

	endedAt := store.NowISO()
	st.mu.Lock()
	if active.isCanceled() {
		// Unstarted pending hosts are marked canceled (aligned with Node runner).
		for i := range exec.Results {
			r := &exec.Results[i]
			if r.Status == "pending" {
				r.Status = "error"
				r.Error = "任务已取消，未执行"
				r.EndedAt = endedAt
				zero := int64(0)
				r.DurationMs = &zero
			}
		}
		exec.Status = "canceled"
		exec.Canceled = true
	} else {
		exec.Status = "done"
	}
	exec.EndedAt = endedAt
	dur := time.Since(startedAtMs).Milliseconds()
	if dur < 0 {
		dur = 0
	}
	exec.DurationMs = &dur
	st.recountLocked(exec)
	snap := cloneExecution(exec)
	st.mu.Unlock()

	st.persist(snap)
}

func (st *opsState) recountLocked(exec *batchExecution) {
	finished := 0
	for i := range exec.Results {
		r := &exec.Results[i]
		if r.Status != "pending" && r.Status != "running" {
			finished++
		}
	}
	exec.Finished = finished
}

func (st *opsState) runHost(exec *batchExecution, idx int, active *batchActive) {
	s := st.srv
	if active.isCanceled() {
		now := store.NowISO()
		zero := int64(0)
		st.mu.Lock()
		r := &exec.Results[idx]
		r.Status = "error"
		r.Error = "任务已取消，未执行"
		r.StartedAt = now
		r.EndedAt = now
		r.DurationMs = &zero
		st.recountLocked(exec)
		st.mu.Unlock()
		return
	}

	startedAtMs := time.Now()
	startedAtIso := time.UnixMilli(startedAtMs.UnixMilli()).UTC().Format("2006-01-02T15:04:05.000Z")

	st.mu.Lock()
	r := &exec.Results[idx]
	r.Status = "running"
	r.StartedAt = startedAtIso
	hostID := r.HostID
	st.mu.Unlock()

	var conn *sshpkg.Conn
	var finalStatus, finalErr, stdout, stderr string
	var exitCode *int
	stdoutTruncated, stderrTruncated := false, false

	finish := func() {
		endedMs := time.Now()
		endedIso := time.UnixMilli(endedMs.UnixMilli()).UTC().Format("2006-01-02T15:04:05.000Z")
		dur := endedMs.Sub(startedAtMs).Milliseconds()
		if dur < 0 {
			dur = 0
		}
		stdout = truncateOutput(stdout, batchStdoutLimit, stdoutTruncated)
		stderr = truncateOutput(stderr, batchStderrLimit, stderrTruncated)
		st.mu.Lock()
		r := &exec.Results[idx]
		r.Status = finalStatus
		r.Error = finalErr
		r.Stdout = stdout
		r.Stderr = stderr
		r.ExitCode = exitCode
		r.EndedAt = endedIso
		r.DurationMs = &dur
		st.recountLocked(exec)
		st.mu.Unlock()
	}

	timeout := time.Duration(exec.TimeoutMs) * time.Millisecond
	connectTimeout := timeout
	if connectTimeout > 15*time.Second {
		connectTimeout = 15 * time.Second
	}
	if connectTimeout < batchMinTimeoutMs*time.Millisecond {
		connectTimeout = batchMinTimeoutMs * time.Millisecond
	}

	conn, _, derr := s.dialHost(hostID, connectTimeout)
	if derr != nil {
		msg := derr.Error()
		switch {
		case active.isCanceled():
			finalStatus, finalErr = "error", "任务已取消，执行被中断"
		case isTimeoutErr(msg) && exec.TimeoutMs <= 15000:
			finalStatus, finalErr = "timeout", fmt.Sprintf("连接超时（%dms）", exec.TimeoutMs)
		case strings.Contains(msg, "主机不存在"):
			finalStatus, finalErr = "error", "主机不存在或已被删除"
		default:
			finalStatus, finalErr = "error", msg
		}
		finish()
		return
	}

	active.addConn(conn)
	defer func() {
		active.removeConn(conn)
		_ = conn.Close()
	}()

	if active.isCanceled() {
		finalStatus, finalErr = "error", "任务已取消，执行被中断"
		finish()
		return
	}

	elapsed := time.Since(startedAtMs)
	remaining := timeout - elapsed
	if remaining <= 0 {
		finalStatus, finalErr = "timeout", fmt.Sprintf("命令执行超时（%dms）", exec.TimeoutMs)
		finish()
		return
	}

	res, xerr := conn.Exec(exec.Command, remaining, batchStdoutLimit)
	stdout = res.Stdout
	stderr = res.Stderr
	if len(stdout) >= batchStdoutLimit {
		stdoutTruncated = true
	}
	if len(stderr) >= batchStderrLimit {
		stderrTruncated = true
	}
	if xerr != nil {
		if isTimeoutErr(xerr.Error()) {
			finalStatus, finalErr = "timeout", fmt.Sprintf("命令执行超时（%dms）", exec.TimeoutMs)
		} else if active.isCanceled() {
			finalStatus, finalErr = "error", "任务已取消，执行被中断"
			if res.Code != 0 {
				c := res.Code
				exitCode = &c
			}
		} else {
			finalStatus = "error"
			finalErr = sshpkg.DescribeError(xerr)
			if finalErr == "" {
				finalErr = xerr.Error()
			}
		}
		finish()
		return
	}

	code := res.Code
	exitCode = &code
	switch {
	case active.isCanceled():
		// Connection was force-closed while running; mirror Node cancel semantics.
		finalStatus = "error"
		finalErr = "任务已取消，执行被中断"
	case code == 0:
		finalStatus = "success"
	default:
		finalStatus = "error"
		finalErr = fmt.Sprintf("命令以退出码 %d 结束", code)
	}
	finish()
}

func isTimeoutErr(msg string) bool {
	lower := strings.ToLower(msg)
	return strings.Contains(msg, "命令执行超时") || strings.Contains(msg, "超时") ||
		strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline exceeded") ||
		strings.Contains(lower, "i/o timeout")
}

/* ---------------- HTTP handlers ---------------- */

type batchRunRequest struct {
	HostIDs     []string `json:"hostIds"`
	Command     string   `json:"command"`
	TimeoutMs   *float64 `json:"timeoutMs"`
	Concurrency *float64 `json:"concurrency"`
}

func (s *Server) handleBatchRun(w http.ResponseWriter, r *http.Request) {
	var req batchRunRequest
	if err := readJSONBody(r, &req); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	hostIDs := make([]string, 0, len(req.HostIDs))
	seen := make(map[string]struct{}, len(req.HostIDs))
	for _, raw := range req.HostIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		hostIDs = append(hostIDs, id)
	}
	if len(hostIDs) == 0 {
		writeErr(w, 400, "请至少选择一台目标主机")
		return
	}
	if len(hostIDs) > batchMaxHosts {
		writeErr(w, 400, fmt.Sprintf("一次最多对 %d 台主机执行命令", batchMaxHosts))
		return
	}
	if strings.TrimSpace(req.Command) == "" {
		writeErr(w, 400, "执行命令不能为空")
		return
	}
	if len([]rune(req.Command)) > batchMaxCommandLen {
		writeErr(w, 400, fmt.Sprintf("命令过长（最多 %d 个字符）", batchMaxCommandLen))
		return
	}

	timeoutMs := batchDefaultTimeoutMs
	if v, ok := parseBatchNumber(req.TimeoutMs); ok {
		timeoutMs = int(math.Round(v))
		timeoutMs = clampInt(timeoutMs, batchMinTimeoutMs, batchMaxTimeoutMs)
	}
	concurrency := batchDefaultConcur
	if v, ok := parseBatchNumber(req.Concurrency); ok {
		concurrency = int(math.Round(v))
		concurrency = clampInt(concurrency, 1, batchMaxConcurrency)
	}

	metas := make([]*storeHostMeta, 0, len(hostIDs))
	names := make(map[string]string, len(hostIDs))
	var missing []string
	for _, id := range hostIDs {
		h, err := s.DB.GetHostPublic(id)
		if err != nil {
			writeErr(w, 500, "读取主机列表失败")
			return
		}
		if h == nil {
			missing = append(missing, id)
			continue
		}
		names[id] = h.Name
		metas = append(metas, &storeHostMeta{id: h.ID, name: h.Name, host: h.Host})
	}
	if len(missing) > 0 {
		show := missing
		suffix := ""
		if len(show) > 3 {
			show = show[:3]
			suffix = " 等"
		}
		writeErr(w, 400, "主机不存在或已被删除："+strings.Join(show, "、")+suffix)
		return
	}

	exec := s.ops.start(metas, req.Command, timeoutMs, concurrency)

	// Audit at start time (aligned with Node route app/api/batch/run).
	preview := strings.Join(strings.Fields(req.Command), " ")
	previewRunes := []rune(preview)
	ellipsis := ""
	if len(previewRunes) > 60 {
		previewRunes = previewRunes[:60]
		ellipsis = "…"
	}
	preview = string(previewRunes)
	firstID, firstName := hostIDs[0], names[hostIDs[0]]
	hostName := fmt.Sprintf("%s 等 %d 台", firstName, len(hostIDs))
	if len(hostIDs) == 1 {
		hostName = firstName
	}
	metaIDs := hostIDs
	if len(metaIDs) > 20 {
		metaIDs = metaIDs[:20]
	}
	metaNames := make([]string, 0, len(metaIDs))
	for _, id := range metaIDs {
		metaNames = append(metaNames, names[id])
	}
	cmdPreview := []rune(req.Command)
	if len(cmdPreview) > 300 {
		cmdPreview = cmdPreview[:300]
	}
	s.audit("command", fmt.Sprintf("批量执行: %s%s (%d 台主机)", preview, ellipsis, len(hostIDs)), firstID, hostName, map[string]any{
		"action":      "batch-run",
		"executionId": exec.ID,
		"total":       len(hostIDs),
		"success":     0,
		"error":       0,
		"timeout":     0,
		"hostCount":   len(hostIDs),
		"hostIds":     metaIDs,
		"hostNames":   metaNames,
		"timeoutMs":   timeoutMs,
		"concurrency": concurrency,
		"command":     string(cmdPreview),
	})

	writeJSON(w, http.StatusAccepted, map[string]any{
		"executionId": exec.ID,
		"execution":   exec,
	})
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (s *Server) handleBatchList(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > batchMaxHistory {
		limit = batchMaxHistory
	}
	writeJSON(w, 200, map[string]any{"executions": s.ops.list(limit)})
}

func (s *Server) handleBatchGet(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少任务 ID")
		return
	}
	exec := s.ops.get(id)
	if exec == nil {
		writeErr(w, 404, "执行任务不存在（可能服务已重启或历史已过期）")
		return
	}
	writeJSON(w, 200, map[string]any{"execution": exec})
}

func (s *Server) handleBatchCancel(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少任务 ID")
		return
	}
	s.ops.mu.Lock()
	exec := s.ops.executions[id]
	if exec == nil {
		s.ops.mu.Unlock()
		writeErr(w, 404, "执行任务不存在")
		return
	}
	active := s.ops.active[id]
	if exec.Status != "running" {
		snap := batchSummaryOf(cloneExecution(exec))
		s.ops.mu.Unlock()
		writeJSON(w, 200, map[string]any{
			"ok":          true,
			"canceled":    false,
			"alreadyDone": true,
			"execution":   snap,
		})
		return
	}
	exec.Canceled = true
	snap := batchSummaryOf(cloneExecution(exec))
	s.ops.mu.Unlock()

	if active != nil {
		active.cancel()
	}
	writeJSON(w, 200, map[string]any{
		"ok":          true,
		"canceled":    true,
		"alreadyDone": false,
		"execution":   snap,
	})
}
