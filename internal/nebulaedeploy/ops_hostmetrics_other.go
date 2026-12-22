//go:build !linux

package nebulaedeploy

type hostMetricsSnapshot struct {
	CPUPercent       float64
	MemoryPercent    float64
	MemoryTotalBytes uint64
	MemoryUsedBytes  uint64
}

func hostMetrics() hostMetricsSnapshot { return hostMetricsSnapshot{} }
