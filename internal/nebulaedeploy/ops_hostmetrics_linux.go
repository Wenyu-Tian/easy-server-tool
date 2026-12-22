//go:build linux

package nebulaedeploy

import (
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// hostMetricsSnapshot is a lightweight host CPU/memory sample used by the
// Console usage endpoint (additive fields consumed by the DeployPanel ops tab).
type hostMetricsSnapshot struct {
	CPUPercent       float64
	MemoryPercent    float64
	MemoryTotalBytes uint64
	MemoryUsedBytes  uint64
}

var hostMetMu sync.Mutex
var hostMetPrev hostMetricsSnapshot
var hostMetPrevIdle, hostMetPrevTotal uint64
var hostMetHasPrev bool
var hostMetLast time.Time

func readProcStat() (idle, total uint64, ok bool) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "cpu ") {
			fields := strings.Fields(line)
			if len(fields) < 5 {
				return 0, 0, false
			}
			var sum uint64
			var id uint64
			for i := 1; i < len(fields); i++ {
				v, _ := strconv.ParseUint(fields[i], 10, 64)
				sum += v
				if i == 4 || i == 5 {
					id += v
				}
			}
			return id, sum, sum > 0
		}
	}
	return 0, 0, false
}

func readMemInfo() (total, avail uint64) {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	var free uint64
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		v, _ := strconv.ParseUint(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			total = v * 1024
		case "MemAvailable:":
			avail = v * 1024
		case "MemFree:":
			free = v * 1024
		}
	}
	if avail == 0 {
		avail = free
	}
	return total, avail
}

// hostMetrics returns a cached host CPU/memory snapshot.
func hostMetrics() hostMetricsSnapshot {
	hostMetMu.Lock()
	defer hostMetMu.Unlock()
	now := time.Now()
	if hostMetHasPrev && now.Sub(hostMetLast) < time.Second {
		return hostMetPrev
	}
	total, avail := readMemInfo()
	out := hostMetricsSnapshot{MemoryTotalBytes: total}
	if total > 0 && avail <= total {
		out.MemoryUsedBytes = total - avail
		out.MemoryPercent = float64(out.MemoryUsedBytes) / float64(total) * 100
	}
	if idle, sum, ok := readProcStat(); ok {
		if hostMetHasPrev && sum > hostMetPrevTotal && idle >= hostMetPrevIdle {
			dTotal := sum - hostMetPrevTotal
			dIdle := idle - hostMetPrevIdle
			if dTotal > 0 {
				out.CPUPercent = (1 - float64(dIdle)/float64(dTotal)) * 100
				if out.CPUPercent < 0 {
					out.CPUPercent = 0
				}
			}
		}
		hostMetPrevIdle, hostMetPrevTotal = idle, sum
		hostMetHasPrev = true
	}
	hostMetPrev = out
	hostMetLast = now
	return out
}
