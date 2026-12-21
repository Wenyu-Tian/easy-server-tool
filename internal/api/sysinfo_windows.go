//go:build windows

package api

import (
	"syscall"
	"unsafe"
)

var (
	winKernel32           = syscall.NewLazyDLL("kernel32.dll")
	winAdvapi32           = syscall.NewLazyDLL("advapi32.dll")
	winGetSystemTimes     = winKernel32.NewProc("GetSystemTimes")
	winGlobalMemoryStatus = winKernel32.NewProc("GlobalMemoryStatusEx")
	winGetTickCount64     = winKernel32.NewProc("GetTickCount64")
	winRegGetValueW       = winAdvapi32.NewProc("RegGetValueW")
)

type winFiletime struct{ low, high uint32 }

func (f winFiletime) uint64() uint64 { return uint64(f.high)<<32 | uint64(f.low) }

// readCPUSnap returns aggregate CPU times: idle and total (kernel + user).
// On Windows GetSystemTimes reports kernel time inclusive of idle time, so
// total = kernel + user and idle = idle; the same 1 - idleDelta/totalDelta
// formula as /proc/stat applies.
func readCPUSnap() cpuSnap {
	var idle, kernel, user winFiletime
	r, _, _ := winGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&idle)),
		uintptr(unsafe.Pointer(&kernel)),
		uintptr(unsafe.Pointer(&user)),
	)
	if r == 0 {
		return cpuSnap{}
	}
	return cpuSnap{idle: idle.uint64(), total: kernel.uint64() + user.uint64()}
}

type winMemoryStatusEx struct {
	dwLength                uint32
	dwMemoryLoad            uint32
	ullTotalPhys            uint64
	ullAvailPhys            uint64
	ullTotalPageFile        uint64
	ullAvailPageFile        uint64
	ullTotalVirtual         uint64
	ullAvailVirtual         uint64
	ullAvailExtendedVirtual uint64
}

// readMemInfo returns MemTotal/MemAvailable/MemFree and pagefile-backed
// SwapTotal/SwapFree in bytes.
func readMemInfo() map[string]uint64 {
	out := map[string]uint64{}
	var ms winMemoryStatusEx
	ms.dwLength = uint32(unsafe.Sizeof(ms))
	r, _, _ := winGlobalMemoryStatus.Call(uintptr(unsafe.Pointer(&ms)))
	if r == 0 {
		return out
	}
	out["MemTotal"] = ms.ullTotalPhys
	out["MemAvailable"] = ms.ullAvailPhys
	out["MemFree"] = ms.ullAvailPhys
	// Committed pagefile beyond physical RAM approximates swap space.
	if ms.ullTotalPageFile > ms.ullTotalPhys {
		out["SwapTotal"] = ms.ullTotalPageFile - ms.ullTotalPhys
	}
	if ms.ullAvailPageFile > ms.ullAvailPhys {
		out["SwapFree"] = ms.ullAvailPageFile - ms.ullAvailPhys
	}
	return out
}

func cpuModelName() string {
	const (
		hkeyLocalMachine = uintptr(0x80000002)
		rrfRtRegistry    = 0x00000000
	)
	subkey, err := syscall.UTF16PtrFromString(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`)
	if err != nil {
		return "Unknown CPU"
	}
	value, err := syscall.UTF16PtrFromString("ProcessorNameString")
	if err != nil {
		return "Unknown CPU"
	}
	buf := make([]uint16, 256)
	size := uint32(len(buf) * 2)
	r, _, _ := winRegGetValueW.Call(hkeyLocalMachine, uintptr(unsafe.Pointer(subkey)), uintptr(unsafe.Pointer(value)), rrfRtRegistry, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r != 0 {
		return "Unknown CPU"
	}
	n := int(size / 2)
	if n > len(buf) {
		n = len(buf)
	}
	for n > 0 && buf[n-1] == 0 {
		n--
	}
	if n == 0 {
		return "Unknown CPU"
	}
	s := strings_TrimSpace(syscall.UTF16ToString(buf[:n]))
	if s == "" {
		return "Unknown CPU"
	}
	return s
}

func strings_TrimSpace(s string) string {
	start, end := 0, len(s)
	for start < end && (s[start] == ' ' || s[start] == '\t' || s[start] == '\r' || s[start] == '\n') {
		start++
	}
	for end > start && (s[end-1] == ' ' || s[end-1] == '\t' || s[end-1] == '\r' || s[end-1] == '\n') {
		end--
	}
	return s[start:end]
}

// loadAverage: Windows has no load average; return zeroes.
func loadAverage() [3]float64 { return [3]float64{} }

// systemUptimeSec returns milliseconds since boot / 1000 via GetTickCount64.
func systemUptimeSec() float64 {
	r, _, _ := winGetTickCount64.Call()
	return float64(uint64(r)) / 1000.0
}

func osRelease() string { return "" }
