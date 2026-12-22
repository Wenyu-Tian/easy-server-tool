//go:build !windows

package nebulaedeploy

import "syscall"

type diskStatResult struct {
	Path       string  `json:"path"`
	TotalBytes uint64  `json:"totalBytes"`
	UsedBytes  uint64  `json:"usedBytes"`
	FreeBytes  uint64  `json:"freeBytes"`
	UsedPct    float64 `json:"usedPercent"`
}

func statDisk(path string) (diskStatResult, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return diskStatResult{Path: path}, false
	}
	bsize := uint64(st.Bsize)
	total := st.Blocks * bsize
	free := st.Bavail * bsize
	used := uint64(0)
	if st.Blocks > st.Bfree {
		used = (st.Blocks - st.Bfree) * bsize
	}
	pct := 0.0
	// Use avail for usage percentage (closer to df's Use%).
	denom := used + free
	if denom > 0 {
		pct = float64(used) / float64(denom) * 100
	}
	return diskStatResult{Path: path, TotalBytes: total, UsedBytes: used, FreeBytes: free, UsedPct: pct}, true
}
