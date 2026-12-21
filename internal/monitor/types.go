// Package monitor implements the built-in "monitor-center" plugin: host metric
// collection, threshold alerting with webhook/browser notifications, and
// fail2ban management over SSH.
package monitor

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

/* ------------------------------ persisted store ------------------------------ */

// Store is the on-disk shape of <DataDir>/monitor-center.json.
type Store struct {
	Targets  []Target                    `json:"targets"`
	Rules    []Rule                      `json:"rules"`
	Channels []Channel                   `json:"channels"`
	History  []AlertRecord               `json:"history"`
	Latest   map[string]*MetricsSnapshot `json:"latest"`
	Series   map[string][]SeriesPoint    `json:"series"`
}

// Target is a monitored host.
type Target struct {
	HostID      string `json:"hostId"`
	Name        string `json:"name,omitempty"`
	Enabled     bool   `json:"enabled"`
	IntervalSec int    `json:"intervalSec"`
}

// RuleTarget carries extra parameters for site_down / process_missing rules.
type RuleTarget struct {
	HostID      string `json:"hostId,omitempty"`
	URL         string `json:"url,omitempty"`
	Domain      string `json:"domain,omitempty"`
	Port        int    `json:"port,omitempty"`
	ProcessName string `json:"processName,omitempty"`
}

// Rule is an alert rule.
type Rule struct {
	ID             string      `json:"id"`
	Name           string      `json:"name"`
	HostID         string      `json:"hostId,omitempty"`
	Metric         string      `json:"metric"`
	Comparator     string      `json:"comparator"`
	Threshold      float64     `json:"threshold"`
	DurationSec    int         `json:"durationSec,omitempty"`
	FailCount      int         `json:"failCount,omitempty"`
	Severity       string      `json:"severity"`
	Enabled        bool        `json:"enabled"`
	CooldownSec    int         `json:"cooldownSec"`
	NotifyResolved bool        `json:"notifyResolved,omitempty"`
	Target         *RuleTarget `json:"target,omitempty"`
}

// Channel is a notification destination.
type Channel struct {
	ID      string            `json:"id"`
	Name    string            `json:"name"`
	Type    string            `json:"type"` // webhook | browser
	URL     string            `json:"url,omitempty"`
	Method  string            `json:"method,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Enabled bool              `json:"enabled"`
}

// NotifyResult records one channel delivery attempt.
type NotifyResult struct {
	ChannelID string `json:"channelId"`
	OK        bool   `json:"ok"`
	Error     string `json:"error,omitempty"`
	Status    string `json:"status,omitempty"` // firing | resolved
}

// AlertRecord is a history record.
type AlertRecord struct {
	ID        string         `json:"id"`
	TS        int64          `json:"ts"`
	RuleID    string         `json:"ruleId"`
	RuleName  string         `json:"ruleName"`
	HostID    string         `json:"hostId,omitempty"`
	HostName  string         `json:"hostName,omitempty"`
	Metric    string         `json:"metric"`
	Value     float64        `json:"value"`
	Threshold float64        `json:"threshold"`
	Severity  string         `json:"severity"`
	Message   string         `json:"message"`
	Status    string         `json:"status,omitempty"` // firing | resolved
	Notified  []NotifyResult `json:"notified"`
}

// TopProc is a top CPU/memory process entry.
type TopProc struct {
	PID  int     `json:"pid"`
	PCPU float64 `json:"pcpu"`
	PMEM float64 `json:"pmem"`
	Comm string  `json:"comm"`
}

// Metrics is a single host sample.
type Metrics struct {
	TS            int64     `json:"ts"`
	CPUPercent    float64   `json:"cpuPercent"`
	MemTotal      uint64    `json:"memTotal"`
	MemUsed       uint64    `json:"memUsed"`
	MemAvailable  uint64    `json:"memAvailable"`
	MemPercent    float64   `json:"memPercent"`
	SwapTotal     uint64    `json:"swapTotal"`
	SwapUsed      uint64    `json:"swapUsed"`
	SwapPercent   float64   `json:"swapPercent"`
	Load1         float64   `json:"load1"`
	Load5         float64   `json:"load5"`
	Load15        float64   `json:"load15"`
	LoadPerCore   float64   `json:"loadPerCore"`
	CPUCores      int       `json:"cpuCores,omitempty"`
	DiskMount     string    `json:"diskMount"`
	DiskTotal     uint64    `json:"diskTotal"`
	DiskUsed      uint64    `json:"diskUsed"`
	DiskAvailable uint64    `json:"diskAvailable"`
	DiskPercent   float64   `json:"diskPercent"`
	UptimeSec     float64   `json:"uptimeSec"`
	ProcessCount  int       `json:"processCount"`
	NetRxBytes    uint64    `json:"netRxBytes"`
	NetTxBytes    uint64    `json:"netTxBytes"`
	NetRxRate     float64   `json:"netRxRate,omitempty"`
	NetTxRate     float64   `json:"netTxRate,omitempty"`
	TopCPU        []TopProc `json:"topCpu"`
	TopMem        []TopProc `json:"topMem"`
	CollectedAt   int64     `json:"collectedAt,omitempty"`
	CollectionMs  int64     `json:"collectionMs,omitempty"`
}

// MetricsSnapshot is a lightweight snapshot stored in `latest`.
type MetricsSnapshot struct {
	TS           int64   `json:"ts"`
	CPU          float64 `json:"cpu"`
	Mem          float64 `json:"mem"`
	Disk         float64 `json:"disk"`
	Load1        float64 `json:"load1"`
	Load5        float64 `json:"load5"`
	Load15       float64 `json:"load15"`
	LoadPerCore  float64 `json:"loadPerCore"`
	Swap         float64 `json:"swap"`
	UptimeSec    float64 `json:"uptimeSec"`
	ProcessCount int     `json:"processCount"`
	MemUsed      uint64  `json:"memUsed"`
	MemTotal     uint64  `json:"memTotal"`
	DiskUsed     uint64  `json:"diskUsed"`
	DiskTotal    uint64  `json:"diskTotal"`
	NetRxBytes   uint64  `json:"netRxBytes"`
	NetTxBytes   uint64  `json:"netTxBytes"`
	NetRxRate    float64 `json:"netRxRate,omitempty"`
	NetTxRate    float64 `json:"netTxRate,omitempty"`
}

// SeriesPoint is one trend point.
type SeriesPoint struct {
	TS        int64   `json:"ts"`
	CPU       float64 `json:"cpu"`
	Mem       float64 `json:"mem"`
	Disk      float64 `json:"disk"`
	Load1     float64 `json:"load1"`
	Load5     float64 `json:"load5"`
	Load15    float64 `json:"load15"`
	NetRxRate float64 `json:"netRxRate,omitempty"`
	NetTxRate float64 `json:"netTxRate,omitempty"`
}

func snapshotOf(m *Metrics) *MetricsSnapshot {
	if m == nil {
		return nil
	}
	return &MetricsSnapshot{
		TS: m.TS, CPU: round1(m.CPUPercent), Mem: round1(m.MemPercent), Disk: round1(m.DiskPercent),
		Load1: round2(m.Load1), Load5: round2(m.Load5), Load15: round2(m.Load15), LoadPerCore: round2(m.LoadPerCore),
		Swap: round1(m.SwapPercent), UptimeSec: m.UptimeSec, ProcessCount: m.ProcessCount,
		MemUsed: m.MemUsed, MemTotal: m.MemTotal, DiskUsed: m.DiskUsed, DiskTotal: m.DiskTotal,
		NetRxBytes: m.NetRxBytes, NetTxBytes: m.NetTxBytes, NetRxRate: m.NetRxRate, NetTxRate: m.NetTxRate,
	}
}

func seriesOf(m *Metrics) SeriesPoint {
	return SeriesPoint{
		TS: m.TS, CPU: round1(m.CPUPercent), Mem: round1(m.MemPercent), Disk: round1(m.DiskPercent),
		Load1: round2(m.Load1), Load5: round2(m.Load5), Load15: round2(m.Load15),
		NetRxRate: m.NetRxRate, NetTxRate: m.NetTxRate,
	}
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
func round2(v float64) float64 { return math.Round(v*100) / 100 }

/* ------------------------------ constants / validation ------------------------------ */

const (
	PluginID           = "monitor-center"
	MaxHistory         = 500
	MaxSeries          = 720
	MaxPersistSeries   = 200
	DefaultIntervalSec = 60
	MinIntervalSec     = 15
	MinIntervalTestSec = 1
	MaxIntervalSec     = 86400
	DefaultCooldownSec = 300
	MaxCooldownSec     = 86400
	MaxDurationSec     = 3600
	MaxFailCount       = 100
	MaxRules           = 500
	MaxTargets         = 500
	MaxChannels        = 100
	MaxRuleNameLen     = 120
	MaxChannelNameLen  = 120
	MaxHeaders         = 20
)

var (
	ValidMetrics     = []string{"cpu_percent", "mem_percent", "disk_percent", "load1", "load_per_core", "swap_percent", "nginx_down", "site_down", "host_down", "process_missing"}
	ValidComparators = []string{">", ">=", "<", "<=", "==", "!=", "down"}
	ValidSeverities  = []string{"info", "warning", "critical"}

	metricSet     = map[string]bool{}
	comparatorSet = map[string]bool{}
	severitySet   = map[string]bool{}

	jailRe        = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,40}$`)
	processNameRe = regexp.MustCompile(`^[a-zA-Z0-9_.][a-zA-Z0-9_.@:+-]{0,63}$`)
	domainRe      = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$`)
	headerNameRe  = regexp.MustCompile(`^[A-Za-z0-9!#$%&'*+.^_` + "`" + `|~-]{1,64}$`)
	hostIDRe      = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,80}$`)
)

func init() {
	for _, m := range ValidMetrics {
		metricSet[m] = true
	}
	for _, c := range ValidComparators {
		comparatorSet[c] = true
	}
	for _, s := range ValidSeverities {
		severitySet[s] = true
	}
}

// IsNumericMetric reports whether the metric yields a numeric value from host
// metrics (as opposed to the boolean-style down/status metrics).
func IsNumericMetric(m string) bool {
	switch m {
	case "cpu_percent", "mem_percent", "disk_percent", "load1", "load_per_core", "swap_percent":
		return true
	}
	return false
}

// IsDownMetric reports whether the metric is a boolean status metric.
func IsDownMetric(m string) bool {
	switch m {
	case "nginx_down", "site_down", "host_down", "process_missing":
		return true
	}
	return false
}

func newID(prefix string) string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s%d", prefix, nowUnixNano())
	}
	return prefix + hex.EncodeToString(b[:])
}

// ValidateHostID checks a host identifier coming from the API.
func ValidateHostID(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return "缺少 hostId 参数"
	}
	if !hostIDRe.MatchString(id) {
		return "hostId 含非法字符"
	}
	return ""
}

// ValidateURL validates an http/https URL with no whitespace/quotes/control chars.
func ValidateURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "URL 不能为空"
	}
	if len(raw) > 2048 {
		return "URL 过长（最多 2048 字符）"
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || r == '"' || r == '\'' || r == '`' || r == '\\' || r == '<' || r == '>' {
			return "URL 含非法字符（不允许空白、引号或控制字符）"
		}
	}
	lower := strings.ToLower(raw)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "URL 必须以 http:// 或 https:// 开头"
	}
	rest := raw[strings.Index(raw, "://")+3:]
	hostPart := rest
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		hostPart = rest[:i]
	}
	if hostPart == "" {
		return "URL 缺少主机名"
	}
	if at := strings.LastIndex(hostPart, "@"); at >= 0 {
		hostPart = hostPart[at+1:]
	}
	hostOnly := hostPart
	if strings.HasPrefix(hostOnly, "[") {
		end := strings.Index(hostOnly, "]")
		if end < 0 {
			return "URL 的 IPv6 地址格式无效"
		}
		hostOnly = hostOnly[1:end]
	} else if strings.Count(hostOnly, ":") == 1 {
		i := strings.LastIndex(hostOnly, ":")
		portStr := hostOnly[i+1:]
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "URL 端口无效（1-65535）"
		}
		hostOnly = hostOnly[:i]
	}
	if hostOnly == "" {
		return "URL 缺少主机名"
	}
	return ""
}

// ValidateProcessName validates a process name (safe for shell + pgrep).
func ValidateProcessName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "缺少进程名"
	}
	if !processNameRe.MatchString(name) {
		return "进程名仅允许字母、数字与 _ . @ : + - 字符（1-64 位）"
	}
	return ""
}

// ValidatePort validates a TCP port.
func ValidatePort(p int) string {
	if p < 1 || p > 65535 {
		return "端口必须在 1-65535 之间"
	}
	return ""
}

// ValidateDomain validates a hostname/domain.
func ValidateDomain(d string) string {
	d = strings.TrimSpace(d)
	if d == "" {
		return "缺少域名"
	}
	if len(d) > 253 || !domainRe.MatchString(d) {
		return "域名格式无效"
	}
	return ""
}

// ValidateJailName validates a fail2ban jail name.
func ValidateJailName(j string) string {
	if !jailRe.MatchString(j) {
		return "jail 名称无效（仅允许字母、数字、下划线与连字符，1-40 位）"
	}
	return ""
}

// TestIntervalEnabled reports whether NEBULA_MONITOR_TEST=1 (shorter intervals).
func TestIntervalEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(getenv("NEBULA_MONITOR_TEST")))
	return v == "1" || v == "true" || v == "yes"
}

// ValidateTarget validates and normalizes a Target.
func ValidateTarget(t *Target, testMode bool) error {
	if msg := ValidateHostID(t.HostID); msg != "" {
		return &OpError{Status: 400, Msg: msg}
	}
	t.HostID = strings.TrimSpace(t.HostID)
	if len(t.Name) > 120 {
		return &OpError{Status: 400, Msg: "目标名称过长（最多 120 字符）"}
	}
	if t.IntervalSec == 0 {
		t.IntervalSec = DefaultIntervalSec
	}
	minIv := MinIntervalSec
	if testMode {
		minIv = MinIntervalTestSec
	}
	if t.IntervalSec < minIv {
		return &OpError{Status: 400, Msg: fmt.Sprintf("采集间隔不能小于 %d 秒", minIv)}
	}
	if t.IntervalSec > MaxIntervalSec {
		return &OpError{Status: 400, Msg: "采集间隔不能超过 86400 秒"}
	}
	return nil
}

// ValidateRule validates and normalizes a Rule. When isCreate is true a new ID
// is assigned if empty.
func ValidateRule(r *Rule) error {
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return &OpError{Status: 400, Msg: "规则名称不能为空"}
	}
	if len([]rune(r.Name)) > MaxRuleNameLen {
		return &OpError{Status: 400, Msg: "规则名称过长（最多 120 字符）"}
	}
	r.Metric = strings.TrimSpace(r.Metric)
	if !metricSet[r.Metric] {
		return &OpError{Status: 400, Msg: "不支持的指标类型：" + r.Metric}
	}
	r.Comparator = strings.TrimSpace(r.Comparator)
	if r.Comparator == "" && IsDownMetric(r.Metric) {
		r.Comparator = "down"
	}
	if !comparatorSet[r.Comparator] {
		return &OpError{Status: 400, Msg: "不支持的比较符：" + r.Comparator}
	}
	if IsDownMetric(r.Metric) && r.Comparator != "down" && r.Comparator != "==" && r.Comparator != "!=" {
		return &OpError{Status: 400, Msg: "该指标仅支持 down / == / != 比较符"}
	}
	if IsNumericMetric(r.Metric) && r.Comparator == "down" {
		return &OpError{Status: 400, Msg: "数值指标不支持 down 比较符"}
	}
	if math.IsNaN(r.Threshold) || math.IsInf(r.Threshold, 0) {
		return &OpError{Status: 400, Msg: "阈值必须是有效数值"}
	}
	if IsNumericMetric(r.Metric) {
		if r.Threshold < 0 {
			return &OpError{Status: 400, Msg: "阈值不能为负数"}
		}
		if (r.Metric == "cpu_percent" || r.Metric == "mem_percent" || r.Metric == "disk_percent" || r.Metric == "swap_percent") && r.Threshold > 100 {
			return &OpError{Status: 400, Msg: "百分比阈值不能超过 100"}
		}
		if r.Metric == "load1" || r.Metric == "load_per_core" {
			if r.Threshold > 100000 {
				return &OpError{Status: 400, Msg: "负载阈值过大"}
			}
		}
	} else if IsDownMetric(r.Metric) {
		// threshold is ignored for boolean metrics; normalize to 1.
		r.Threshold = 1
	}
	r.Severity = strings.TrimSpace(strings.ToLower(r.Severity))
	if r.Severity == "" {
		r.Severity = "warning"
	}
	if !severitySet[r.Severity] {
		return &OpError{Status: 400, Msg: "严重级别必须是 info / warning / critical"}
	}
	r.HostID = strings.TrimSpace(r.HostID)
	if r.HostID != "" {
		if !hostIDRe.MatchString(r.HostID) {
			return &OpError{Status: 400, Msg: "目标主机 ID 含非法字符"}
		}
	}
	if r.CooldownSec == 0 {
		r.CooldownSec = DefaultCooldownSec
	}
	if r.CooldownSec < 0 || r.CooldownSec > MaxCooldownSec {
		return &OpError{Status: 400, Msg: "冷却时间必须在 0-86400 秒之间"}
	}
	if r.DurationSec < 0 || r.DurationSec > MaxDurationSec {
		return &OpError{Status: 400, Msg: "持续时间必须在 0-3600 秒之间"}
	}
	if r.FailCount < 0 || r.FailCount > MaxFailCount {
		return &OpError{Status: 400, Msg: "连续次数必须在 0-100 之间"}
	}
	// Metric-specific target validation.
	switch r.Metric {
	case "site_down":
		if r.Target == nil {
			r.Target = &RuleTarget{}
		}
		r.Target.URL = strings.TrimSpace(r.Target.URL)
		r.Target.Domain = strings.TrimSpace(r.Target.Domain)
		if r.Target.URL != "" {
			if msg := ValidateURL(r.Target.URL); msg != "" {
				return &OpError{Status: 400, Msg: "站点 URL 无效：" + msg}
			}
		} else if r.Target.Port > 0 || r.Target.Domain != "" {
			if msg := ValidatePort(r.Target.Port); msg != "" {
				return &OpError{Status: 400, Msg: msg}
			}
			if r.Target.Domain != "" {
				if msg := ValidateDomain(r.Target.Domain); msg != "" {
					return &OpError{Status: 400, Msg: msg}
				}
			}
		} else {
			return &OpError{Status: 400, Msg: "站点不可访问规则需要提供 URL（http/https）或端口"}
		}
		if r.Target.HostID != "" && !hostIDRe.MatchString(r.Target.HostID) {
			return &OpError{Status: 400, Msg: "规则目标主机 ID 含非法字符"}
		}
	case "process_missing":
		if r.Target == nil {
			return &OpError{Status: 400, Msg: "进程不存在规则需要提供 target.processName"}
		}
		if msg := ValidateProcessName(r.Target.ProcessName); msg != "" {
			return &OpError{Status: 400, Msg: msg}
		}
		r.Target.ProcessName = strings.TrimSpace(r.Target.ProcessName)
	case "host_down", "nginx_down":
		// optional target.hostId used when rule.HostID is empty
		if r.Target != nil && r.Target.HostID != "" && !hostIDRe.MatchString(r.Target.HostID) {
			return &OpError{Status: 400, Msg: "规则目标主机 ID 含非法字符"}
		}
	default:
		// numeric metrics: clear unrelated target params
	}
	if r.ID == "" {
		r.ID = newID("rule_")
	}
	return nil
}

// ValidateChannel validates and normalizes a Channel.
func ValidateChannel(c *Channel) error {
	c.Name = strings.TrimSpace(c.Name)
	if c.Name == "" {
		return &OpError{Status: 400, Msg: "渠道名称不能为空"}
	}
	if len([]rune(c.Name)) > MaxChannelNameLen {
		return &OpError{Status: 400, Msg: "渠道名称过长（最多 120 字符）"}
	}
	c.Type = strings.TrimSpace(strings.ToLower(c.Type))
	if c.Type != "webhook" && c.Type != "browser" {
		return &OpError{Status: 400, Msg: "渠道类型必须是 webhook 或 browser"}
	}
	if c.Type == "webhook" {
		if msg := ValidateURL(c.URL); msg != "" {
			return &OpError{Status: 400, Msg: "Webhook URL 无效：" + msg}
		}
		c.URL = strings.TrimSpace(c.URL)
		c.Method = strings.ToUpper(strings.TrimSpace(c.Method))
		if c.Method == "" {
			c.Method = "POST"
		}
		if c.Method != "POST" && c.Method != "PUT" {
			return &OpError{Status: 400, Msg: "Webhook 方法仅支持 POST 或 PUT"}
		}
		if len(c.Headers) > MaxHeaders {
			return &OpError{Status: 400, Msg: "自定义 Header 数量过多（最多 20 个）"}
		}
		for k, v := range c.Headers {
			if !headerNameRe.MatchString(k) {
				return &OpError{Status: 400, Msg: "自定义 Header 名称无效：" + k}
			}
			if strings.ContainsAny(v, "\r\n") || len(v) > 1024 {
				return &OpError{Status: 400, Msg: "自定义 Header 值无效：" + k}
			}
		}
	} else {
		c.URL = ""
		c.Method = ""
		c.Headers = nil
	}
	if c.ID == "" {
		c.ID = newID("ch_")
	}
	return nil
}
