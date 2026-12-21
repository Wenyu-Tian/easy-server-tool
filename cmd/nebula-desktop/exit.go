package main

import "os"

// osExit is a tiny indirection so tests can override process exit if needed.
var osExit = os.Exit
