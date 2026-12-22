//go:build windows

package nebulaedeploy

type diskStatResult struct {
	Path       string  `json:"path"`
	TotalBytes uint64  `json:"totalBytes"`
	UsedBytes  uint64  `json:"usedBytes"`
	FreeBytes  uint64  `json:"freeBytes"`
	UsedPct    float64 `json:"usedPercent"`
}

// statDisk is a no-op fallback on non-unix builds.
func statDisk(path string) (diskStatResult, bool) {
	return diskStatResult{Path: path}, false
}
