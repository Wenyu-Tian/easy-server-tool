//go:build windows

package nebulaedeploy

func diskFreeBytes(p string) (int64, bool) { return 0, false }

func isDiskFullErr(err error) bool { return false }
