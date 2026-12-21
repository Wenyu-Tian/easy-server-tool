//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

var (
	winUser32Fatal = syscall.NewLazyDLL("user32.dll")
	winMessageBoxW = winUser32Fatal.NewProc("MessageBoxW")
)

// showFatal displays a modal message box (works for both console and GUI /
// windowsgui builds) and then exits. Used for startup failures such as a port
// already in use or an unwritable data directory. In GUI (windowsgui) builds
// there is no console, so it also appends the message to
// <dataDir>/logs/startup-error.log when possible.
func showFatal(msg string) {
	appendStartupError(msg)
	text, _ := syscall.UTF16PtrFromString(msg)
	caption, _ := syscall.UTF16PtrFromString("NEBULA Console")
	const mbOK = 0x00000000
	const mbIconError = 0x00000010
	_, _, _ = winMessageBoxW.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(caption)), mbOK|mbIconError)
	osExit(1)
}
