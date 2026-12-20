package api

import (
	"fmt"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"syscall"

	"github.com/nebula-console/nebula/internal/models"
)

type cpuSnap struct{ idle, total uint64 }

func readCPUSnap() cpuSnap {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuSnap{}
	}
	lines := strings.Split(string(data), "\n")
	for _, l := range lines {
		if strings.HasPrefix(l, "cpu ") {
			f := strings.Fields(l)
			var idle, total uint64
			for i := 1; i < len(f) && i <= 8; i++ {
				v, _ := strconv.ParseUint(f[i], 10, 64)
				total += v
				if i == 4 || i == 5 { // idle + iowait
					idle += v
				}
			}
			return cpuSnap{idle, total}
		}
	}
	return cpuSnap{}
}

var dashMu sync.Mutex
var dashPrev cpuSnap
var dashPct float64
var dashLast time.Time
var dashLastData map[string]any

func round1(n float64) float64 { return float64(int(n*10+0.5)) / 10 }

func readMemInfo() map[string]uint64 {
	out := map[string]uint64{}
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return out
	}
	for _, l := range strings.Split(string(data), "\n") {
		f := strings.Fields(l)
		if len(f) >= 2 {
			v, _ := strconv.ParseUint(f[1], 10, 64)
			out[strings.TrimSuffix(f[0], ":")] = v * 1024
		}
	}
	return out
}

func systemMetrics() map[string]any {
	dashMu.Lock()
	defer dashMu.Unlock()
	now := time.Now()
	if dashLastData != nil && now.Sub(dashLast) < 2*time.Second {
		return dashLastData
	}
	cur := readCPUSnap()
	if dashPrev.total > 0 && cur.total > dashPrev.total {
		dt := float64(cur.total - dashPrev.total)
		di := float64(cur.idle - dashPrev.idle)
		dashPct = round1(100 * (1 - di/dt))
		if dashPct < 0 {
			dashPct = 0
		}
		if dashPct > 100 {
			dashPct = 100
		}
	}
	dashPrev = cur
	mem := readMemInfo()
	total := mem["MemTotal"]
	avail := mem["MemAvailable"]
	if avail == 0 {
		avail = mem["MemFree"] + mem["Cached"] + mem["Buffers"]
	}
	used := uint64(0)
	if total > avail {
		used = total - avail
	}
	memPct := 0.0
	if total > 0 {
		memPct = round1(float64(used) / float64(total) * 100)
	}
	swapTotal := mem["SwapTotal"]
	swapFree := mem["SwapFree"]
	swapUsed := uint64(0)
	if swapTotal > swapFree {
		swapUsed = swapTotal - swapFree
	}
	var st syscall.Statfs_t
	var diskTotal, diskUsed, diskAvail uint64
	diskPct := 0.0
	if syscall.Statfs("/", &st) == nil {
		diskTotal = st.Blocks * uint64(st.Bsize)
		bfree := st.Bfree * uint64(st.Bsize)
		bavail := st.Bavail * uint64(st.Bsize)
		diskUsed = diskTotal - bfree
		diskAvail = bavail
		denom := diskUsed + diskAvail
		if denom == 0 {
			denom = diskTotal
		}
		if denom > 0 {
			diskPct = round1(float64(diskUsed) / float64(denom) * 100)
		}
	}
	hn, _ := os.Hostname()
	cpuModel := "Unknown CPU"
	if data, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, l := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(l, "model name") {
				if i := strings.Index(l, ":"); i > 0 {
					cpuModel = strings.Join(strings.Fields(l[i+1:]), " ")
				}
				break
			}
		}
	}
	// load average
	var load [3]float64
	if data, err := os.ReadFile("/proc/loadavg"); err == nil {
		f := strings.Fields(string(data))
		for i := 0; i < 3 && i < len(f); i++ {
			load[i], _ = strconv.ParseFloat(f[i], 64)
		}
	}
	upSec := float64(0)
	if data, err := os.ReadFile("/proc/uptime"); err == nil {
		f := strings.Fields(string(data))
		if len(f) > 0 {
			upSec, _ = strconv.ParseFloat(f[0], 64)
		}
	}
	osName := runtime.GOOS
	release := ""
	if b, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		release = strings.TrimSpace(string(b))
	}
	out := map[string]any{
		"timestamp":        now.UnixMilli(),
		"hostname":         hn,
		"platform":         osName,
		"release":          release,
		"arch":             runtime.GOARCH,
		"uptimeSec":        int64(upSec),
		"loadAvg":          []float64{load[0], load[1], load[2]},
		"cpuCount":         runtime.NumCPU(),
		"cpuModel":         cpuModel,
		"cpuUsagePercent":  dashPct,
		"memTotal":         total,
		"memUsed":          used,
		"memFree":          mem["MemFree"],
		"memAvailable":     avail,
		"memPercent":       memPct,
		"swapTotal":        swapTotal,
		"swapUsed":         swapUsed,
		"diskMount":        "/",
		"diskTotal":        diskTotal,
		"diskUsed":         diskUsed,
		"diskAvailable":    diskAvail,
		"diskPercent":      diskPct,
		"nodeVersion":      "Go " + runtime.Version(),
		"currentTime":      now.UTC().Format(time.RFC3339),
	}
	dashLast = now
	dashLastData = out
	return out
}

func (s *Server) handleDashboardOverview(w http.ResponseWriter, r *http.Request) {
	hosts, _ := s.DB.ListHosts()
	if hosts == nil {
		hosts = nil
	}
	total, online, offline, unknown := len(hosts), 0, 0, 0
	type grpAgg struct {
		Group  string `json:"group"`
		Count  int    `json:"count"`
		Online int    `json:"online"`
	}
	grpMap := map[string]*grpAgg{}
	var grpOrder []string
	for _, h := range hosts {
		switch h.LastStatus {
		case "online":
			online++
		case "offline":
			offline++
		default:
			unknown++
		}
		g := h.Group
		if g == "" {
			g = "未分组"
		}
		if grpMap[g] == nil {
			grpMap[g] = &grpAgg{Group: g}
			grpOrder = append(grpOrder, g)
		}
		grpMap[g].Count++
		if h.LastStatus == "online" {
			grpMap[g].Online++
		}
	}
	byGroup := []grpAgg{}
	for _, g := range grpOrder {
		byGroup = append(byGroup, *grpMap[g])
	}
	limitHosts := []models.HostPublic{}
	if len(hosts) > 0 {
		limitHosts = append(limitHosts, hosts[:min(len(hosts), 200)]...)
	}
	sessions, _ := s.DB.ListSessions(500)
	if sessions == nil {
		sessions = []models.SessionSummary{}
	}
	active := 0
	for _, se := range sessions {
		if se.Status == "connected" || se.Status == "connecting" {
			active++
		}
	}
	recent := []models.SessionSummary{}
	if len(sessions) > 0 {
		recent = append(recent, sessions[:min(len(sessions), 8)]...)
	}
	snips, _ := s.DB.ListSnippets()
	auditTotal := s.DB.AuditTotal()
	auditRecent := s.DB.RecentAudit(8)

	writeJSON(w, 200, map[string]any{
		"generatedAt": time.Now().UTC().Format(time.RFC3339),
		"system":      systemMetrics(),
		"hosts": map[string]any{
			"total": total, "online": online, "offline": offline, "unknown": unknown,
			"byGroup": byGroup, "list": limitHosts,
		},
		// sessions.activeList is always an array

		"sessions": map[string]any{
			"total": len(sessions), "active": active, "connected": len(s.wsHub.activeList()),
			"activeList": s.wsHub.activeList(), "recent": recent,
		},
		"snippets": map[string]any{"total": len(snips)},
		"audit":    map[string]any{"total": auditTotal, "recent": auditRecent},
	})
}

var loadRe = regexp.MustCompile(`load averages?:\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)`)

func parseRemoteStats(output string) map[string]any {
	now := time.Now().UnixMilli()
	stats := map[string]any{"timestamp": now, "loadAvg": nil}
	sections := strings.Split(output, "@@SPLIT@@")
	get := func(i int) string {
		if i < len(sections) {
			return strings.TrimSpace(sections[i])
		}
		return ""
	}
	upText, freeText, dfText := get(0), get(1), get(2)
	if upText != "" {
		line := ""
		for _, l := range strings.Split(upText, "\n") {
			if strings.TrimSpace(l) != "" {
				line = strings.TrimSpace(l)
				break
			}
		}
		stats["uptimeText"] = line
		if m := loadRe.FindStringSubmatch(line); m != nil {
			a, _ := strconv.ParseFloat(m[1], 64)
			b, _ := strconv.ParseFloat(m[2], 64)
			c, _ := strconv.ParseFloat(m[3], 64)
			stats["loadAvg"] = []float64{a, b, c}
		}
	}
	for _, l := range strings.Split(freeText, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "Mem:") {
			f := strings.Fields(l)[1:]
			nums := []float64{}
			for _, v := range f {
				n, err := strconv.ParseFloat(strings.ReplaceAll(v, ",", "."), 64)
				if err == nil {
					nums = append(nums, n)
				} else {
					nums = append(nums, -1)
				}
			}
			if len(nums) >= 3 {
				stats["memTotalMb"] = nums[0]
				stats["memUsedMb"] = nums[1]
				stats["memFreeMb"] = nums[2]
				avail := nums[2]
				if len(nums) >= 6 && nums[5] >= 0 {
					avail = nums[5]
				}
				stats["memAvailableMb"] = avail
				if nums[0] > 0 {
					stats["memPercent"] = round1(float64(nums[0]-avail) / nums[0] * 100)
				}
			}
			break
		}
	}
	lines := []string{}
	for _, l := range strings.Split(dfText, "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) >= 2 {
		f := strings.Fields(lines[len(lines)-1])
		// Filesystem Size Used Avail Use% Mounted
		if len(f) >= 5 {
			stats["diskTotal"] = f[1]
			stats["diskUsed"] = f[2]
			stats["diskAvail"] = f[3]
			stats["diskPercent"] = parsePct(f[4])
			if len(f) >= 6 {
				stats["diskMount"] = f[5]
			}
		}
	}
	return stats
}

func parsePct(s string) float64 {
	s = strings.TrimSuffix(strings.TrimSpace(s), "%")
	v, _ := strconv.ParseFloat(s, 64)
	return v
}

func (s *Server) handleHostStats(w http.ResponseWriter, r *http.Request) {
	var body struct {
		HostID string `json:"hostId"`
	}
	if err := readJSONBody(r, &body); err != nil || body.HostID == "" {
		writeErr(w, 400, "缺少 hostId")
		return
	}
	start := time.Now()
	c, _, err := s.dialHost(body.HostID, 8*time.Second)
	if err != nil {
		writeJSON(w, 200, map[string]any{"hostId": body.HostID, "ok": false, "stats": nil, "error": err.Error()})
		return
	}
	defer c.Close()
	res, err := c.Exec(`LC_ALL=C sh -c 'uptime; echo "@@SPLIT@@"; free -m; echo "@@SPLIT@@"; df -h /'`, 8*time.Second, 64*1024)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		writeJSON(w, 200, map[string]any{"hostId": body.HostID, "ok": false, "stats": nil, "error": "获取远程指标失败：" + err.Error(), "latencyMs": lat})
		return
	}
	raw := res.Stdout
	if len(raw) > 1200 {
		raw = raw[:1200]
	}
	writeJSON(w, 200, map[string]any{"hostId": body.HostID, "ok": true, "stats": parseRemoteStats(res.Stdout), "latencyMs": lat, "raw": raw})
}

var _ = fmt.Sprintf
