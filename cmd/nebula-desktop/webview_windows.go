//go:build desktop && cgo && windows

package main

import (
	"syscall"
	"unsafe"

	webview "github.com/webview/webview_go"
)

var (
	wvWinUser32     = syscall.NewLazyDLL("user32.dll")
	wvWinMessageBox = wvWinUser32.NewProc("MessageBoxW")
	wvWinGetActive  = wvWinUser32.NewProc("GetActiveWindow")
)

// winWebviewMissingNotice explains, in a native dialog, why the built-in
// WebView2 window could not start and that the UI is being opened in the
// browser instead. Used only on the native Windows desktop build (WebView2).
func notifyWebviewStartFailed(detail string) { winWebviewMissingNotice(detail) }

func winWebviewMissingNotice(detail string) {
	text := "NEBULA Console 桌面窗口（WebView2）未能启动，已改用浏览器打开界面。\r\n\r\n" +
		"原因：" + detail + "\r\n\r\n" +
		"修复方法：安装 Microsoft Edge WebView2 Runtime（Windows 11 已自带；Windows 10 可从微软官网下载 Evergreen Bootstrapper），安装后重新启动本程序即可恢复原生桌面窗口。"
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString("NEBULA Console — 桌面窗口不可用")
	const mbOK, mbIconWarning = 0x00000000, 0x00000030
	h, _, _ := wvWinGetActive.Call()
	_, _, _ = wvWinMessageBox.Call(h, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), mbOK|mbIconWarning)
}

// compile-time reference so the import is retained if hooks change.
var _ webview.WebView
