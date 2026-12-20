//go:build !(desktop && cgo && (linux || darwin || windows))

package main

// webviewSupported reports whether native webview support is compiled in.
// Default builds (no `-tags desktop`, or CGO disabled) return false and use the
// browser app-mode fallback.
func webviewSupported() bool { return false }

// canUseWebview is always false on default (non-desktop-tag) builds.
func canUseWebview() bool { return false }

// runWebview is never reached on default builds.
func runWebview(url, title string) error { return nil }

// terminateWebview is a no-op without a native window.
func terminateWebview() {}
