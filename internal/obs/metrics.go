package obs

import (
	"fmt"
	"math"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Histogram buckets in seconds for HTTP request duration.
var DurationBuckets = []float64{0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

type httpKey struct {
	method string
	group  string
	status string
}

type histogram struct {
	counts []uint64 // per bucket (non-cumulative)
	count  uint64
	sum    float64
}

var (
	metricsMu sync.Mutex
	httpReqs  = map[httpKey]uint64{}
	httpHist  = histogram{counts: make([]uint64, len(DurationBuckets))}
	httpBytes uint64 // atomic
	sshOps    = map[string]uint64{}
	sftpOps   = map[string]uint64{}

	// SSH pool snapshot (updated by internal/sshpkg).
	poolOpen    atomic.Int64
	poolHits    atomic.Uint64
	poolMisses  atomic.Uint64
	poolCreated atomic.Uint64
	poolClosed  atomic.Uint64
	poolEvicted atomic.Uint64

	// Dynamic gauge providers injected by the API layer (nil-safe).
	terminalSessionsFn func() int
	forwardRunningFn   func() int
	pluginRunningFn    func() int
	dbSizeFn           func() (dbBytes, walBytes int64)
	backupCountFn      func() (int, string)

	startedAt = time.Now()
)

// SetTerminalSessionsFunc installs a provider for the active WebSocket terminal count.
func SetTerminalSessionsFunc(fn func() int) {
	metricsMu.Lock()
	terminalSessionsFn = fn
	metricsMu.Unlock()
}

// SetForwardRunningFunc installs a provider for the running forward rule count.
func SetForwardRunningFunc(fn func() int) {
	metricsMu.Lock()
	forwardRunningFn = fn
	metricsMu.Unlock()
}

// SetPluginRunningFunc installs a provider for the running plugin count.
func SetPluginRunningFunc(fn func() int) {
	metricsMu.Lock()
	pluginRunningFn = fn
	metricsMu.Unlock()
}

// SetDBSizeFunc installs a provider for DB/WAL sizes in bytes.
func SetDBSizeFunc(fn func() (dbBytes, walBytes int64)) {
	metricsMu.Lock()
	dbSizeFn = fn
	metricsMu.Unlock()
}

// SetBackupCountFunc installs a provider for the number of on-disk backups and last backup time.
func SetBackupCountFunc(fn func() (int, string)) {
	metricsMu.Lock()
	backupCountFn = fn
	metricsMu.Unlock()
}

// SetSSHPoolSnapshot updates SSH pool gauges/counters.
func SetSSHPoolSnapshot(open int64, hits, misses, created, closed, evicted uint64) {
	poolOpen.Store(open)
	poolHits.Store(hits)
	poolMisses.Store(misses)
	poolCreated.Store(created)
	poolClosed.Store(closed)
	poolEvicted.Store(evicted)
}

// IncSSHOp counts one SSH-level operation (exec, dial, shell, sftp_open...).
func IncSSHOp(op string) {
	if op == "" {
		op = "other"
	}
	metricsMu.Lock()
	sshOps[op]++
	metricsMu.Unlock()
}

// IncSFTPOp counts one SFTP operation (list, stat, mkdir, rename, delete, read, write...).
func IncSFTPOp(op string) {
	if op == "" {
		op = "other"
	}
	metricsMu.Lock()
	sftpOps[op]++
	metricsMu.Unlock()
}

// HTTPGroup derives the low-cardinality group label from a request path.
func HTTPGroup(path string) string {
	switch {
	case strings.HasPrefix(path, "/api/"):
		rest := strings.TrimPrefix(path, "/api/")
		if i := strings.IndexByte(rest, '/'); i >= 0 {
			rest = rest[:i]
		}
		if rest == "" {
			return "root"
		}
		return rest
	case path == "/metrics":
		return "metrics"
	case path == "/ws/terminal" || strings.HasPrefix(path, "/ws/"):
		return "ws"
	case strings.HasPrefix(path, "/assets/"), path == "/", path == "/index.html":
		return "static"
	default:
		return "other"
	}
}

// ObserveHTTP records one completed HTTP request.
func ObserveHTTP(method, path string, status int, duration time.Duration, bytes int64) {
	group := HTTPGroup(path)
	st := fmt.Sprintf("%d", status)
	metricsMu.Lock()
	httpReqs[httpKey{method: method, group: group, status: st}]++
	sec := duration.Seconds()
	idx := len(DurationBuckets) // +Inf bucket
	for i, b := range DurationBuckets {
		if sec <= b {
			idx = i
			break
		}
	}
	if idx < len(DurationBuckets) {
		httpHist.counts[idx]++
	}
	httpHist.count++
	httpHist.sum += sec
	metricsMu.Unlock()
	if bytes > 0 {
		atomic.AddUint64(&httpBytes, uint64(bytes))
	}
}

// UptimeSeconds returns seconds since process start (observation package load).
func UptimeSeconds() float64 {
	return time.Since(startedAt).Seconds()
}

func promEscape(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}

func fmtFloat(v float64) string {
	if math.IsInf(v, 1) {
		return "+Inf"
	}
	if v == math.Trunc(v) && math.Abs(v) < 1e15 {
		return fmt.Sprintf("%.0f", v)
	}
	return fmt.Sprintf("%g", v)
}

// RenderMetrics renders all metrics in Prometheus text exposition format.
func RenderMetrics(now time.Time) string {
	var b strings.Builder

	// --- HTTP requests ---
	metricsMu.Lock()
	keys := make([]httpKey, 0, len(httpReqs))
	for k := range httpReqs {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, c := keys[i], keys[j]
		if a.group != c.group {
			return a.group < c.group
		}
		if a.method != c.method {
			return a.method < c.method
		}
		return a.status < c.status
	})
	httpCopy := make(map[httpKey]uint64, len(httpReqs))
	for k, v := range httpReqs {
		httpCopy[k] = v
	}
	histCopy := histogram{counts: append([]uint64(nil), httpHist.counts...), count: httpHist.count, sum: httpHist.sum}
	sshCopy := make(map[string]uint64, len(sshOps))
	for k, v := range sshOps {
		sshCopy[k] = v
	}
	sftpCopy := make(map[string]uint64, len(sftpOps))
	for k, v := range sftpOps {
		sftpCopy[k] = v
	}
	terminalFn := terminalSessionsFn
	forwardFn := forwardRunningFn
	pluginFn := pluginRunningFn
	dbSizeProvider := dbSizeFn
	backupFn := backupCountFn
	metricsMu.Unlock()

	b.WriteString("# HELP nebula_http_requests_total Total HTTP requests handled.\n")
	b.WriteString("# TYPE nebula_http_requests_total counter\n")
	for _, k := range keys {
		fmt.Fprintf(&b, "nebula_http_requests_total{method=\"%s\",group=\"%s\",status=\"%s\"} %d\n",
			promEscape(k.method), promEscape(k.group), promEscape(k.status), httpCopy[k])
	}

	b.WriteString("# HELP nebula_http_request_duration_seconds HTTP request latency histogram.\n")
	b.WriteString("# TYPE nebula_http_request_duration_seconds histogram\n")
	var cumulative uint64
	for i, le := range DurationBuckets {
		cumulative += histCopy.counts[i]
		fmt.Fprintf(&b, "nebula_http_request_duration_seconds_bucket{le=\"%s\"} %d\n", fmtFloat(le), cumulative)
	}
	fmt.Fprintf(&b, "nebula_http_request_duration_seconds_bucket{le=\"+Inf\"} %d\n", histCopy.count)
	fmt.Fprintf(&b, "nebula_http_request_duration_seconds_sum %s\n", fmtFloat(histCopy.sum))
	fmt.Fprintf(&b, "nebula_http_request_duration_seconds_count %d\n", histCopy.count)

	b.WriteString("# HELP nebula_http_response_bytes_total Total bytes written by HTTP responses.\n")
	b.WriteString("# TYPE nebula_http_response_bytes_total counter\n")
	fmt.Fprintf(&b, "nebula_http_response_bytes_total %d\n", atomic.LoadUint64(&httpBytes))

	// --- terminals ---
	termActive := 0
	if terminalFn != nil {
		termActive = terminalFn()
	}
	b.WriteString("# HELP nebula_terminal_sessions_active Active WebSocket terminal sessions.\n")
	b.WriteString("# TYPE nebula_terminal_sessions_active gauge\n")
	fmt.Fprintf(&b, "nebula_terminal_sessions_active %d\n", termActive)

	// --- SSH pool ---
	b.WriteString("# HELP nebula_ssh_pool_open Open idle connections in the SSH connection pool.\n")
	b.WriteString("# TYPE nebula_ssh_pool_open gauge\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_open %d\n", poolOpen.Load())
	b.WriteString("# HELP nebula_ssh_pool_hits_total Reused connections from the SSH pool.\n")
	b.WriteString("# TYPE nebula_ssh_pool_hits_total counter\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_hits_total %d\n", poolHits.Load())
	b.WriteString("# HELP nebula_ssh_pool_misses_total Pool lookups that had to dial a new connection.\n")
	b.WriteString("# TYPE nebula_ssh_pool_misses_total counter\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_misses_total %d\n", poolMisses.Load())
	b.WriteString("# HELP nebula_ssh_pool_created_total Connections created by the SSH pool.\n")
	b.WriteString("# TYPE nebula_ssh_pool_created_total counter\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_created_total %d\n", poolCreated.Load())
	b.WriteString("# HELP nebula_ssh_pool_closed_total Connections closed by the SSH pool.\n")
	b.WriteString("# TYPE nebula_ssh_pool_closed_total counter\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_closed_total %d\n", poolClosed.Load())
	b.WriteString("# HELP nebula_ssh_pool_evicted_total Idle connections evicted by the SSH pool.\n")
	b.WriteString("# TYPE nebula_ssh_pool_evicted_total counter\n")
	fmt.Fprintf(&b, "nebula_ssh_pool_evicted_total %d\n", poolEvicted.Load())

	b.WriteString("# HELP nebula_ssh_operations_total SSH-level operations.\n")
	b.WriteString("# TYPE nebula_ssh_operations_total counter\n")
	for _, k := range sortedKeys(sshCopy) {
		fmt.Fprintf(&b, "nebula_ssh_operations_total{op=\"%s\"} %d\n", promEscape(k), sshCopy[k])
	}
	b.WriteString("# HELP nebula_sftp_operations_total SFTP operations.\n")
	b.WriteString("# TYPE nebula_sftp_operations_total counter\n")
	for _, k := range sortedKeys(sftpCopy) {
		fmt.Fprintf(&b, "nebula_sftp_operations_total{op=\"%s\"} %d\n", promEscape(k), sftpCopy[k])
	}

	// --- forwards / plugins ---
	fwdRunning := 0
	if forwardFn != nil {
		fwdRunning = forwardFn()
	}
	b.WriteString("# HELP nebula_forwards_running Running port-forward rules.\n")
	b.WriteString("# TYPE nebula_forwards_running gauge\n")
	fmt.Fprintf(&b, "nebula_forwards_running %d\n", fwdRunning)
	if pluginFn != nil {
		b.WriteString("# HELP nebula_plugins_running Running plugin processes.\n")
		b.WriteString("# TYPE nebula_plugins_running gauge\n")
		fmt.Fprintf(&b, "nebula_plugins_running %d\n", pluginFn())
	}

	// --- DB ---
	var dbBytes, walBytes int64
	if dbSizeProvider != nil {
		dbBytes, walBytes = dbSizeProvider()
	}
	b.WriteString("# HELP nebula_db_size_bytes SQLite main database file size in bytes.\n")
	b.WriteString("# TYPE nebula_db_size_bytes gauge\n")
	fmt.Fprintf(&b, "nebula_db_size_bytes %d\n", dbBytes)
	b.WriteString("# HELP nebula_db_wal_size_bytes SQLite WAL file size in bytes.\n")
	b.WriteString("# TYPE nebula_db_wal_size_bytes gauge\n")
	fmt.Fprintf(&b, "nebula_db_wal_size_bytes %d\n", walBytes)
	if backupFn != nil {
		cnt, last := backupFn()
		b.WriteString("# HELP nebula_db_backups_count Number of on-disk SQLite backups.\n")
		b.WriteString("# TYPE nebula_db_backups_count gauge\n")
		fmt.Fprintf(&b, "nebula_db_backups_count %d\n", cnt)
		if last != "" {
			if t, err := time.Parse(time.RFC3339, last); err == nil {
				b.WriteString("# HELP nebula_db_last_backup_timestamp_seconds Unix timestamp of the last successful backup.\n")
				b.WriteString("# TYPE nebula_db_last_backup_timestamp_seconds gauge\n")
				fmt.Fprintf(&b, "nebula_db_last_backup_timestamp_seconds %d\n", t.Unix())
			}
		}
	}

	// --- process / runtime ---
	b.WriteString("# HELP nebula_uptime_seconds Process uptime in seconds.\n")
	b.WriteString("# TYPE nebula_uptime_seconds gauge\n")
	fmt.Fprintf(&b, "nebula_uptime_seconds %s\n", fmtFloat(now.Sub(startedAt).Seconds()))
	b.WriteString("# HELP nebula_start_time_seconds Process start time as Unix timestamp.\n")
	b.WriteString("# TYPE nebula_start_time_seconds gauge\n")
	fmt.Fprintf(&b, "nebula_start_time_seconds %d\n", startedAt.Unix())
	b.WriteString("# HELP nebula_go_goroutines Number of goroutines.\n")
	b.WriteString("# TYPE nebula_go_goroutines gauge\n")
	fmt.Fprintf(&b, "nebula_go_goroutines %d\n", runtime.NumGoroutine())
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	b.WriteString("# HELP nebula_go_mem_alloc_bytes Bytes of allocated heap objects.\n")
	b.WriteString("# TYPE nebula_go_mem_alloc_bytes gauge\n")
	fmt.Fprintf(&b, "nebula_go_mem_alloc_bytes %d\n", ms.Alloc)
	b.WriteString("# HELP nebula_go_mem_sys_bytes Total bytes of memory obtained from the OS.\n")
	b.WriteString("# TYPE nebula_go_mem_sys_bytes gauge\n")
	fmt.Fprintf(&b, "nebula_go_mem_sys_bytes %d\n", ms.Sys)
	b.WriteString("# HELP nebula_go_mem_heap_inuse_bytes Bytes in in-use heap spans.\n")
	b.WriteString("# TYPE nebula_go_mem_heap_inuse_bytes gauge\n")
	fmt.Fprintf(&b, "nebula_go_mem_heap_inuse_bytes %d\n", ms.HeapInuse)
	b.WriteString("# HELP nebula_go_gc_cycles_total Number of completed GC cycles.\n")
	b.WriteString("# TYPE nebula_go_gc_cycles_total counter\n")
	fmt.Fprintf(&b, "nebula_go_gc_cycles_total %d\n", ms.NumGC)
	return b.String()
}

func sortedKeys(m map[string]uint64) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ResetMetrics clears all counters/histograms (used by tests).
func ResetMetrics() {
	metricsMu.Lock()
	httpReqs = map[httpKey]uint64{}
	httpHist = histogram{counts: make([]uint64, len(DurationBuckets))}
	sshOps = map[string]uint64{}
	sftpOps = map[string]uint64{}
	metricsMu.Unlock()
	atomic.StoreUint64(&httpBytes, 0)
	SetSSHPoolSnapshot(0, 0, 0, 0, 0, 0)
}

// CurrentStartedAt returns the package start time (exposed for /api/system/info).
func CurrentStartedAt() time.Time { return startedAt }
