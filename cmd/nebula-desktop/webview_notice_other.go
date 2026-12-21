//go:build !(desktop && cgo && windows)

package main

// notifyWebviewStartFailed is a no-op outside the native Windows desktop build.
func notifyWebviewStartFailed(detail string) {}
