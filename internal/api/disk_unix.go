//go:build !windows

package api

import "syscall"

// diskUsage returns total/used/available bytes and percent for the root filesystem.
func diskUsage() (total, used, avail uint64, pct float64) {
	var st syscall.Statfs_t
	if syscall.Statfs("/", &st) != nil {
		return 0, 0, 0, 0
	}
	total = st.Blocks * uint64(st.Bsize)
	bfree := st.Bfree * uint64(st.Bsize)
	bavail := st.Bavail * uint64(st.Bsize)
	used = total - bfree
	avail = bavail
	denom := used + avail
	if denom == 0 {
		denom = total
	}
	if denom > 0 {
		pct = round1(float64(used) / float64(denom) * 100)
	}
	return
}
