package main

import (
	"os"
	"path/filepath"
	"time"
)

// startupErrLogPath is set from main once the data directory is known so the
// Windows message box handler can also persist the failure for later reading.
var startupErrLog = ""

func appendStartupError(msg string) {
	if startupErrLog == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(startupErrLog), 0o700)
	f, err := os.OpenFile(startupErrLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(time.Now().Format(time.RFC3339) + " " + msg + "\n")
}
