package monitor

import (
	"math"
	"strconv"
	"strings"
	"time"
)

/* ------------------------------ parsing ------------------------------ */

func atoiDefault(s string, def int) int {
	v, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return def
	}
	return v
}

func atou64Default(s string, def uint64) uint64 {
	v, err := strconv.ParseUint(strings.TrimSpace(s), 10, 64)
	if err != nil {
		return def
	}
	return v
}

func atofDefault(s string, def float64) float64 {
	v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return def
	}
	return v
}

func clampPct(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

// ParseCollectOutput parses the KEY=VALUE + @@TOPCPU/@@TOPMEM script output
// into a Metrics value. ts is the sample timestamp.
func ParseCollectOutput(out string, ts int64) (*Metrics, error) {
	normalized := strings.ReplaceAll(out, "\r\n", "\n")
	kv := map[string]string{}
	topCPU := make([]TopProc, 0, 5)
	topMem := make([]TopProc, 0, 5)
	section := ""
	haveCPU := false
	for _, raw := range strings.Split(normalized, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || line == "BEGIN_METRICS" {
			continue
		}
		if strings.HasPrefix(line, "@@") {
			switch line {
			case "@@TOPCPU":
				section = "cpu"
			case "@@TOPMEM":
				section = "mem"
			case "@@END":
				section = "end"
			default:
				section = ""
			}
			continue
		}
		if section == "" {
			if idx := strings.Index(line, "="); idx > 0 {
				k := strings.TrimSpace(line[:idx])
				v := strings.TrimSpace(line[idx+1:])
				if isUpperKey(k) {
					kv[k] = v
				}
			}
			continue
		}
		if section == "cpu" || section == "mem" {
			p, ok := parseProcLine(line)
			if !ok {
				continue
			}
			if section == "cpu" {
				if len(topCPU) < 5 {
					topCPU = append(topCPU, p)
				}
			} else if len(topMem) < 5 {
				topMem = append(topMem, p)
			}
		}
	}
	if _, ok := kv["CPU"]; !ok {
		if kv["NEBULA_ERR"] != "" {
			return nil, errBadGateway("目标主机采集失败：" + kv["NEBULA_ERR"])
		}
		return nil, errBadGateway("采集输出格式无效（缺少 CPU 指标）")
	}
	haveCPU = true
	_ = haveCPU

	m := &Metrics{TS: ts, DiskMount: "/", TopCPU: topCPU, TopMem: topMem}
	m.CPUPercent = clampPct(atofDefault(kv["CPU"], 0))
	m.MemTotal = atou64Default(kv["MEM_TOTAL_KB"], 0) * 1024
	m.MemAvailable = atou64Default(kv["MEM_AVAIL_KB"], 0) * 1024
	if m.MemAvailable > m.MemTotal {
		m.MemAvailable = m.MemTotal
	}
	m.MemUsed = m.MemTotal - m.MemAvailable
	if m.MemTotal > 0 {
		m.MemPercent = clampPct(float64(m.MemUsed) / float64(m.MemTotal) * 100)
	}
	m.SwapTotal = atou64Default(kv["SWAP_TOTAL_KB"], 0) * 1024
	swapFree := atou64Default(kv["SWAP_FREE_KB"], 0) * 1024
	if swapFree > m.SwapTotal {
		swapFree = m.SwapTotal
	}
	m.SwapUsed = m.SwapTotal - swapFree
	if m.SwapTotal > 0 {
		m.SwapPercent = clampPct(float64(m.SwapUsed) / float64(m.SwapTotal) * 100)
	}
	m.Load1 = atofDefault(kv["LOAD1"], 0)
	m.Load5 = atofDefault(kv["LOAD5"], 0)
	m.Load15 = atofDefault(kv["LOAD15"], 0)
	cores := atoiDefault(kv["CORES"], 1)
	if cores < 1 {
		cores = 1
	}
	m.CPUCores = cores
	m.LoadPerCore = m.Load1 / float64(cores)
	m.DiskTotal = atou64Default(kv["DISK_TOTAL"], 0) * 1024
	m.DiskUsed = atou64Default(kv["DISK_USED"], 0) * 1024
	m.DiskAvailable = atou64Default(kv["DISK_AVAIL"], 0) * 1024
	if m.DiskTotal > 0 {
		m.DiskPercent = clampPct(float64(m.DiskUsed) / float64(m.DiskTotal) * 100)
	} else if pct := atofDefault(kv["DISK_PCT"], 0); pct > 0 {
		m.DiskPercent = clampPct(pct)
	}
	m.UptimeSec = atofDefault(kv["UPTIME"], 0)
	m.ProcessCount = atoiDefault(kv["PROCS"], 0)
	m.NetRxBytes = atou64Default(kv["NET_RX"], 0)
	m.NetTxBytes = atou64Default(kv["NET_TX"], 0)
	return m, nil
}

func parseProcLine(line string) (TopProc, bool) {
	parts := strings.SplitN(line, "|", 4)
	if len(parts) < 4 {
		return TopProc{}, false
	}
	pid := atoiDefault(parts[0], -1)
	if pid < 0 {
		return TopProc{}, false
	}
	comm := strings.TrimSpace(parts[3])
	if comm == "" {
		comm = "?"
	}
	if len(comm) > 64 {
		comm = comm[:64]
	}
	return TopProc{
		PID:  pid,
		PCPU: atofDefault(parts[1], 0),
		PMEM: atofDefault(parts[2], 0),
		Comm: comm,
	}, true
}

/* ------------------------------ collection ------------------------------ */

// CollectMetrics collects a host sample over the runner in one SSH command.
func CollectMetrics(r Runner, timeout time.Duration) (*Metrics, error) {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	start := time.Now()
	res, err := execChecked(r, collectScript, nil, timeout)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 && strings.TrimSpace(res.Stdout) == "" {
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = "退出码 " + strconv.Itoa(res.Code)
		}
		return nil, errBadGateway("采集主机指标失败：" + msg)
	}
	m, err := ParseCollectOutput(res.Stdout, nowUnix())
	if err != nil {
		return nil, err
	}
	m.CollectedAt = nowUnixMilli()
	m.CollectionMs = time.Since(start).Milliseconds()
	return m, nil
}

// ComputeRates fills NetRxRate/NetTxRate using the previous sample (bytes/sec).
func ComputeRates(prev *Metrics, cur *Metrics) {
	if prev == nil || cur == nil || prev.TS <= 0 || cur.TS <= 0 {
		return
	}
	dt := float64(cur.TS - prev.TS)
	if dt <= 0 {
		dt = 1
	}
	if cur.NetRxBytes >= prev.NetRxBytes {
		cur.NetRxRate = round2(float64(cur.NetRxBytes-prev.NetRxBytes) / dt)
	}
	if cur.NetTxBytes >= prev.NetTxBytes {
		cur.NetTxRate = round2(float64(cur.NetTxBytes-prev.NetTxBytes) / dt)
	}
}

// ProbeSite runs the HTTP probe on the target host.
func ProbeSite(r Runner, url string, domain string, port int) (ProbeResult, error) {
	var script string
	if url != "" {
		script = probeSiteScript(url)
	} else {
		script = probeSiteLocalScript(domain, port)
	}
	res, err := execChecked(r, script, nil, 15*time.Second)
	if err != nil {
		return ProbeResult{}, err
	}
	return ParseProbeOutput(res.Stdout), nil
}

// CheckProcess counts matching processes on the target host.
func CheckProcess(r Runner, name string) (int, error) {
	res, err := execChecked(r, processCheckScript(name), nil, 10*time.Second)
	if err != nil {
		return 0, err
	}
	kv := parseKeyValues(res.Stdout)
	return atoiDefault(kv["PROC_COUNT"], 0), nil
}

// CheckNginxActive reports whether systemctl is-active nginx == active.
func CheckNginxActive(r Runner) (bool, string, error) {
	res, err := execChecked(r, nginxActiveScript, nil, 10*time.Second)
	if err != nil {
		return false, "", err
	}
	kv := parseKeyValues(res.Stdout)
	state := kv["NGINX_STATE"]
	if state == "" {
		state = "inactive"
	}
	return state == "active", state, nil
}

/* ------------------------------ rule evaluation ------------------------------ */

// Compare evaluates the comparator against (value, threshold).
func Compare(comparator string, value, threshold float64) bool {
	switch comparator {
	case ">":
		return value > threshold
	case ">=":
		return value >= threshold
	case "<":
		return value < threshold
	case "<=":
		return value <= threshold
	case "==":
		return value == threshold
	case "!=":
		return value != threshold
	case "down":
		return value >= 1
	}
	return false
}

// RequiredFails returns how many consecutive failures are needed before an
// alert fires (failCount defaults to 1; durationSec can also be used with the
// target interval to derive a count when failCount is unset).
func RequiredFails(rule Rule, intervalSec int) int {
	if rule.FailCount > 0 {
		return rule.FailCount
	}
	if rule.DurationSec > 0 {
		if intervalSec < 1 {
			intervalSec = 1
		}
		n := int(math.Ceil(float64(rule.DurationSec) / float64(intervalSec)))
		if n < 1 {
			n = 1
		}
		if n > MaxFailCount {
			n = MaxFailCount
		}
		return n
	}
	return 1
}

// EvaluateNumeric evaluates a rule against a value (0/1 for status metrics)
// and reports whether it is triggered.
func EvaluateNumeric(rule Rule, value float64) bool {
	if IsDownMetric(rule.Metric) {
		cur := 0.0
		if value != 0 {
			cur = 1
		}
		switch rule.Comparator {
		case "==":
			return cur == 1
		case "!=":
			return cur != 1
		default:
			return cur >= 1
		}
	}
	return Compare(rule.Comparator, value, rule.Threshold)
}

// MetricValue extracts the numeric value for a numeric metric from Metrics.
func MetricValue(m *Metrics, metric string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	switch metric {
	case "cpu_percent":
		return round1(m.CPUPercent), true
	case "mem_percent":
		return round1(m.MemPercent), true
	case "disk_percent":
		return round1(m.DiskPercent), true
	case "load1":
		return round2(m.Load1), true
	case "load_per_core":
		return round2(m.LoadPerCore), true
	case "swap_percent":
		return round1(m.SwapPercent), true
	}
	return 0, false
}

// FormatMetricValue renders a value for alert messages.
func FormatMetricValue(metric string, v float64) string {
	switch metric {
	case "cpu_percent", "mem_percent", "disk_percent", "swap_percent":
		return strconv.FormatFloat(round1(v), 'f', 1, 64) + "%"
	case "load1", "load_per_core":
		return strconv.FormatFloat(round2(v), 'f', 2, 64)
	}
	if IsDownMetric(metric) {
		if v >= 1 {
			return "异常"
		}
		return "正常"
	}
	return strconv.FormatFloat(v, 'f', 2, 64)
}

// FormatCondition renders a human-readable condition summary (Chinese).
func FormatCondition(r Rule) string {
	metricLabel := map[string]string{
		"cpu_percent": "CPU 使用率", "mem_percent": "内存使用率", "disk_percent": "磁盘使用率",
		"load1": "1 分钟负载", "load_per_core": "每核负载", "swap_percent": "Swap 使用率",
		"nginx_down": "Nginx 未运行", "site_down": "站点不可访问", "host_down": "主机离线",
		"process_missing": "进程不存在",
	}[r.Metric]
	if metricLabel == "" {
		metricLabel = r.Metric
	}
	compLabel := map[string]string{">": ">", ">=": "≥", "<": "<", "<=": "≤", "==": "=", "!=": "≠", "down": "不可用"}[r.Comparator]
	if IsDownMetric(r.Metric) {
		if r.Comparator == "!=" {
			return metricLabel + " 恢复正常"
		}
		return metricLabel
	}
	unit := ""
	if strings.HasSuffix(r.Metric, "_percent") {
		unit = "%"
	}
	cond := metricLabel + " " + compLabel + " " + strconv.FormatFloat(r.Threshold, 'f', -1, 64) + unit
	n := RequiredFails(r, 0)
	if n > 1 {
		cond += " 连续 " + strconv.Itoa(n) + " 次"
	}
	return cond
}

// BuildAlertMessage builds a human-readable alert description.
func BuildAlertMessage(r Rule, hostName string, value float64) string {
	prefix := "主机 " + hostName
	if hostName == "" {
		prefix = "主机"
	}
	switch r.Metric {
	case "site_down":
		target := ""
		if r.Target != nil {
			if r.Target.URL != "" {
				target = r.Target.URL
			} else if r.Target.Port > 0 {
				if r.Target.Domain != "" {
					target = r.Target.Domain + ":" + strconv.Itoa(r.Target.Port)
				} else {
					target = "端口 " + strconv.Itoa(r.Target.Port)
				}
			}
		}
		if value >= 1 {
			return "站点不可访问：" + target + "（" + prefix + "）"
		}
		return "站点已恢复可访问：" + target + "（" + prefix + "）"
	case "host_down":
		if value >= 1 {
			return prefix + " SSH 连接失败，主机可能已离线"
		}
		return prefix + " 已恢复在线"
	case "nginx_down":
		if value >= 1 {
			return prefix + " 的 Nginx 服务未运行"
		}
		return prefix + " 的 Nginx 服务已恢复运行"
	case "process_missing":
		name := ""
		if r.Target != nil {
			name = r.Target.ProcessName
		}
		if value >= 1 {
			return "进程 " + name + " 未运行（" + prefix + "）"
		}
		return "进程 " + name + " 已恢复运行（" + prefix + "）"
	}
	cur := FormatMetricValue(r.Metric, value)
	th := FormatMetricValue(r.Metric, r.Threshold)
	if Compare(r.Comparator, value, r.Threshold) {
		return prefix + " " + metricDisplayName(r.Metric) + " " + cur + " 触发阈值 " + r.Comparator + " " + th
	}
	return prefix + " " + metricDisplayName(r.Metric) + " 已恢复为 " + cur + "（阈值 " + r.Comparator + " " + th + "）"
}

func metricDisplayName(m string) string {
	switch m {
	case "cpu_percent":
		return "CPU 使用率"
	case "mem_percent":
		return "内存使用率"
	case "disk_percent":
		return "磁盘使用率"
	case "load1":
		return "1 分钟负载"
	case "load_per_core":
		return "每核负载"
	case "swap_percent":
		return "Swap 使用率"
	}
	return m
}

// AlertPayload is the JSON body sent to webhook channels.
type AlertPayload struct {
	Event     string  `json:"event"`
	ID        string  `json:"id"`
	RuleID    string  `json:"ruleId"`
	RuleName  string  `json:"ruleName"`
	Severity  string  `json:"severity"`
	Metric    string  `json:"metric"`
	Value     float64 `json:"value"`
	Threshold float64 `json:"threshold"`
	HostID    string  `json:"hostId,omitempty"`
	HostName  string  `json:"hostName,omitempty"`
	Message   string  `json:"message"`
	TS        int64   `json:"ts"`
	Status    string  `json:"status"`
}

// BuildAlertPayload constructs the webhook payload from a history record.
func BuildAlertPayload(rec AlertRecord) AlertPayload {
	status := rec.Status
	if status == "" {
		status = "firing"
	}
	return AlertPayload{
		Event: "nebula.alert", ID: rec.ID, RuleID: rec.RuleID, RuleName: rec.RuleName,
		Severity: rec.Severity, Metric: rec.Metric, Value: rec.Value, Threshold: rec.Threshold,
		HostID: rec.HostID, HostName: rec.HostName, Message: rec.Message, TS: rec.TS, Status: status,
	}
}
