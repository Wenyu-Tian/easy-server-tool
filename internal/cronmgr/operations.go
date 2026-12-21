package cronmgr

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ API models ------------------------------ */

// ScheduleInfo describes a task's schedule.
type ScheduleInfo struct {
	Cron       string `json:"cron,omitempty"`
	OnCalendar string `json:"onCalendar"`
	Normalized string `json:"normalized,omitempty"`
	Human      string `json:"human,omitempty"`
}

// LastRunInfo summarizes the last known execution of a task.
type LastRunInfo struct {
	TS       string `json:"ts"`
	ExitCode *int   `json:"exitCode,omitempty"`
	Result   string `json:"result,omitempty"`
}

// TaskInfo is the public view of a managed cron task.
type TaskInfo struct {
	Name         string       `json:"name"`
	Unit         string       `json:"unit"`
	DisplayName  string       `json:"displayName"`
	Description  string       `json:"description,omitempty"`
	Schedule     ScheduleInfo `json:"schedule"`
	Command      string       `json:"command"`
	User         string       `json:"user"`
	Enabled      bool         `json:"enabled"`
	ActiveState  string       `json:"activeState"`
	Status       string       `json:"status"`
	NextRun      string       `json:"nextRun,omitempty"`
	LastRun      *LastRunInfo `json:"lastRun,omitempty"`
	ServiceState string       `json:"serviceState,omitempty"`
	TimeoutSec   int          `json:"timeoutSec,omitempty"`
	CreatedAt    string       `json:"createdAt,omitempty"`
	UpdatedAt    string       `json:"updatedAt,omitempty"`
}

// CrontabEntry groups parsed lines of one user's crontab.
type CrontabEntry struct {
	User  string     `json:"user"`
	Lines []CronLine `json:"lines"`
}

// EtcCronDFile groups parsed lines of one /etc/cron.d file.
type EtcCronDFile struct {
	File  string     `json:"file"`
	Lines []CronLine `json:"lines"`
}

// SystemCron is the read-only view of system crontabs.
type SystemCron struct {
	RootCrontab  []string       `json:"rootCrontab"`
	UserCrontabs []CrontabEntry `json:"userCrontabs"`
	EtcCronD     []EtcCronDFile `json:"etcCronD"`
}

// CronService describes the host cron daemon state.
type CronService struct {
	Active       bool   `json:"active"`
	Enabled      bool   `json:"enabled"`
	ActiveState  string `json:"activeState,omitempty"`
	EnabledState string `json:"enabledState,omitempty"`
}

// TasksResponse is returned by GET /tasks.
type TasksResponse struct {
	HostID        string      `json:"hostId"`
	Tasks         []TaskInfo  `json:"tasks"`
	SystemCron    SystemCron  `json:"systemCron"`
	CronService   CronService `json:"cronService"`
	SystemdTimers int         `json:"systemdTimers"`
}

// SystemCronResponse is returned by GET /system-cron.
type SystemCronResponse struct {
	Crontabs []CrontabEntry `json:"crontabs"`
	EtcCronD []EtcCronDFile `json:"etcCronD"`
	Errors   []string       `json:"errors,omitempty"`
}

// TaskDetailResponse is returned by GET /tasks/detail.
type TaskDetailResponse struct {
	Task           TaskInfo     `json:"task"`
	TimerContent   string       `json:"timerContent"`
	ServiceContent string       `json:"serviceContent"`
	RecentLogs     []string     `json:"recentLogs"`
	LastRuns       []JournalRun `json:"lastRuns"`
}

// RunNowResult is the outcome of an immediate execution.
type RunNowResult struct {
	Success    bool   `json:"success"`
	ExitCode   int    `json:"exitCode"`
	Result     string `json:"result,omitempty"`
	Output     string `json:"output"`
	DurationMs int64  `json:"durationMs"`
	TS         string `json:"ts"`
}

// ActionResponse is returned by POST /tasks/action.
type ActionResponse struct {
	OK           bool      `json:"ok"`
	Action       string    `json:"action"`
	Output       string    `json:"output,omitempty"`
	ActiveState  string    `json:"activeState,omitempty"`
	EnabledState string    `json:"enabledState,omitempty"`
	Task         *TaskInfo `json:"task,omitempty"`
}

/* ------------------------------ system cron parsing ------------------------------ */

func splitLines(s string) []string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if s == "" {
		return []string{}
	}
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		out = append(out, l)
	}
	for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
		out = out[:len(out)-1]
	}
	return out
}

func nonEmptyLines(s string) []string {
	out := make([]string, 0)
	for _, l := range splitLines(s) {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}

func parseSystemCronParts(p *sectionParser) (SystemCron, CronService, int) {
	sc := SystemCron{
		RootCrontab:  []string{},
		UserCrontabs: []CrontabEntry{},
		EtcCronD:     []EtcCronDFile{},
	}
	cs := CronService{
		ActiveState:  p.marker("CRON_ACTIVE"),
		EnabledState: p.marker("CRON_ENABLED"),
	}
	cs.Active = cs.ActiveState == "active" || cs.ActiveState == "reloading"
	cs.Enabled = cs.EnabledState == "enabled" || cs.EnabledState == "enabled-runtime"
	timers, _ := strconv.Atoi(strings.TrimSpace(p.marker("SYSTEMD_TIMERS")))

	rootTab, _ := decodeBase64(p.marker("ROOT_TAB"))
	spool := parseFileSections(p.section("SPOOL"), "NEBULA_SPOOL_FILE")
	// Prefer the spool copy of root's crontab if `crontab -l -u root` failed.
	if strings.TrimSpace(rootTab) == "" {
		for _, f := range spool {
			if f.Name == "root" && strings.TrimSpace(f.Content) != "" {
				rootTab = f.Content
				break
			}
		}
	}
	sc.RootCrontab = nonEmptyLines(rootTab)
	if sc.RootCrontab == nil {
		sc.RootCrontab = []string{}
	}
	for _, f := range spool {
		if f.Name == "root" {
			continue
		}
		lines := ParseCronLines(f.Content, false)
		if lines == nil {
			lines = []CronLine{}
		}
		sc.UserCrontabs = append(sc.UserCrontabs, CrontabEntry{User: f.Name, Lines: lines})
	}
	sort.Slice(sc.UserCrontabs, func(i, j int) bool { return sc.UserCrontabs[i].User < sc.UserCrontabs[j].User })
	for _, f := range parseFileSections(p.section("CROND"), "NEBULA_CROND_FILE") {
		lines := ParseCronLines(f.Content, true)
		if lines == nil {
			lines = []CronLine{}
		}
		sc.EtcCronD = append(sc.EtcCronD, EtcCronDFile{File: f.Name, Lines: lines})
	}
	sort.Slice(sc.EtcCronD, func(i, j int) bool { return sc.EtcCronD[i].File < sc.EtcCronD[j].File })
	return sc, cs, timers
}

// FetchSystemCron returns the read-only system crontab view.
func FetchSystemCron(r Runner) (*SystemCronResponse, error) {
	p, _, err := execChecked(r, buildSystemCronScript(), 25*time.Second)
	if err != nil {
		return nil, err
	}
	sc, _, _ := parseSystemCronParts(p)
	resp := &SystemCronResponse{
		Crontabs: make([]CrontabEntry, 0, 1+len(sc.UserCrontabs)),
		EtcCronD: sc.EtcCronD,
	}
	errs := make([]string, 0)
	rootLines := ParseCronLines(strings.Join(sc.RootCrontab, "\n"), false)
	if rootLines == nil {
		rootLines = []CronLine{}
	}
	resp.Crontabs = append(resp.Crontabs, CrontabEntry{User: "root", Lines: rootLines})
	resp.Crontabs = append(resp.Crontabs, sc.UserCrontabs...)
	if resp.EtcCronD == nil {
		resp.EtcCronD = []EtcCronDFile{}
	}
	if len(errs) > 0 {
		resp.Errors = errs
	}
	return resp, nil
}

/* ------------------------------ task state parsing ------------------------------ */

type timerListEntry struct {
	Next      int64  `json:"next"`
	Last      int64  `json:"last"`
	Unit      string `json:"unit"`
	Activates string `json:"activates"`
}

func parseTimerJSON(section string) map[string]timerListEntry {
	out := map[string]timerListEntry{}
	text := strings.TrimSpace(section)
	if text == "" {
		return out
	}
	// Tolerate leading noise before the JSON array.
	if idx := strings.Index(text, "["); idx > 0 {
		text = text[idx:]
	}
	if idx := strings.LastIndex(text, "]"); idx >= 0 {
		text = text[:idx+1]
	}
	var list []timerListEntry
	if err := json.Unmarshal([]byte(text), &list); err != nil {
		return out
	}
	for _, e := range list {
		if e.Unit != "" {
			out[e.Unit] = e
		}
	}
	return out
}

func parseUnitMap(section string) map[string]string {
	out := map[string]string{}
	for _, f := range parseFileSections(section, "NEBULA_UNIT_FILE") {
		out[f.Name] = f.Content
	}
	return out
}

func parseIntDefault(s string, def int) int {
	s = strings.TrimSpace(s)
	if s == "" || s == "n/a" {
		return def
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	return n
}

func unitTaskName(unitID string) (string, bool) {
	if !strings.HasPrefix(unitID, unitNamePrefix) {
		return "", false
	}
	rest := strings.TrimPrefix(unitID, unitNamePrefix)
	switch {
	case strings.HasSuffix(rest, ".timer"):
		return strings.TrimSuffix(rest, ".timer"), true
	case strings.HasSuffix(rest, ".service"):
		return strings.TrimSuffix(rest, ".service"), true
	}
	return "", false
}

func buildTaskInfo(name string, timerBlock, svcBlock map[string]string, timers map[string]timerListEntry, timerContent, svcContent string, meta *TaskMeta) TaskInfo {
	timerUnit := unitNamePrefix + name + ".timer"
	svcUnit := unitNamePrefix + name + ".service"
	parsedSvc := ParseServiceUnit(svcContent)
	parsedOnCal := ParseTimerUnit(timerContent)
	_ = svcUnit

	t := TaskInfo{
		Name:         name,
		Unit:         timerUnit,
		Command:      parsedSvc.Command,
		User:         parsedSvc.User,
		TimeoutSec:   parsedSvc.TimeoutSec,
		ActiveState:  "inactive",
		ServiceState: "inactive",
	}
	if t.User == "" {
		t.User = "root"
	}
	if timerBlock != nil {
		if v := timerBlock["ActiveState"]; v != "" {
			t.ActiveState = v
		}
		if v := timerBlock["UnitFileState"]; v != "" {
			t.Enabled = v == "enabled" || v == "enabled-runtime"
		}
	}
	if svcBlock != nil {
		if v := svcBlock["ActiveState"]; v != "" {
			t.ServiceState = v
		}
	}
	switch t.ActiveState {
	case "active", "activating", "reloading":
		t.Status = "active"
	case "failed":
		t.Status = "failed"
	default:
		t.Status = "inactive"
	}
	if meta != nil {
		t.DisplayName = meta.DisplayName
		t.Description = meta.Description
		if strings.TrimSpace(meta.Command) != "" {
			t.Command = meta.Command
		}
		if strings.TrimSpace(meta.User) != "" {
			t.User = meta.User
		}
		if meta.TimeoutSec > 0 {
			t.TimeoutSec = meta.TimeoutSec
		}
		t.CreatedAt = meta.CreatedAt
		t.UpdatedAt = meta.UpdatedAt
	}
	if strings.TrimSpace(t.DisplayName) == "" {
		if parsedSvc.DisplayName != "" && parsedSvc.DisplayName != name {
			t.DisplayName = parsedSvc.DisplayName
		} else {
			t.DisplayName = name
		}
	}
	onCal := parsedOnCal
	addNorm := ""
	if meta != nil {
		if strings.TrimSpace(meta.OnCalendar) != "" {
			onCal = meta.OnCalendar
		}
		addNorm = meta.Normalized
	}
	t.Schedule = ScheduleInfo{OnCalendar: onCal}
	if meta != nil && strings.TrimSpace(meta.Cron) != "" {
		t.Schedule.Cron = strings.TrimSpace(meta.Cron)
		t.Schedule.Human = DescribeCron(t.Schedule.Cron)
	}
	if t.Schedule.Human == "" && onCal != "" {
		t.Schedule.Human = DescribeOnCalendar(onCal, addNorm)
	}
	if addNorm != "" && t.Schedule.Human == "" {
		t.Schedule.Human = DescribeOnCalendar(addNorm, addNorm)
	}

	// Next run: list-timers JSON first, then systemctl show fallback.
	if e, ok := timers[timerUnit]; ok && e.Next > 0 {
		t.NextRun = time.UnixMicro(e.Next).UTC().Format(time.RFC3339)
	} else if timerBlock != nil {
		if nt, ok := parseSystemdUTC(timerBlock["NextElapseUSecRealtime"]); ok {
			t.NextRun = nt.UTC().Format(time.RFC3339)
		}
	}

	// Last run.
	var lastTS time.Time
	var lastResult string
	var lastExit *int
	if svcBlock != nil {
		if ts, ok := parseSystemdUTC(svcBlock["ExecMainStartTimestamp"]); ok {
			lastTS = ts
		} else if ts, ok := parseSystemdUTC(svcBlock["ExecMainExitTimestamp"]); ok {
			lastTS = ts
		}
		if svcBlock["Result"] != "" {
			lastResult = svcBlock["Result"]
		}
		if v, err := strconv.Atoi(strings.TrimSpace(svcBlock["ExecMainStatus"])); err == nil {
			code := v
			lastExit = &code
		}
	}
	if lastTS.IsZero() && timerBlock != nil {
		if ts, ok := parseSystemdUTC(timerBlock["LastTriggerUSec"]); ok {
			lastTS = ts
			if e, ok2 := timers[timerUnit]; ok2 && e.Last > 0 {
				if lt := time.UnixMicro(e.Last); lt.After(lastTS) {
					lastTS = lt
				}
			}
		}
	}
	if !lastTS.IsZero() {
		code := lastExit
		if code == nil {
			zero := 0
			code = &zero
		}
		if lastResult == "" {
			// systemctl show can omit Result while a unit is transitioning;
			// infer it from the exit status.
			if *code != 0 {
				lastResult = "exit-code"
			} else {
				lastResult = "success"
			}
		}
		t.LastRun = &LastRunInfo{TS: lastTS.UTC().Format(time.RFC3339), ExitCode: code, Result: lastResult}
	}
	if meta != nil && meta.LastRunNow != nil {
		mt, err := time.Parse(time.RFC3339, meta.LastRunNow.TS)
		if err == nil && (t.LastRun == nil || !mt.Before(lastTS)) {
			code := meta.LastRunNow.ExitCode
			result := "success"
			if !meta.LastRunNow.Success {
				result = "exit-code"
			}
			// Prefer the systemd Result string when the run-now timestamp matches
			// the service's last execution; otherwise use the locally recorded value.
			if t.LastRun != nil && lastResult != "" && (lastTS.Equal(mt) || lastTS.Sub(mt).Abs() < 5*time.Second) {
				result = lastResult
			}
			t.LastRun = &LastRunInfo{TS: meta.LastRunNow.TS, ExitCode: &code, Result: result}
		}
	}
	return t
}

// buildTaskStateScript fetches systemd state and unit files for one task.
func buildTaskStateScript(name string) string {
	timer := unitNamePrefix + name + ".timer"
	svc := unitNamePrefix + name + ".service"
	var b strings.Builder
	b.WriteString(shSudoInit)
	b.WriteString(snippetShow(timer, svc))
	b.WriteString(snippetTimers(timer))
	b.WriteString(snippetUnitFiles(unitNamePrefix + name))
	return b.String()
}

func tasksFromSections(p *sectionParser, metas map[string]*TaskMeta) []TaskInfo {
	show := parseShowBlocks(p.section("SHOW"))
	timers := parseTimerJSON(p.section("TIMERS"))
	units := parseUnitMap(p.section("UNITS"))
	names := map[string]bool{}
	for id := range show {
		name, ok := unitTaskName(id)
		if !ok {
			continue
		}
		if show[id]["LoadState"] == "not-found" {
			continue
		}
		names[name] = true
	}
	for fname := range units {
		if !strings.HasPrefix(fname, unitNamePrefix) {
			continue
		}
		rest := strings.TrimPrefix(fname, unitNamePrefix)
		if strings.HasSuffix(rest, ".timer") {
			names[strings.TrimSuffix(rest, ".timer")] = true
		} else if strings.HasSuffix(rest, ".service") {
			names[strings.TrimSuffix(rest, ".service")] = true
		}
	}
	sorted := make([]string, 0, len(names))
	for n := range names {
		sorted = append(sorted, n)
	}
	sort.Strings(sorted)
	out := make([]TaskInfo, 0, len(sorted))
	for _, name := range sorted {
		if _, err := ValidateTaskName(name); err != nil {
			continue
		}
		timerUnit := unitNamePrefix + name + ".timer"
		svcUnit := unitNamePrefix + name + ".service"
		tb := show[timerUnit]
		sb := show[svcUnit]
		// Require either a loaded unit or unit files present.
		if tb == nil && sb == nil {
			if _, ok := units[timerUnit]; !ok {
				if _, ok2 := units[svcUnit]; !ok2 {
					continue
				}
			}
		}
		out = append(out, buildTaskInfo(name, tb, sb, timers, units[timerUnit], units[svcUnit], metas[name]))
	}
	return out
}

func parseShowFromOutput(out string) map[string]map[string]string {
	// Build a pseudo section parser: caller passes text between SHOW markers.
	return parseShowBlocks(out)
}

// fetchSingleTaskState fetches state for one task.
func fetchSingleTaskState(r Runner, hostID string, store *MetaStore, name string) (TaskInfo, error) {
	p, _, err := execChecked(r, buildTaskStateScript(name), 25*time.Second)
	if err != nil {
		return TaskInfo{}, err
	}
	metas := store.ListHost(hostID)
	tasks := tasksFromSections(p, metas)
	for _, t := range tasks {
		if t.Name == name {
			return t, nil
		}
	}
	return TaskInfo{}, errNotFound("任务不存在：" + name)
}

/* ------------------------------ ListTasks ------------------------------ */

// ListTasks returns all managed tasks plus the read-only system cron view.
func ListTasks(r Runner, store *MetaStore, hostID string) (*TasksResponse, error) {
	p, _, err := execChecked(r, buildOverviewScript(), 30*time.Second)
	if err != nil {
		return nil, err
	}
	sc, cs, timersCount := parseSystemCronParts(p)
	metas := store.ListHost(hostID)
	tasks := tasksFromSections(p, metas)
	if tasks == nil {
		tasks = []TaskInfo{}
	}
	return &TasksResponse{
		HostID:        hostID,
		Tasks:         tasks,
		SystemCron:    sc,
		CronService:   cs,
		SystemdTimers: timersCount,
	}, nil
}

/* ------------------------------ Create ------------------------------ */

// CreateParams are the validated inputs for creating a task.
type CreateParams struct {
	HostID      string
	Name        string
	DisplayName string
	Description string
	CronExpr    string
	OnCalendar  string
	Command     string
	User        string
	TimeoutSec  int
	Enabled     *bool
	Start       *bool
}

func cleanOptionalText(s string, maxRunes int, field string) (string, error) {
	s = strings.TrimSpace(s)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if len([]rune(s)) > maxRunes {
		return "", fmt.Errorf("%s过长（最多 %d 字符）", field, maxRunes)
	}
	return s, nil
}

func calendarErrorFromParser(p *sectionParser) *OpError {
	calOut := strings.TrimSpace(p.section("CAL"))
	if calOut == "" {
		calOut = strings.Join(p.nonEmptyLines(), "\n")
	}
	return &OpError{Status: 400, Msg: "调度表达式无效：systemd-analyze calendar 校验失败", Details: calOut}
}

// CreateTask creates and enables a new systemd timer task.
func CreateTask(r Runner, store *MetaStore, hostID string, params CreateParams) (TaskInfo, error) {
	name, err := ValidateTaskName(params.Name)
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	command, err := ValidateCommand(params.Command)
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	user, err := ValidateUser(params.User)
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	timeout, err := ValidateTimeout(params.TimeoutSec)
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	displayName, err := cleanOptionalText(params.DisplayName, 100, "显示名称")
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	if strings.ContainsAny(displayName, "\r\n") {
		return TaskInfo{}, errBad("显示名称必须为单行")
	}
	description, err := cleanOptionalText(params.Description, 500, "描述")
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	cronExpr := strings.TrimSpace(params.CronExpr)
	onCal := strings.TrimSpace(params.OnCalendar)
	var normalized string
	var nextRun time.Time
	hasNext := false
	if cronExpr != "" {
		converted, cerr := cronToOnCalendar(cronExpr)
		if cerr != nil {
			return TaskInfo{}, errBad(cerr.Error())
		}
		onCal = converted
	} else {
		if onCal == "" {
			return TaskInfo{}, errBad("缺少调度表达式：请填写 Cron 表达式（5 段）或 systemd OnCalendar")
		}
		if verr := ValidateOnCalendarSyntax(onCal); verr != nil {
			return TaskInfo{}, errBad(verr.Error())
		}
	}
	enabled, start := true, true
	if params.Enabled != nil {
		enabled = *params.Enabled
	}
	if params.Start != nil {
		start = *params.Start
	}
	serviceContent := BuildServiceUnit(ServiceUnitParams{
		Name: name, DisplayName: displayName, Command: command, User: user, TimeoutSec: timeout,
	})
	timerContent := BuildTimerUnit(TimerUnitParams{Name: name, OnCalendar: onCal})
	script := buildCreateScript(name, user, onCal, serviceContent, timerContent, enabled, start)
	p, res, err := execChecked(r, script, 60*time.Second)
	if err != nil {
		return TaskInfo{}, err
	}
	if p.marker("EXISTS") == "1" {
		return TaskInfo{}, errConflict("任务已存在：" + name)
	}
	if p.marker("NO_USER") == "1" {
		return TaskInfo{}, errBad("运行用户不存在：" + user + "（目标主机 id -u 校验失败）")
	}
	if p.marker("CAL_RC") != "" && p.marker("CAL_RC") != "0" {
		return TaskInfo{}, calendarErrorFromParser(p)
	}
	if p.marker("ROLLBACK") == "1" {
		return TaskInfo{}, &OpError{Status: 400, Msg: "任务创建失败（timer 未进入 active 状态），已回滚", Details: strings.TrimSpace(strings.Join(p.nonEmptyLines(), "\n"))}
	}
	if p.marker("OK") != "1" || res.Code != 0 {
		return TaskInfo{}, &OpError{Status: 400, Msg: "任务创建失败", Details: strings.TrimSpace(res.Stdout + "\n" + res.Stderr)}
	}
	normalized, nextRun, hasNext = ParseCalendarAnalysis(p.section("CAL"))
	meta := &TaskMeta{
		Name:        name,
		DisplayName: displayName,
		Description: description,
		Cron:        cronExpr,
		OnCalendar:  onCal,
		Normalized:  normalized,
		Command:     command,
		User:        user,
		TimeoutSec:  timeout,
	}
	if err := store.Put(hostID, name, meta); err != nil {
		return TaskInfo{}, &OpError{Status: 500, Msg: "保存本地任务元数据失败：" + err.Error()}
	}
	task, err := fetchSingleTaskState(r, hostID, store, name)
	if err != nil {
		task = buildTaskInfo(name, nil, nil, nil, timerContent, serviceContent, meta)
		task.Enabled = enabled
		if enabled && start {
			task.ActiveState = "active"
			task.Status = "active"
		}
	}
	if hasNext && task.NextRun == "" {
		task.NextRun = nextRun.UTC().Format(time.RFC3339)
	}
	return task, nil
}

/* ------------------------------ Update ------------------------------ */

// UpdateParams are the partial update inputs. Nil means "keep existing".
type UpdateParams struct {
	HostID      string
	Name        string
	DisplayName *string
	Description *string
	CronExpr    *string
	OnCalendar  *string
	Command     *string
	User        *string
	TimeoutSec  *int
	Enabled     *bool
}

// UpdateTask updates an existing task, backing up and restoring units on failure.
func UpdateTask(r Runner, store *MetaStore, hostID string, params UpdateParams) (TaskInfo, error) {
	name, err := ValidateTaskName(params.Name)
	if err != nil {
		return TaskInfo{}, errBad(err.Error())
	}
	meta, hasMeta := store.Get(hostID, name)
	// Fetch current state (units content, show, timers).
	p, _, err := execChecked(r, buildTaskStateScript(name), 25*time.Second)
	if err != nil {
		return TaskInfo{}, err
	}
	units := parseUnitMap(p.section("UNITS"))
	timerUnit := unitNamePrefix + name + ".timer"
	svcUnit := unitNamePrefix + name + ".service"
	timerContentOld := units[timerUnit]
	svcContentOld := units[svcUnit]
	if timerContentOld == "" && svcContentOld == "" && !hasMeta {
		return TaskInfo{}, errNotFound("任务不存在：" + name)
	}
	show := parseShowBlocks(p.section("SHOW"))
	tb := show[timerUnit]
	oldEnabled := false
	oldActive := false
	if tb != nil {
		oldEnabled = tb["UnitFileState"] == "enabled" || tb["UnitFileState"] == "enabled-runtime"
		oldActive = tb["ActiveState"] == "active" || tb["ActiveState"] == "activating" || tb["ActiveState"] == "reloading"
	}
	parsedSvc := ParseServiceUnit(svcContentOld)
	parsedTimer := ParseTimerUnit(timerContentOld)

	// Merge fields.
	displayName := ""
	description := ""
	command := parsedSvc.Command
	user := parsedSvc.User
	timeout := parsedSvc.TimeoutSec
	cronExpr := ""
	onCal := parsedTimer
	normalized := ""
	if meta != nil {
		displayName = meta.DisplayName
		description = meta.Description
		if strings.TrimSpace(meta.Command) != "" {
			command = meta.Command
		}
		if strings.TrimSpace(meta.User) != "" {
			user = meta.User
		}
		if meta.TimeoutSec > 0 {
			timeout = meta.TimeoutSec
		}
		cronExpr = meta.Cron
		if strings.TrimSpace(meta.OnCalendar) != "" {
			onCal = meta.OnCalendar
		}
		normalized = meta.Normalized
	}
	if params.DisplayName != nil {
		dn, err := cleanOptionalText(*params.DisplayName, 100, "显示名称")
		if err != nil {
			return TaskInfo{}, errBad(err.Error())
		}
		if strings.ContainsAny(dn, "\r\n") {
			return TaskInfo{}, errBad("显示名称必须为单行")
		}
		displayName = dn
	}
	if params.Description != nil {
		d, err := cleanOptionalText(*params.Description, 500, "描述")
		if err != nil {
			return TaskInfo{}, errBad(err.Error())
		}
		description = d
	}
	if params.Command != nil {
		cmd, err := ValidateCommand(*params.Command)
		if err != nil {
			return TaskInfo{}, errBad(err.Error())
		}
		command = cmd
	}
	if command == "" {
		return TaskInfo{}, errBad("缺少命令：请提供 command")
	}
	if params.User != nil {
		u, err := ValidateUser(*params.User)
		if err != nil {
			return TaskInfo{}, errBad(err.Error())
		}
		user = u
	}
	if user == "" {
		user = "root"
	}
	if params.TimeoutSec != nil {
		to, err := ValidateTimeout(*params.TimeoutSec)
		if err != nil {
			return TaskInfo{}, errBad(err.Error())
		}
		timeout = to
	}
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	// Schedule merge: cronExpr takes precedence when non-empty; an explicitly
	// empty cronExpr combined with onCalendar switches to raw OnCalendar mode.
	cronSet := false
	if params.CronExpr != nil {
		c := strings.TrimSpace(*params.CronExpr)
		if c != "" {
			converted, cerr := cronToOnCalendar(c)
			if cerr != nil {
				return TaskInfo{}, errBad(cerr.Error())
			}
			cronExpr = c
			onCal = converted
			normalized = ""
			cronSet = true
		} else if params.OnCalendar == nil || strings.TrimSpace(*params.OnCalendar) == "" {
			return TaskInfo{}, errBad("调度表达式不能为空")
		}
	}
	if !cronSet && params.OnCalendar != nil {
		oc := strings.TrimSpace(*params.OnCalendar)
		if oc == "" {
			return TaskInfo{}, errBad("调度表达式不能为空")
		}
		if verr := ValidateOnCalendarSyntax(oc); verr != nil {
			return TaskInfo{}, errBad(verr.Error())
		}
		onCal = oc
		cronExpr = ""
		normalized = ""
	}
	if strings.TrimSpace(onCal) == "" {
		return TaskInfo{}, errBad("缺少调度表达式：请填写 Cron 表达式或 OnCalendar")
	}
	enabled := oldEnabled
	if params.Enabled != nil {
		enabled = *params.Enabled
	}
	serviceContent := BuildServiceUnit(ServiceUnitParams{
		Name: name, DisplayName: displayName, Command: command, User: user, TimeoutSec: timeout,
	})
	timerContent := BuildTimerUnit(TimerUnitParams{Name: name, OnCalendar: onCal})
	script := buildUpdateScript(name, user, onCal, serviceContent, timerContent, enabled, oldEnabled, oldActive)
	up, res, err := execChecked(r, script, 60*time.Second)
	if err != nil {
		return TaskInfo{}, err
	}
	if up.marker("NOT_FOUND") == "1" {
		return TaskInfo{}, errNotFound("任务不存在：" + name)
	}
	if up.marker("NO_USER") == "1" {
		return TaskInfo{}, errBad("运行用户不存在：" + user + "（目标主机 id -u 校验失败）")
	}
	if up.marker("CAL_RC") != "" && up.marker("CAL_RC") != "0" {
		return TaskInfo{}, calendarErrorFromParser(up)
	}
	if up.marker("ROLLBACK") == "1" {
		return TaskInfo{}, &OpError{Status: 400, Msg: "任务更新失败，已恢复备份", Details: strings.TrimSpace(strings.Join(up.nonEmptyLines(), "\n"))}
	}
	if up.marker("OK") != "1" || res.Code != 0 {
		return TaskInfo{}, &OpError{Status: 400, Msg: "任务更新失败", Details: strings.TrimSpace(res.Stdout + "\n" + res.Stderr)}
	}
	normalized2, nextRun, hasNext := ParseCalendarAnalysis(up.section("CAL"))
	if normalized2 != "" {
		normalized = normalized2
	}
	newMeta := &TaskMeta{
		Name:        name,
		DisplayName: displayName,
		Description: description,
		Cron:        cronExpr,
		OnCalendar:  onCal,
		Normalized:  normalized,
		Command:     command,
		User:        user,
		TimeoutSec:  timeout,
	}
	if err := store.Put(hostID, name, newMeta); err != nil {
		return TaskInfo{}, &OpError{Status: 500, Msg: "保存本地任务元数据失败：" + err.Error()}
	}
	task, err := fetchSingleTaskState(r, hostID, store, name)
	if err != nil {
		task = buildTaskInfo(name, nil, nil, nil, timerContent, serviceContent, newMeta)
		task.Enabled = enabled
	}
	if hasNext && task.NextRun == "" && enabled {
		task.NextRun = nextRun.UTC().Format(time.RFC3339)
	}
	return task, nil
}

/* ------------------------------ Action / Run-now ------------------------------ */

var validActions = map[string]bool{
	"enable": true, "disable": true, "start": true, "stop": true, "restart": true, "run-now": true,
}

// ActionTask performs enable/disable/start/stop/restart on the timer.
func ActionTask(r Runner, store *MetaStore, hostID, rawName, rawAction string) (*ActionResponse, error) {
	name, err := ValidateTaskName(rawName)
	if err != nil {
		return nil, errBad(err.Error())
	}
	action := strings.ToLower(strings.TrimSpace(rawAction))
	if !validActions[action] {
		return nil, errBad("不支持的操作：" + rawAction + "（支持 enable/disable/start/stop/restart/run-now）")
	}
	if action == "run-now" {
		return nil, errBad("run-now 请使用独立执行接口")
	}
	script := buildActionScript(name, action)
	p, res, err := execChecked(r, script, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if p.marker("NOT_FOUND") == "1" {
		return nil, errNotFound("任务不存在：" + name)
	}
	out := strings.TrimSpace(p.section("ACTION_OUT"))
	if p.marker("ACTION_RC") != "0" || res.Code != 0 {
		return nil, &OpError{Status: 400, Msg: "操作失败：" + actionVerbCN(action), Details: out}
	}
	resp := &ActionResponse{
		OK:           true,
		Action:       action,
		Output:       out,
		ActiveState:  p.marker("TIMER_ACTIVE"),
		EnabledState: p.marker("TIMER_ENABLED"),
	}
	if t, terr := fetchSingleTaskState(r, hostID, store, name); terr == nil {
		resp.Task = &t
	}
	return resp, nil
}

func actionVerbCN(action string) string {
	switch action {
	case "enable":
		return "启用"
	case "disable":
		return "禁用"
	case "start":
		return "启动"
	case "stop":
		return "停止"
	case "restart":
		return "重启"
	case "run-now":
		return "立即执行"
	}
	return action
}

// RunNowTask immediately executes the task's oneshot service and returns output.
func RunNowTask(r Runner, store *MetaStore, hostID, rawName string) (*RunNowResult, error) {
	name, err := ValidateTaskName(rawName)
	if err != nil {
		return nil, errBad(err.Error())
	}
	timeoutSec := defaultTimeout
	if meta, ok := store.Get(hostID, name); ok && meta != nil && meta.TimeoutSec > 0 {
		timeoutSec = meta.TimeoutSec
	}
	script := buildRunNowScript(name, timeoutSec)
	sshTimeout := time.Duration(timeoutSec+20) * time.Second
	if sshTimeout < 30*time.Second {
		sshTimeout = 30 * time.Second
	}
	p, res, err := execChecked(r, script, sshTimeout)
	if err != nil {
		return nil, err
	}
	if p.marker("NOT_FOUND") == "1" {
		return nil, errNotFound("任务不存在：" + name)
	}
	if res.Code == 15 {
		return nil, errNotFound("任务不存在：" + name)
	}
	startRC := parseIntDefault(p.marker("START_RC"), 1)
	durationMs := int64(parseIntDefault(p.marker("DURATION_MS"), 0))
	journalLines := splitLines(p.section("JOURNAL"))
	cleanLines := make([]string, 0, len(journalLines))
	for _, l := range journalLines {
		if strings.TrimSpace(l) == "" || strings.TrimSpace(l) == "-- No entries --" {
			continue
		}
		cleanLines = append(cleanLines, l)
	}
	show := parseShowBlocks(p.section("SHOW"))
	svcUnit := unitNamePrefix + name + ".service"
	sb := show[svcUnit]
	resultStr := ""
	exitCode := 0
	if sb != nil {
		resultStr = sb["Result"]
		exitCode = parseIntDefault(sb["ExecMainStatus"], 0)
	}
	if resultStr == "" && startRC != 0 {
		if startRC == 124 {
			resultStr = "timeout"
			exitCode = 124
		} else {
			resultStr = "failed"
			if exitCode == 0 {
				exitCode = startRC
			}
		}
	}
	success := startRC == 0 && (resultStr == "" || resultStr == "success") && exitCode == 0
	if startRC != 0 {
		success = false
	}
	ts := time.Now().UTC().Format(time.RFC3339)
	// Align the recorded run timestamp with systemd's ExecMainStartTimestamp when
	// available so the local record and systemd state refer to the same moment.
	if sb != nil {
		if st, ok := parseSystemdUTC(sb["ExecMainStartTimestamp"]); ok {
			ts = st.UTC().Format(time.RFC3339)
		}
	}
	run := &RunNowResult{
		Success:    success,
		ExitCode:   exitCode,
		Result:     resultStr,
		Output:     strings.Join(cleanLines, "\n"),
		DurationMs: durationMs,
		TS:         ts,
	}
	_ = store.RecordRunNow(hostID, name, RunNowRecord{
		TS: ts, Success: success, ExitCode: exitCode, DurationMs: durationMs,
	})
	return run, nil
}

/* ------------------------------ Delete ------------------------------ */

// DeleteTask removes a task's units, backups and metadata.
func DeleteTask(r Runner, store *MetaStore, hostID, rawName string) error {
	name, err := ValidateTaskName(rawName)
	if err != nil {
		return errBad(err.Error())
	}
	p, res, err := execChecked(r, buildDeleteScript(name), 30*time.Second)
	if err != nil {
		return err
	}
	if p.marker("NOT_FOUND") == "1" {
		// Clean up stray metadata if any, then report not found.
		_, hadMeta := store.Get(hostID, name)
		if !hadMeta {
			return errNotFound("任务不存在：" + name)
		}
	}
	if p.marker("DELETE_FAIL") == "1" || res.Code != 0 {
		return &OpError{Status: 400, Msg: "删除任务失败", Details: strings.TrimSpace(res.Stdout + "\n" + res.Stderr)}
	}
	if err := store.Delete(hostID, name); err != nil {
		return &OpError{Status: 500, Msg: "删除本地任务元数据失败：" + err.Error()}
	}
	return nil
}

/* ------------------------------ Detail / Logs ------------------------------ */

// TaskDetail returns unit contents, recent logs and parsed recent runs.
func TaskDetail(r Runner, store *MetaStore, hostID, rawName string) (*TaskDetailResponse, error) {
	name, err := ValidateTaskName(rawName)
	if err != nil {
		return nil, errBad(err.Error())
	}
	p, _, err := execChecked(r, buildDetailScript(name), 30*time.Second)
	if err != nil {
		return nil, err
	}
	if p.marker("NOT_FOUND") == "1" {
		return nil, errNotFound("任务不存在：" + name)
	}
	timerContent, _ := decodeBase64(p.section("TIMER"))
	serviceContent, _ := decodeBase64(p.section("SERVICE"))
	logsRaw, _ := decodeBase64(p.section("LOGS"))
	recent := make([]string, 0)
	for _, l := range splitLines(logsRaw) {
		if strings.TrimSpace(l) == "" || strings.TrimSpace(l) == "-- No entries --" {
			continue
		}
		recent = append(recent, l)
	}
	lastRuns := ParseJournalRuns(recent, 10)
	metas := store.ListHost(hostID)
	timerUnit := unitNamePrefix + name + ".timer"
	svcUnit := unitNamePrefix + name + ".service"
	show := parseShowBlocks(p.section("SHOW"))
	timers := parseTimerJSON(p.section("TIMERS"))
	task := buildTaskInfo(name, show[timerUnit], show[svcUnit], timers, timerContent, serviceContent, metas[name])
	return &TaskDetailResponse{
		Task:           task,
		TimerContent:   timerContent,
		ServiceContent: serviceContent,
		RecentLogs:     recent,
		LastRuns:       lastRuns,
	}, nil
}

// TaskLogs returns journal lines and parsed recent runs for a task.
func TaskLogs(r Runner, store *MetaStore, hostID, rawName string, lines int) ([]string, []JournalRun, error) {
	name, err := ValidateTaskName(rawName)
	if err != nil {
		return nil, nil, errBad(err.Error())
	}
	if lines <= 0 {
		lines = 200
	}
	if lines > 2000 {
		lines = 2000
	}
	p, _, err := execChecked(r, buildLogsScript(name, lines), 30*time.Second)
	if err != nil {
		return nil, nil, err
	}
	if p.marker("NOT_FOUND") == "1" {
		if _, ok := store.Get(hostID, name); !ok {
			return nil, nil, errNotFound("任务不存在：" + name)
		}
		return []string{}, []JournalRun{}, nil
	}
	raw, _ := decodeBase64(p.section("LOGS"))
	logLines := make([]string, 0)
	for _, l := range splitLines(raw) {
		if strings.TrimSpace(l) == "" || strings.TrimSpace(l) == "-- No entries --" {
			continue
		}
		logLines = append(logLines, l)
	}
	runs := ParseJournalRuns(logLines, 10)
	return logLines, runs, nil
}

// Silence unused import warning if sshpkg is only used via types.
var _ = sshpkg.ExecResult{}
var _ = errors.Is
