//go:build !windows

package main

import (
	"fmt"
	"os"
)

// showFatal prints a startup failure to stderr and exits.
func showFatal(msg string) {
	fmt.Fprintln(os.Stderr, "NEBULA Console:", msg)
	osExit(1)
}
