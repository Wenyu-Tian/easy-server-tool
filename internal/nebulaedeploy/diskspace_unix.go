//go:build !windows

package nebulaedeploy

import (
	"errors"
	"syscall"
)

// diskFreeBytes returns available bytes on the filesystem holding p.
func diskFreeBytes(p string) (int64, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(p, &st); err != nil {
		return 0, false
	}
	return int64(st.Bavail) * int64(st.Bsize), true
}

// isDiskFullErr reports whether err looks like ENOSPC/EDQUOT.
func isDiskFullErr(err error) bool {
	if err == nil {
		return false
	}
	for e := err; e != nil; {
		if errors.Is(e, syscall.ENOSPC) || errors.Is(e, syscall.EDQUOT) {
			return true
		}
		type unwrapper interface{ Unwrap() error }
		u, ok := e.(unwrapper)
		if !ok {
			break
		}
		e = u.Unwrap()
	}
	return false
}
