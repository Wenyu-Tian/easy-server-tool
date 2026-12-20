//go:build windows

package api

import (
	"os"
	"syscall"
	"unsafe"
)

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	procGetDiskFreeSpaceExW = kernel32.NewProc("GetDiskFreeSpaceExW")
)

// diskUsage returns total/used/available bytes and percent for the system drive.
func diskUsage() (total, used, avail uint64, pct float64) {
	root := "C:\\"
	if rd := os.Getenv("SystemDrive"); rd != "" {
		root = rd + "\\"
	}
	pathPtr, err := syscall.UTF16PtrFromString(root)
	if err != nil {
		return 0, 0, 0, 0
	}
	var freeBytesAvail, totalBytes, totalFreeBytes uint64
	r, _, _ := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		uintptr(unsafe.Pointer(&freeBytesAvail)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFreeBytes)),
	)
	if r == 0 || totalBytes == 0 {
		return 0, 0, 0, 0
	}
	total = totalBytes
	avail = freeBytesAvail
	used = total - totalFreeBytes
	denom := used + avail
	if denom == 0 {
		denom = total
	}
	pct = round1(float64(used) / float64(denom) * 100)
	return
}
