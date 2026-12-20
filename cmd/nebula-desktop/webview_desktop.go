//go:build desktop && cgo && (linux || darwin || windows)

package main

import (
	"errors"
	"os"
	"runtime"
	"sync"
	"time"

	webview "github.com/webview/webview_go"
)

var (
	wvMu      sync.Mutex
	wv        webview.WebView
	wvStopReq bool
	wvDone    chan struct{}
)

// webviewSupported reports whether native webview support is compiled in.
func webviewSupported() bool { return true }

// canUseWebview reports whether a native window can actually be created.
// On Linux GTK requires an X11 or Wayland display; running without one would
// crash inside the C webview backend, so callers fall back to browser mode.
func canUseWebview() bool {
	if runtime.GOOS != "linux" {
		return true
	}
	return os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
}

// runWebview opens a native window (WebKitGTK on Linux, WKWebView on macOS,
// WebView2 on Windows) pointing at the in-process server and blocks until the
// window is closed or terminateWebview is called.
func runWebview(url, title string) (err error) {
	w := webview.New(false)
	if w == nil {
		return errors.New("webview_create 返回空句柄")
	}
	defer func() {
		wvMu.Lock()
		wv = nil
		done := wvDone
		wvDone = nil
		wvMu.Unlock()
		if done != nil {
			close(done)
		}
		if r := recover(); r != nil {
			err = errors.New("webview panic")
		}
		w.Destroy()
	}()

	done := make(chan struct{})
	wvMu.Lock()
	wv = w
	wvDone = done
	stopEarly := wvStopReq
	wvMu.Unlock()
	if stopEarly {
		// A stop was requested before the window loop started.
		return nil
	}

	w.SetTitle(title)
	w.SetSize(1400, 900, webview.HintNone)
	w.Navigate(url)
	w.Run()
	return nil
}

// terminateWebview closes the native window from any goroutine (signal handler).
// Terminate() posts a quit to the UI event loop; if the signal arrives while
// GTK/WebKit is still initialising (before the main loop starts), the single
// posted quit can be consumed early, so retry until Run() returns.
func terminateWebview() {
	wvMu.Lock()
	w := wv
	done := wvDone
	wvStopReq = true
	wvMu.Unlock()
	if w == nil {
		return
	}
	w.Terminate()
	go func() {
		t := time.NewTicker(100 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				w.Terminate()
			}
		}
	}()
}
