package storage

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/pkg/sftp"

	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

const (
	maxJobs        = 100
	maxLogs        = 160
	maxFilesPerJob = 10000
	maxWalkDepth   = 32
)

// LogEntry is one job log line.
type LogEntry struct {
	TS      string `json:"ts"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// JobStats aggregates per-file results.
type JobStats struct {
	FilesOk     int   `json:"filesOk"`
	FilesFailed int   `json:"filesFailed"`
	BytesOk     int64 `json:"bytesOk"`
}

// Job matches TransferJob in lib/storage/types.ts.
type Job struct {
	ID               string     `json:"id"`
	Status           string     `json:"status"`
	Type             string     `json:"type"`
	Direction        string     `json:"direction"`
	ConnectionID     string     `json:"connectionId"`
	ConnectionName   string     `json:"connectionName"`
	HostID           string     `json:"hostId"`
	HostName         string     `json:"hostName"`
	RemotePath       string     `json:"remotePath"`
	Prefix           string     `json:"prefix"`
	Bucket           string     `json:"bucket"`
	Source           string     `json:"-"`
	TotalBytes       int64      `json:"totalBytes"`
	TransferredBytes int64      `json:"transferredBytes"`
	TotalFiles       int        `json:"totalFiles"`
	CompletedFiles   int        `json:"completedFiles"`
	CurrentItem      *string    `json:"currentItem"`
	Message          string     `json:"message"`
	Error            string     `json:"error,omitempty"`
	Stats            JobStats   `json:"stats"`
	Logs             []LogEntry `json:"logs"`
	StartedAt        string     `json:"startedAt,omitempty"`
	EndedAt          string     `json:"endedAt,omitempty"`
	CreatedAt        string     `json:"createdAt"`
	BackupID         string     `json:"backupId,omitempty"`
}

func (j *Job) clone() *Job {
	if j == nil {
		return nil
	}
	c := *j
	if j.CurrentItem != nil {
		v := *j.CurrentItem
		c.CurrentItem = &v
	}
	c.Logs = make([]LogEntry, len(j.Logs))
	copy(c.Logs, j.Logs)
	return &c
}

func (j *Job) appendLog(level, message string) {
	if len([]rune(message)) > 500 {
		message = string([]rune(message)[:500])
	}
	j.Logs = append(j.Logs, LogEntry{TS: NowISO(), Level: level, Message: message})
	if len(j.Logs) > maxLogs {
		j.Logs = j.Logs[len(j.Logs)-maxLogs:]
	}
}

// TransferInput is the POST /transfer payload.
type TransferInput struct {
	Direction    string  `json:"direction"`
	ConnectionID string  `json:"connectionId"`
	HostID       string  `json:"hostId"`
	RemotePath   string  `json:"remotePath"`
	Prefix       *string `json:"prefix"`
	Key          *string `json:"key"`
	Bucket       string  `json:"bucket"`
}

// Deps wires engine callbacks into the API server / store.
type Deps struct {
	GetConnection     func(id string) (*Conn, error)
	GetHost           func(id string) (name string, err error)
	DialHost          func(id string) (*sshpkg.Conn, error)
	Audit             func(typ, message, hostID, hostName string, meta map[string]any)
	GetBackup         func(id string) (*store.StorageBackupRecord, error)
	ListBackupRecords func() ([]store.StorageBackupRecord, error)
	UpdateBackupRun   func(id string, patch store.StorageBackupRunPatch) error
	SaveJob           func(id, createdAt, payload string) error
	LoadJobs          func() ([]string, error)
}

type jobRuntime struct {
	mu       sync.Mutex
	canceled bool
	ctx      context.Context
	cancel   context.CancelFunc
	conn     *sshpkg.Conn
	sftp     *sftp.Client
	objects  []io.Closer
}

func newJobRuntime(parent context.Context) *jobRuntime {
	ctx, cancel := context.WithCancel(parent)
	return &jobRuntime{ctx: ctx, cancel: cancel}
}

func (r *jobRuntime) isCanceled() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.canceled
}

func (r *jobRuntime) setConn(c *sshpkg.Conn) {
	r.mu.Lock()
	r.conn = c
	canceled := r.canceled
	r.mu.Unlock()
	if canceled {
		_ = c.Close()
	}
}

func (r *jobRuntime) addObject(c io.Closer) {
	r.mu.Lock()
	r.objects = append(r.objects, c)
	canceled := r.canceled
	r.mu.Unlock()
	if canceled {
		_ = c.Close()
	}
}

func (r *jobRuntime) clearObjects() {
	r.mu.Lock()
	r.objects = nil
	r.mu.Unlock()
}

func (r *jobRuntime) requestCancel() {
	r.mu.Lock()
	r.canceled = true
	conn := r.conn
	objs := append([]io.Closer{}, r.objects...)
	r.mu.Unlock()
	r.cancel()
	if conn != nil {
		_ = conn.Close()
	}
	for _, o := range objs {
		_ = o.Close()
	}
}

func (r *jobRuntime) cleanup() {
	r.mu.Lock()
	sftpClient := r.sftp
	conn := r.conn
	r.sftp = nil
	r.conn = nil
	r.objects = nil
	r.mu.Unlock()
	if sftpClient != nil {
		_ = sftpClient.Close()
	}
	if conn != nil {
		_ = conn.Close()
	}
	r.cancel()
}

// Engine manages transfer / backup jobs and the backup scheduler.
type Engine struct {
	deps Deps

	mu            sync.Mutex
	jobs          []*Job
	byID          map[string]*Job
	runtimes      map[string]*jobRuntime
	activeBackups map[string]bool
	dirty         map[string]bool
	lastPersist   map[string]time.Time

	schedMu     sync.Mutex
	schedCancel context.CancelFunc
	schedDone   chan struct{}
	intervalMs  int
	startedAt   string
	lastTickAt  *string
}

// NewEngine creates the engine, loads persisted jobs and starts the scheduler goroutine.
func NewEngine(deps Deps) *Engine {
	e := &Engine{
		deps:          deps,
		byID:          map[string]*Job{},
		runtimes:      map[string]*jobRuntime{},
		activeBackups: map[string]bool{},
		dirty:         map[string]bool{},
		lastPersist:   map[string]time.Time{},
	}
	e.loadJobs()
	e.startScheduler()
	return e
}

func (e *Engine) loadJobs() {
	if e.deps.LoadJobs == nil {
		return
	}
	payloads, err := e.deps.LoadJobs()
	if err != nil {
		return
	}
	for _, p := range payloads {
		var j Job
		if err := json.Unmarshal([]byte(p), &j); err != nil || j.ID == "" {
			continue
		}
		if j.Stats.FilesOk == 0 && j.Stats.FilesFailed == 0 && j.Stats.BytesOk == 0 {
			// keep zero values
		}
		if j.Logs == nil {
			j.Logs = []LogEntry{}
		}
		if j.Status == "running" || j.Status == "queued" {
			j.Status = "failed"
			if j.Error == "" {
				j.Error = "服务已重启，任务中断"
			}
			j.Message = "服务已重启，任务中断"
			if j.EndedAt == "" {
				j.EndedAt = NowISO()
			}
			j.CurrentItem = nil
		}
		if len(e.jobs) >= maxJobs {
			break
		}
		jc := j
		e.jobs = append(e.jobs, &jc)
		e.byID[jc.ID] = &jc
	}
	sort.SliceStable(e.jobs, func(i, j int) bool {
		return e.jobs[i].CreatedAt > e.jobs[j].CreatedAt
	})
}

/* ---------------- job state helpers ---------------- */

func (e *Engine) persistJobSnapshot(id string) {
	e.mu.Lock()
	job := e.byID[id]
	if job == nil {
		e.mu.Unlock()
		return
	}
	snap := job.clone()
	e.mu.Unlock()
	b, err := json.Marshal(snap)
	if err != nil || e.deps.SaveJob == nil {
		return
	}
	_ = e.deps.SaveJob(snap.ID, snap.CreatedAt, string(b))
}

// persistNow clears the dirty flag and writes the job immediately.
func (e *Engine) persistNow(id string) {
	e.mu.Lock()
	delete(e.dirty, id)
	e.lastPersist[id] = time.Now()
	e.mu.Unlock()
	e.persistJobSnapshot(id)
}

func (e *Engine) persistThrottled(id string) {
	e.mu.Lock()
	e.dirty[id] = true
	now := time.Now()
	shouldPersist := now.Sub(e.lastPersist[id]) >= 250*time.Millisecond
	if shouldPersist {
		delete(e.dirty, id)
		e.lastPersist[id] = now
	}
	e.mu.Unlock()
	if shouldPersist {
		e.persistJobSnapshot(id)
	}
}

func (e *Engine) maybePersist(id string) {
	e.mu.Lock()
	if !e.dirty[id] {
		e.mu.Unlock()
		return
	}
	delete(e.dirty, id)
	e.lastPersist[id] = time.Now()
	e.mu.Unlock()
	e.persistJobSnapshot(id)
}

func (e *Engine) update(id string, fn func(j *Job)) {
	e.mu.Lock()
	if j := e.byID[id]; j != nil {
		fn(j)
	}
	e.mu.Unlock()
}

func (e *Engine) logLine(id, level, message string) {
	e.mu.Lock()
	if j := e.byID[id]; j != nil {
		j.appendLog(level, message)
	}
	e.mu.Unlock()
	e.persistThrottled(id)
}

func (e *Engine) addTransferred(id string, n int64) {
	if n <= 0 {
		return
	}
	e.mu.Lock()
	if j := e.byID[id]; j != nil {
		j.TransferredBytes += n
	}
	e.mu.Unlock()
	e.persistThrottled(id)
}

func (e *Engine) setTransferred(id string, v int64) {
	e.mu.Lock()
	if j := e.byID[id]; j != nil {
		j.TransferredBytes = v
	}
	e.mu.Unlock()
	e.persistThrottled(id)
}

func (e *Engine) snapshot(id string) *Job {
	e.mu.Lock()
	defer e.mu.Unlock()
	j := e.byID[id]
	if j == nil {
		return nil
	}
	return j.clone()
}

// ListJobs returns up to limit job snapshots, newest first.
func (e *Engine) ListJobs(limit int) []*Job {
	if limit <= 0 {
		limit = 20
	}
	if limit > maxJobs {
		limit = maxJobs
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	list := make([]*Job, 0, len(e.jobs))
	sorted := make([]*Job, len(e.jobs))
	copy(sorted, e.jobs)
	sort.SliceStable(sorted, func(i, j int) bool {
		return sorted[i].CreatedAt > sorted[j].CreatedAt
	})
	for _, j := range sorted {
		if len(list) >= limit {
			break
		}
		list = append(list, j.clone())
	}
	return list
}

// GetJob returns a job snapshot or nil.
func (e *Engine) GetJob(jobID string) *Job {
	snap := e.snapshot(jobID)
	return snap
}

func (e *Engine) createJob(j *Job) *Job {
	if j.ID == "" {
		j.ID = store.NewID("job")
	}
	if j.Status == "" {
		j.Status = "queued"
	}
	if j.Type == "" {
		j.Type = "transfer"
	}
	if j.Direction == "" {
		j.Direction = "to-cloud"
	}
	if j.RemotePath == "" {
		j.RemotePath = "/"
	}
	if j.Message == "" {
		j.Message = "已加入队列"
	}
	if j.Logs == nil {
		j.Logs = []LogEntry{}
	}
	if j.CreatedAt == "" {
		j.CreatedAt = NowISO()
	}
	e.mu.Lock()
	e.jobs = append([]*Job{j}, e.jobs...)
	if len(e.jobs) > maxJobs {
		for _, old := range e.jobs[maxJobs:] {
			delete(e.byID, old.ID)
		}
		e.jobs = e.jobs[:maxJobs]
	}
	e.byID[j.ID] = j
	e.mu.Unlock()
	e.persistNow(j.ID)
	return j
}

/* ---------------- transfer / backup start ---------------- */

func (e *Engine) mustConn(id string) (*Conn, error) {
	if e.deps.GetConnection == nil {
		return nil, NewError("对象存储连接不存在", 404)
	}
	c, err := e.deps.GetConnection(id)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, NewError("对象存储连接不存在", 404)
	}
	return c, nil
}

func (e *Engine) hostName(id string) (string, error) {
	if e.deps.GetHost == nil {
		return "", NewError("主机不存在", 404)
	}
	name, err := e.deps.GetHost(id)
	if err != nil {
		return "", err
	}
	if name == "" {
		return "", NewError("主机不存在", 404)
	}
	return name, nil
}

// StartTransferJob validates input, creates a queued job and runs it in the background.
func (e *Engine) StartTransferJob(in TransferInput) (*Job, error) {
	direction := ""
	if in.Direction == "to-host" {
		direction = "to-host"
	} else if in.Direction == "to-cloud" {
		direction = "to-cloud"
	}
	if direction == "" {
		return nil, NewError("传输方向无效（必须是 to-cloud 或 to-host）", 400)
	}
	connectionID := strings.TrimSpace(in.ConnectionID)
	hostID := strings.TrimSpace(in.HostID)
	if connectionID == "" {
		return nil, NewError("请选择对象存储连接", 400)
	}
	if hostID == "" {
		return nil, NewError("请选择远程主机", 400)
	}
	conn, err := e.mustConn(connectionID)
	if err != nil {
		return nil, err
	}
	hostName, err := e.hostName(hostID)
	if err != nil {
		return nil, err
	}
	bucket := strings.TrimSpace(in.Bucket)
	if bucket == "" {
		bucket = conn.Bucket
	}
	if bucket == "" {
		return nil, NewError("该连接未设置默认 Bucket，请先编辑连接或指定 Bucket", 400)
	}
	remotePath, err := NormalizeRemotePath(in.RemotePath, "/")
	if err != nil {
		return nil, err
	}
	prefix := ""
	source := ""
	if direction == "to-cloud" {
		raw := conn.Prefix
		if in.Prefix != nil {
			raw = *in.Prefix
		}
		prefix, err = NormalizePrefix(raw)
		if err != nil {
			return nil, err
		}
	} else {
		raw := conn.Prefix
		if in.Key != nil && *in.Key != "" {
			raw = *in.Key
		} else if in.Prefix != nil {
			raw = *in.Prefix
		}
		source, err = NormalizePrefix(raw)
		if err != nil {
			return nil, err
		}
		prefix = source
	}
	job := e.createJob(&Job{
		Status: "queued", Type: "transfer", Direction: direction,
		ConnectionID: connectionID, ConnectionName: conn.Name, HostID: hostID, HostName: hostName,
		RemotePath: remotePath, Prefix: prefix, Bucket: bucket, Source: source, Message: "已加入队列",
	})
	jobCopy := *conn
	e.launchJob(job.ID, &jobCopy, nil)
	return e.snapshot(job.ID), nil
}

// CancelTransferJob requests cancellation of an active job.
func (e *Engine) CancelTransferJob(jobID string) *Job {
	e.mu.Lock()
	job := e.byID[jobID]
	if job == nil {
		e.mu.Unlock()
		return nil
	}
	if job.Status == "success" || job.Status == "failed" || job.Status == "canceled" {
		snap := job.clone()
		e.mu.Unlock()
		return snap
	}
	rt := e.runtimes[jobID]
	if rt != nil {
		job.Message = "正在取消…"
		job.appendLog("warn", "收到取消请求…")
		snap := job.clone()
		e.mu.Unlock()
		e.persistThrottled(jobID)
		rt.requestCancel()
		return snap
	}
	if job.Status == "queued" {
		job.Status = "canceled"
		job.Message = "任务已取消"
		job.EndedAt = NowISO()
		job.appendLog("warn", "任务在开始前已取消")
		snap := job.clone()
		e.mu.Unlock()
		e.persistNow(jobID)
		return snap
	}
	snap := job.clone()
	e.mu.Unlock()
	return snap
}

func (e *Engine) activeBackupCount() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.activeBackups)
}

// StartBackupRun starts a backup task immediately (manual or scheduler trigger).
// Returns (backup, job, err). On validation failures the backup record is updated to failed
// and the error carries status 400/404; if already running err has status 409 and backup is non-nil.
func (e *Engine) StartBackupRun(backupID, trigger string) (*store.StorageBackup, *Job, error) {
	rec, err := e.deps.GetBackup(backupID)
	if err != nil {
		return nil, nil, NewError("读取定时备份任务失败", 500)
	}
	if rec == nil {
		return nil, nil, NewError("定时备份任务不存在", 404)
	}
	nowMs := time.Now()
	interval := rec.IntervalMinutes
	if interval <= 0 {
		interval = 60
	}
	nextRunAt := ""
	if rec.Enabled {
		nextRunAt = nowMs.Add(time.Duration(interval) * time.Minute).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	e.mu.Lock()
	running := e.activeBackups[backupID]
	e.mu.Unlock()
	if running {
		b, _ := e.getBackupPublic(backupID)
		return b, nil, NewError("该备份任务正在运行中，请等待本次备份完成", 409)
	}
	failBackup := func(msg string, status int) (*store.StorageBackup, *Job, error) {
		runAt := nowMs.UTC().Format("2006-01-02T15:04:05.000Z")
		_ = e.deps.UpdateBackupRun(backupID, store.StorageBackupRunPatch{
			LastRunAt: &runAt, LastStatus: strPtr("failed"), LastMessage: &msg, NextRunAt: &nextRunAt,
		})
		e.audit("storage", "定时备份「"+rec.Name+"」失败："+msg, rec.HostID, "", map[string]any{
			"kind": "backup", "backupId": backupID, "trigger": trigger, "status": "failed",
		})
		b, _ := e.getBackupPublic(backupID)
		return b, nil, NewError(msg, status)
	}
	conn, err := e.mustConn(rec.ConnectionID)
	if err != nil {
		msg, st := DescribeError(err)
		if st == 0 || st < 400 {
			msg = "对象存储连接不存在"
			st = 404
		}
		return failBackup(msg, st)
	}
	hostName, err := e.hostName(rec.HostID)
	if err != nil {
		return failBackup("所选的主机不存在", 404)
	}
	if conn.Bucket == "" {
		return failBackup("对象存储连接未设置默认 Bucket", 400)
	}
	e.mu.Lock()
	e.activeBackups[backupID] = true
	e.mu.Unlock()
	runAt := nowMs.UTC().Format("2006-01-02T15:04:05.000Z")
	msg := "手动触发备份…"
	if trigger == "schedule" {
		msg = "调度器已触发备份…"
	}
	_ = e.deps.UpdateBackupRun(backupID, store.StorageBackupRunPatch{
		LastRunAt: &runAt, LastStatus: strPtr("running"), LastMessage: &msg, NextRunAt: &nextRunAt,
	})
	prefix, perr := NormalizePrefix(rec.Prefix)
	if perr != nil {
		prefix = ""
	}
	remotePath := rec.RemotePath
	if remotePath == "" {
		remotePath = "/"
	}
	job := e.createJob(&Job{
		Status: "queued", Type: "backup", BackupID: backupID, Direction: "to-cloud",
		ConnectionID: rec.ConnectionID, ConnectionName: conn.Name, HostID: rec.HostID, HostName: hostName,
		RemotePath: remotePath, Prefix: prefix, Bucket: conn.Bucket, Message: "已加入队列",
	})
	connCopy := *conn
	e.launchJob(job.ID, &connCopy, &backupInfo{backupID: backupID, intervalMinutes: interval, startedAtMs: nowMs.UnixMilli(), trigger: trigger})
	b, _ := e.getBackupPublic(backupID)
	return b, e.snapshot(job.ID), nil
}

func (e *Engine) getBackupPublic(id string) (*store.StorageBackup, error) {
	rec, err := e.deps.GetBackup(id)
	if err != nil || rec == nil {
		return nil, err
	}
	return backupPublicOf(*rec), nil
}

func backupPublicOf(rec store.StorageBackupRecord) *store.StorageBackup {
	lastStatus := rec.LastStatus
	if lastStatus == "" {
		lastStatus = "idle"
	}
	interval := rec.IntervalMinutes
	if interval <= 0 {
		interval = 60
	}
	var next *string
	if rec.NextRunAt != "" {
		v := rec.NextRunAt
		next = &v
	}
	return &store.StorageBackup{
		ID: rec.ID, Name: rec.Name, Enabled: rec.Enabled, ConnectionID: rec.ConnectionID,
		HostID: rec.HostID, RemotePath: rec.RemotePath, Prefix: rec.Prefix, IntervalMinutes: interval,
		LastRunAt: rec.LastRunAt, LastStatus: lastStatus, LastMessage: rec.LastMessage,
		NextRunAt: next, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
}

func strPtr(s string) *string { return &s }

func (e *Engine) audit(typ, message, hostID, hostName string, meta map[string]any) {
	if e.deps.Audit == nil {
		return
	}
	defer func() { _ = recover() }()
	e.deps.Audit(typ, message, hostID, hostName, meta)
}

/* ---------------- runner ---------------- */

type backupInfo struct {
	backupID        string
	intervalMinutes int
	startedAtMs     int64
	trigger         string
}

func (e *Engine) launchJob(jobID string, conn *Conn, binfo *backupInfo) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				e.finishCrashed(jobID, r)
			}
		}()
		e.runJob(jobID, conn, binfo)
	}()
}

func (e *Engine) finishCrashed(jobID string, r any) {
	e.mu.Lock()
	if rt := e.runtimes[jobID]; rt != nil {
		rt.cleanup()
		delete(e.runtimes, jobID)
	}
	job := e.byID[jobID]
	if job != nil {
		job.Status = "failed"
		job.Error = "任务执行异常"
		job.Message = "任务失败：任务执行异常"
		job.CurrentItem = nil
		job.EndedAt = NowISO()
	}
	backupID := ""
	if job != nil {
		backupID = job.BackupID
	}
	if backupID != "" {
		delete(e.activeBackups, backupID)
	}
	e.mu.Unlock()
	e.persistNow(jobID)
}

func (e *Engine) runJob(jobID string, conn *Conn, binfo *backupInfo) {
	rt := newJobRuntime(context.Background())
	e.mu.Lock()
	e.runtimes[jobID] = rt
	job := e.byID[jobID]
	if job == nil {
		delete(e.runtimes, jobID)
		e.mu.Unlock()
		return
	}
	startedMs := time.Now()
	job.Status = "running"
	job.StartedAt = startedMs.UTC().Format("2006-01-02T15:04:05.000Z")
	job.Message = "正在启动…"
	dir := job.Direction
	hostName := job.HostName
	remotePath := job.RemotePath
	bucket := job.Bucket
	prefix := job.Prefix
	e.mu.Unlock()
	e.persistNow(jobID)
	defer func() {
		rt.cleanup()
		e.mu.Lock()
		delete(e.runtimes, jobID)
		e.mu.Unlock()
	}()

	status := "failed"
	errMsg := ""
	run := func() error {
		if rt.isCanceled() {
			return CanceledError()
		}
		var startMsg string
		if dir == "to-cloud" {
			startMsg = "开始上传：" + hostName + ":" + remotePath + " → " + bucket + "/" + prefix
		} else {
			startMsg = "开始下载：" + bucket + "/" + prefix + " → " + hostName + ":" + remotePath
		}
		e.logLine(jobID, "info", startMsg)
		e.persistNow(jobID)
		var err error
		if dir == "to-cloud" {
			err = e.runToCloud(jobID, conn, rt)
		} else {
			err = e.runToHost(jobID, conn, rt)
		}
		if err != nil {
			return err
		}
		if rt.isCanceled() {
			return CanceledError()
		}
		return nil
	}
	err := run()
	e.mu.Lock()
	j := e.byID[jobID]
	if err == nil {
		if j.Stats.FilesFailed > 0 {
			status = "failed"
			errMsg = strconv.Itoa(j.Stats.FilesFailed) + " 个文件传输失败（成功 " + strconv.Itoa(j.Stats.FilesOk) + " 个）"
			j.Message = errMsg
			j.appendLog("error", "任务结束："+errMsg)
		} else {
			status = "success"
			j.Message = "传输完成：" + strconv.Itoa(j.Stats.FilesOk) + " 个文件，共 " + FormatBytesShort(j.Stats.BytesOk)
			j.appendLog("success", j.Message)
		}
	} else if rt.isCanceled() || IsCanceled(err) {
		status = "canceled"
		errMsg = ""
		j.Message = "任务已取消"
		j.appendLog("warn", "任务已取消")
	} else {
		status = "failed"
		msg, _ := DescribeError(err)
		errMsg = msg
		j.Message = "任务失败：" + errMsg
		j.appendLog("error", errMsg)
	}
	j.Status = status
	if errMsg != "" {
		j.Error = errMsg
	} else {
		j.Error = ""
	}
	j.CurrentItem = nil
	j.EndedAt = NowISO()
	if status == "success" || status == "failed" {
		if j.Stats.BytesOk > j.TransferredBytes {
			j.TransferredBytes = j.Stats.BytesOk
		}
	}
	filesOk := j.Stats.FilesOk
	filesFailed := j.Stats.FilesFailed
	bytesOk := j.Stats.BytesOk
	jobType := j.Type
	backupID := j.BackupID
	jobMessage := j.Message
	jobError := j.Error
	jobDir := j.Direction
	connID := j.ConnectionID
	connName := j.ConnectionName
	hostID := j.HostID
	e.mu.Unlock()
	e.persistNow(jobID)

	ok := status == "success"
	if jobType == "backup" && backupID != "" {
		backupRec, _ := e.deps.GetBackup(backupID)
		interval := 60
		if binfo != nil && binfo.intervalMinutes > 0 {
			interval = binfo.intervalMinutes
		} else if backupRec != nil && backupRec.IntervalMinutes > 0 {
			interval = backupRec.IntervalMinutes
		}
		nextRun := ""
		if backupRec != nil && backupRec.Enabled {
			nextRun = startedMs.Add(time.Duration(interval) * time.Minute).UTC().Format("2006-01-02T15:04:05.000Z")
		}
		lastMessage := jobMessage
		if ok {
			lastMessage = "成功上传 " + strconv.Itoa(filesOk) + " 个文件（" + FormatBytesShort(bytesOk) + "）"
		} else if lastMessage == "" {
			lastMessage = "备份失败"
		}
		if backupRec != nil && e.deps.UpdateBackupRun != nil {
			runAt := startedMs.UTC().Format("2006-01-02T15:04:05.000Z")
			lastStatus := "failed"
			if ok {
				lastStatus = "success"
			}
			_ = e.deps.UpdateBackupRun(backupID, store.StorageBackupRunPatch{
				LastRunAt: &runAt, LastStatus: &lastStatus, LastMessage: &lastMessage, NextRunAt: &nextRun,
			})
		}
		e.mu.Lock()
		delete(e.activeBackups, backupID)
		e.mu.Unlock()
		name := backupID
		if backupRec != nil {
			name = backupRec.Name
		}
		var msg string
		if ok {
			msg = "定时备份「" + name + "」完成：" + hostName + ":" + remotePath + " → " + bucket + "/" + prefix +
				"（" + strconv.Itoa(filesOk) + " 个文件，" + FormatBytesShort(bytesOk) + "）"
		} else {
			detail := errMsg
			if detail == "" {
				detail = jobMessage
			}
			msg = "定时备份「" + name + "」失败：" + detail
		}
		e.audit("storage", msg, hostID, hostName, map[string]any{
			"kind": "backup", "backupId": backupID, "jobId": jobID, "connectionId": connID,
			"bucket": bucket, "prefix": prefix, "remotePath": remotePath,
			"files": filesOk, "failed": filesFailed, "bytes": bytesOk, "status": status,
		})
	} else {
		verb := "上传"
		if jobDir != "to-cloud" {
			verb = "下载"
		}
		var msg string
		switch {
		case ok:
			msg = "远程传输完成：" + hostName + " ↔ " + connName + "，" + verb + " " + strconv.Itoa(filesOk) + " 个文件（" + FormatBytesShort(bytesOk) + "）"
		case status == "canceled":
			msg = "远程传输已取消：" + hostName + " ↔ " + connName + "，" + verb + " " + strconv.Itoa(filesOk) + " 个文件（" + FormatBytesShort(bytesOk) + "）"
		default:
			msg = "远程传输失败：" + hostName + " ↔ " + connName + "，" + errMsg
		}
		if ok || status == "canceled" {
			if jobDir == "to-cloud" {
				msg += " 到 " + bucket + "/" + prefix
			} else {
				msg += " 到 " + remotePath
			}
		}
		e.audit("storage", msg, hostID, hostName, map[string]any{
			"kind": "transfer", "direction": jobDir, "jobId": jobID, "connectionId": connID,
			"connectionName": connName, "bucket": bucket, "prefix": prefix, "remotePath": remotePath,
			"files": filesOk, "failed": filesFailed, "bytes": bytesOk, "status": status,
		})
	}
	_ = jobError
}

func (e *Engine) dialAndSftp(hostID string, rt *jobRuntime) (*sftp.Client, error) {
	if e.deps.DialHost == nil {
		return nil, NewError("主机不存在", 404)
	}
	conn, err := e.deps.DialHost(hostID)
	if err != nil {
		msg, st := DescribeRemoteError(err)
		return nil, NewError(msg, st)
	}
	rt.setConn(conn)
	sftpClient, err := conn.SFTP()
	if err != nil {
		_ = conn.Close()
		return nil, NewError("无法启动 SFTP 子系统："+sshpkg.DescribeError(err), 502)
	}
	rt.mu.Lock()
	rt.sftp = sftpClient
	rt.mu.Unlock()
	return sftpClient, nil
}

/* ---------------- to-cloud ---------------- */

type remoteItem struct {
	abs  string
	rel  string
	size int64
}

func collectRemoteFiles(c *sftp.Client, rootPath string, rt *jobRuntime) ([]remoteItem, int, error) {
	rootStat, err := sftpLstat(c, rootPath)
	if err != nil {
		msg, st := DescribeRemoteError(err)
		status := 502
		if st == 404 {
			status = 404
		}
		return nil, 0, NewError("无法访问远程路径 "+rootPath+"："+msg, status)
	}
	if isLinkMode(rootStat) {
		rootStat, err = c.Stat(rootPath)
		if err != nil {
			msg, st := DescribeRemoteError(err)
			status := 502
			if st == 404 {
				status = 404
			}
			return nil, 0, NewError("无法访问远程路径 "+rootPath+"："+msg, status)
		}
	}
	items := []remoteItem{}
	skippedLinks := 0
	if isFileMode(rootStat) {
		items = append(items, remoteItem{abs: rootPath, rel: BaseName(rootPath), size: rootStat.Size()})
		return items, skippedLinks, nil
	}
	if !rootStat.IsDir() {
		return nil, 0, NewError("远程路径既不是文件也不是目录", 400)
	}
	var walk func(dirAbs, relPrefix string, depth int) error
	walk = func(dirAbs, relPrefix string, depth int) error {
		if rt.isCanceled() {
			return CanceledError()
		}
		if depth > maxWalkDepth {
			return NewError("远程目录层级过深（超过 32 层）", 400)
		}
		list, err := c.ReadDir(dirAbs)
		if err != nil {
			msg, _ := DescribeRemoteError(err)
			return NewError("无法读取远程目录 "+dirAbs+"："+msg, 502)
		}
		sort.SliceStable(list, func(i, j int) bool { return list[i].Name() < list[j].Name() })
		for _, entry := range list {
			if rt.isCanceled() {
				return CanceledError()
			}
			name := entry.Name()
			if name == "" || name == "." || name == ".." {
				continue
			}
			abs := JoinRemote(dirAbs, name)
			rel := name
			if relPrefix != "" {
				rel = relPrefix + "/" + name
			}
			if isLinkMode(entry) {
				skippedLinks++
				continue
			}
			if entry.IsDir() {
				if err := walk(abs, rel, depth+1); err != nil {
					return err
				}
				continue
			}
			if isFileMode(entry) {
				if len(items) >= maxFilesPerJob {
					return NewError("文件数量超过 "+strconv.Itoa(maxFilesPerJob)+" 个，请拆分目录后分批传输", 413)
				}
				items = append(items, remoteItem{abs: abs, rel: rel, size: entry.Size()})
			}
		}
		return nil
	}
	if err := walk(rootPath, "", 0); err != nil {
		return nil, 0, err
	}
	return items, skippedLinks, nil
}

type progressReader struct {
	r   io.Reader
	eng *Engine
	id  string
	rt  *jobRuntime
}

func (p *progressReader) Read(b []byte) (int, error) {
	if p.rt.isCanceled() {
		return 0, CanceledError()
	}
	n, err := p.r.Read(b)
	if n > 0 {
		p.eng.addTransferred(p.id, int64(n))
	}
	if err == nil && p.rt.isCanceled() {
		return n, CanceledError()
	}
	return n, err
}

func (e *Engine) runToCloud(jobID string, conn *Conn, rt *jobRuntime) error {
	snap := e.snapshot(jobID)
	bucket := snap.Bucket
	if bucket == "" {
		return NewError("连接未设置 Bucket，无法传输", 400)
	}
	client, err := NewClient(*conn)
	if err != nil {
		return err
	}
	basePrefix, err := NormalizePrefix(snap.Prefix)
	if err != nil {
		return err
	}
	e.update(jobID, func(j *Job) { j.Message = "正在扫描远程目录…" })
	sftpClient, err := e.dialAndSftp(snap.HostID, rt)
	if err != nil {
		return err
	}
	e.logLine(jobID, "info", "连接主机成功，扫描远程路径 "+snap.RemotePath)
	items, skippedLinks, err := collectRemoteFiles(sftpClient, snap.RemotePath, rt)
	if err != nil {
		return err
	}
	if rt.isCanceled() {
		return CanceledError()
	}
	if len(items) == 0 {
		return NewError("远程路径下没有可上传的文件", 404)
	}
	var totalBytes int64
	for _, it := range items {
		totalBytes += it.size
	}
	e.update(jobID, func(j *Job) {
		j.TotalFiles = len(items)
		j.TotalBytes = totalBytes
	})
	e.logLine(jobID, "info", "发现 "+strconv.Itoa(len(items))+" 个文件，共 "+FormatBytesShort(totalBytes))
	if skippedLinks > 0 {
		e.logLine(jobID, "warn", "已跳过 "+strconv.Itoa(skippedLinks)+" 个符号链接")
	}
	e.persistNow(jobID)

	for _, item := range items {
		if rt.isCanceled() {
			return CanceledError()
		}
		key := JoinKey(basePrefix, item.rel)
		e.update(jobID, func(j *Job) {
			v := item.rel
			j.CurrentItem = &v
			j.Message = "正在上传 " + item.rel
		})
		e.mu.Lock()
		before := e.byID[jobID].TransferredBytes
		e.mu.Unlock()
		err := e.uploadOne(jobID, sftpClient, client, bucket, key, item, basePrefix, rt)
		if err != nil {
			if rt.isCanceled() || IsCanceled(err) {
				return CanceledError()
			}
			e.setTransferred(jobID, before)
			msg, _ := DescribeError(err)
			e.update(jobID, func(j *Job) {
				j.Stats.FilesFailed++
				j.CompletedFiles++
				j.appendLog("error", "上传失败 "+item.rel+"："+msg)
			})
			e.persistThrottled(jobID)
			continue
		}
		e.mu.Lock()
		j := e.byID[jobID]
		if j.TransferredBytes < before+item.size {
			j.TransferredBytes = before + item.size
		}
		j.Stats.FilesOk++
		j.Stats.BytesOk += item.size
		j.CompletedFiles++
		j.appendLog("success", "已上传 "+item.rel+"（"+FormatBytesShort(item.size)+"）→ "+key)
		e.mu.Unlock()
		e.persistThrottled(jobID)
	}
	return nil
}

func (e *Engine) uploadOne(jobID string, c *sftp.Client, client *minio.Client, bucket, key string, item remoteItem, basePrefix string, rt *jobRuntime) error {
	if rt.isCanceled() {
		return CanceledError()
	}
	ct := GuessMime(BaseName(key))
	if item.size <= 0 {
		_, err := PutEmpty(rt.ctx, client, bucket, key, ct)
		return err
	}
	f, err := c.Open(item.abs)
	if err != nil {
		return NewError(DescribeRemoteErrorString(err), 502)
	}
	rt.addObject(f)
	defer func() {
		_ = f.Close()
		rt.clearObjects()
	}()
	pr := &progressReader{r: f, eng: e, id: jobID, rt: rt}
	_, err = PutStream(rt.ctx, client, bucket, key, pr, item.size, ct)
	if err != nil {
		if rt.isCanceled() {
			return CanceledError()
		}
		return err
	}
	_ = basePrefix
	return nil
}

func DescribeRemoteErrorString(err error) string {
	msg, _ := DescribeRemoteError(err)
	return msg
}

/* ---------------- to-host ---------------- */

type sourceObject struct {
	key      string
	rel      string
	size     int64
	isMarker bool
}

func isUnsafeRel(rel string) bool {
	for _, p := range strings.Split(rel, "/") {
		if p == ".." || p == "." {
			return true
		}
	}
	return false
}

func (e *Engine) listSourceObjects(jobID string, conn *Conn, client *minio.Client) (source string, objs []sourceObject, err error) {
	snap := e.snapshot(jobID)
	bucket := snap.Bucket
	srcRaw := snap.Source
	if srcRaw == "" {
		srcRaw = snap.Prefix
	}
	source, err = NormalizePrefix(srcRaw)
	if err != nil {
		return "", nil, err
	}
	if source != "" {
		head, herr := headWithClient(context.Background(), client, bucket, source)
		if herr == nil {
			return source, []sourceObject{{key: source, rel: BaseName(source), size: head.Size}}, nil
		}
		_, st := DescribeError(herr)
		if st != 404 {
			return "", nil, herr
		}
	}
	basePrefix := ""
	if source != "" {
		basePrefix = source + "/"
	}
	all, err := listAllWithClient(context.Background(), client, bucket, basePrefix)
	if err != nil {
		return "", nil, err
	}
	out := []sourceObject{}
	for _, o := range all {
		rel := strings.TrimPrefix(o.Key, basePrefix)
		if rel == "" {
			continue
		}
		out = append(out, sourceObject{key: o.Key, rel: rel, size: o.Size, isMarker: strings.HasSuffix(o.Key, "/")})
	}
	return source, out, nil
}

func (e *Engine) runToHost(jobID string, conn *Conn, rt *jobRuntime) error {
	snap := e.snapshot(jobID)
	bucket := snap.Bucket
	if bucket == "" {
		return NewError("连接未设置 Bucket，无法传输", 400)
	}
	client, err := NewClient(*conn)
	if err != nil {
		return err
	}
	e.update(jobID, func(j *Job) { j.Message = "正在列举对象存储中的文件…" })
	_, objs, err := e.listSourceObjects(jobID, conn, client)
	if err != nil {
		return err
	}
	files := []sourceObject{}
	markers := []sourceObject{}
	for _, o := range objs {
		if o.isMarker {
			if !isUnsafeRel(o.rel) {
				markers = append(markers, o)
			}
		} else if !isUnsafeRel(o.rel) {
			files = append(files, o)
		}
	}
	if len(files) == 0 && len(markers) == 0 {
		return NewError("对象存储中没有找到匹配的文件", 404)
	}
	var totalBytes int64
	for _, f := range files {
		totalBytes += f.size
	}
	e.update(jobID, func(j *Job) {
		j.TotalFiles = len(files)
		j.TotalBytes = totalBytes
	})
	e.logLine(jobID, "info", "共找到 "+strconv.Itoa(len(files))+" 个文件，共 "+FormatBytesShort(totalBytes))
	e.persistNow(jobID)
	destRoot, err := NormalizeRemotePath(snap.RemotePath, "/")
	if err != nil {
		return err
	}
	sftpClient, err := e.dialAndSftp(snap.HostID, rt)
	if err != nil {
		return err
	}
	e.update(jobID, func(j *Job) { j.Message = "正在准备远程目录…" })
	if err := sftpMkdirp(sftpClient, destRoot); err != nil {
		return err
	}
	ensured := map[string]bool{destRoot: true}
	ensureDir := func(dir string) error {
		if ensured[dir] {
			return nil
		}
		if err := sftpMkdirp(sftpClient, dir); err != nil {
			return err
		}
		ensured[dir] = true
		return nil
	}
	for _, marker := range markers {
		if rt.isCanceled() {
			return CanceledError()
		}
		dirRel := strings.TrimRight(marker.rel, "/")
		if dirRel == "" {
			continue
		}
		if err := ensureDir(JoinRemote(destRoot, dirRel)); err != nil {
			return err
		}
	}
	for _, item := range files {
		if rt.isCanceled() {
			return CanceledError()
		}
		destPath := JoinRemote(destRoot, item.rel)
		e.update(jobID, func(j *Job) {
			v := item.rel
			j.CurrentItem = &v
			j.Message = "正在下载 " + item.rel
		})
		e.mu.Lock()
		before := e.byID[jobID].TransferredBytes
		e.mu.Unlock()
		err := e.downloadOne(jobID, sftpClient, client, bucket, item, destPath, ensureDir, rt)
		if err != nil {
			if rt.isCanceled() || IsCanceled(err) {
				return CanceledError()
			}
			e.setTransferred(jobID, before)
			msg, _ := DescribeError(err)
			e.update(jobID, func(j *Job) {
				j.Stats.FilesFailed++
				j.CompletedFiles++
				j.appendLog("error", "下载失败 "+item.key+"："+msg)
			})
			e.persistThrottled(jobID)
			continue
		}
		e.mu.Lock()
		j := e.byID[jobID]
		if j.TransferredBytes < before+item.size {
			j.TransferredBytes = before + item.size
		}
		j.Stats.FilesOk++
		j.Stats.BytesOk += item.size
		j.CompletedFiles++
		j.appendLog("success", "已下载 "+item.key+" → "+destPath+"（"+FormatBytesShort(item.size)+"）")
		e.mu.Unlock()
		e.persistThrottled(jobID)
	}
	return nil
}

func (e *Engine) downloadOne(jobID string, c *sftp.Client, client *minio.Client, bucket string, item sourceObject, destPath string, ensureDir func(string) error, rt *jobRuntime) error {
	if err := ensureDir(ParentRemote(destPath)); err != nil {
		return err
	}
	stream, err := getObjectWithClient(context.Background(), client, bucket, item.key)
	if err != nil {
		return err
	}
	rt.addObject(stream.Body)
	defer func() {
		_ = stream.Body.Close()
		rt.clearObjects()
	}()
	wf, err := c.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return NewError("无法写入远程文件 "+destPath+"："+DescribeRemoteErrorString(err), 502)
	}
	buf := make([]byte, 128*1024)
	written := int64(0)
	var copyErr error
	for {
		if rt.isCanceled() {
			copyErr = CanceledError()
			break
		}
		n, rerr := stream.Body.Read(buf)
		if n > 0 {
			if _, werr := wf.Write(buf[:n]); werr != nil {
				copyErr = NewError("写入远程文件失败："+DescribeRemoteErrorString(werr), 502)
				break
			}
			written += int64(n)
			e.addTransferred(jobID, int64(n))
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			if rt.isCanceled() {
				copyErr = CanceledError()
			} else {
				copyErr = rerr
			}
			break
		}
	}
	cerr := wf.Close()
	if copyErr != nil {
		_ = c.Remove(destPath)
		return copyErr
	}
	if cerr != nil {
		_ = c.Remove(destPath)
		return NewError("写入远程文件失败："+DescribeRemoteErrorString(cerr), 502)
	}
	if rt.isCanceled() {
		_ = c.Remove(destPath)
		return CanceledError()
	}
	_ = written
	return nil
}

/* ---------------- scheduler ---------------- */

func resolveSchedulerIntervalMs() int {
	raw := strings.TrimSpace(os.Getenv("STORAGE_SCHEDULER_INTERVAL_MS"))
	if raw != "" {
		if n, err := strconv.ParseFloat(raw, 64); err == nil && n >= 300 {
			if n > 3600000 {
				n = 3600000
			}
			return int(n)
		}
	}
	return 30000
}

func (e *Engine) startScheduler() {
	interval := resolveSchedulerIntervalMs()
	ctx, cancel := context.WithCancel(context.Background())
	e.schedMu.Lock()
	e.intervalMs = interval
	e.startedAt = NowISO()
	e.schedCancel = cancel
	done := make(chan struct{})
	e.schedDone = done
	e.schedMu.Unlock()
	go func() {
		defer close(done)
		initial := time.Duration(interval) * time.Millisecond
		if initial > 1500*time.Millisecond {
			initial = 1500 * time.Millisecond
		}
		timer := time.NewTimer(initial)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			e.tickScheduler()
		}
		tick := time.NewTicker(time.Duration(interval) * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				e.tickScheduler()
			}
		}
	}()
}

// StopScheduler stops the background scheduler (used by tests / shutdown).
func (e *Engine) StopScheduler() {
	e.schedMu.Lock()
	cancel := e.schedCancel
	done := e.schedDone
	e.schedCancel = nil
	e.schedMu.Unlock()
	if cancel != nil {
		cancel()
		if done != nil {
			<-done
		}
	}
}

// TickScheduler runs one scheduler pass (exported for tests).
func (e *Engine) TickScheduler() { e.tickScheduler() }

func (e *Engine) tickScheduler() {
	if e.deps.GetBackup == nil {
		return
	}
	defer func() {
		now := NowISO()
		e.schedMu.Lock()
		e.lastTickAt = &now
		e.schedMu.Unlock()
	}()
	// Load backups via dependency: scan ids from store through List? Engine deps only has GetBackup.
	// We add ListBackups through Audit-free hook: use a dedicated optional dep.
	if e.deps.ListBackupRecords == nil {
		return
	}
	recs, err := e.deps.ListBackupRecords()
	if err != nil {
		return
	}
	now := time.Now()
	due := []store.StorageBackupRecord{}
	for _, b := range recs {
		if !b.Enabled || b.NextRunAt == "" || b.LastStatus == "running" {
			continue
		}
		t, perr := parseISOTime(b.NextRunAt)
		if perr != nil {
			continue
		}
		if !t.After(now) {
			due = append(due, b)
		}
	}
	if len(due) == 0 {
		return
	}
	if e.activeBackupCount() > 0 {
		return
	}
	for _, b := range due {
		if e.activeBackupCount() > 0 {
			break
		}
		_, _, _ = e.StartBackupRun(b.ID, "schedule")
	}
}

func parseISOTime(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t, nil
	}
	return time.Parse(time.RFC3339, s)
}

// SchedulerStatus matches SchedulerStatus in lib/storage/types.ts.
type SchedulerStatus struct {
	IntervalMs         int     `json:"intervalMs"`
	StartedAt          string  `json:"startedAt,omitempty"`
	LastTickAt         *string `json:"lastTickAt"`
	ActiveBackups      int     `json:"activeBackups"`
	TestMode           bool    `json:"testMode"`
	MinIntervalMinutes int     `json:"minIntervalMinutes"`
}

// SchedulerStatus returns the current scheduler snapshot.
func (e *Engine) SchedulerStatus() SchedulerStatus {
	e.schedMu.Lock()
	interval := e.intervalMs
	started := e.startedAt
	var lastTick *string
	if e.lastTickAt != nil {
		v := *e.lastTickAt
		lastTick = &v
	}
	e.schedMu.Unlock()
	if interval == 0 {
		interval = resolveSchedulerIntervalMs()
	}
	testMode := strings.TrimSpace(os.Getenv("NEBULA_STORAGE_TEST_MODE")) == "1"
	minInterval := 5
	if testMode {
		minInterval = 1
	}
	return SchedulerStatus{
		IntervalMs: interval, StartedAt: started, LastTickAt: lastTick,
		ActiveBackups: e.activeBackupCount(), TestMode: testMode, MinIntervalMinutes: minInterval,
	}
}

var _ = errors.New
