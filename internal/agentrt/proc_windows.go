//go:build windows

package agentrt

import (
	"os"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
)

// configureProcessGroup on Windows starts the child in a new process group via
// CREATE_NEW_PROCESS_GROUP; tree termination uses taskkill /T /F.
func configureProcessGroup(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= syscall.CREATE_NEW_PROCESS_GROUP
}

func taskkill(pid int) {
	cmd := exec.Command("taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = cmd.Run()
}

func killProcessTreeTerm(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	// Windows has no SIGTERM for console trees: terminate the tree directly.
	taskkill(cmd.Process.Pid)
}

func killProcessTreeKill(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	taskkill(cmd.Process.Pid)
	_ = cmd.Process.Kill()
}

var childPIDs = struct {
	sync.Mutex
	m map[int]struct{}
}{m: make(map[int]struct{})}

func registerChildPID(pid int) {
	childPIDs.Lock()
	childPIDs.m[pid] = struct{}{}
	childPIDs.Unlock()
}

func unregisterChildPID(pid int) {
	childPIDs.Lock()
	delete(childPIDs.m, pid)
	childPIDs.Unlock()
}

// ActiveChildPIDs returns the set of currently tracked child PIDs.
func ActiveChildPIDs() []int {
	childPIDs.Lock()
	defer childPIDs.Unlock()
	out := make([]int, 0, len(childPIDs.m))
	for pid := range childPIDs.m {
		out = append(out, pid)
	}
	return out
}

// processAlivePID reports whether pid is still open (best effort on windows).
func processAlivePID(pid int) bool {
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	_ = p
	return false
}
