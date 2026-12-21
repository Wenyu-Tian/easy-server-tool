//go:build !windows

package agentrt

import (
	"os/exec"
	"sync"
	"syscall"
)

// configureProcessGroup puts the child in its own process group so the whole
// tree (e.g. sh -> agent -> child) can be signalled together.
func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// killProcessTreeTerm sends SIGTERM to the child's process group.
func killProcessTreeTerm(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	_ = syscall.Kill(pid, syscall.SIGTERM)
}

// killProcessTreeKill sends SIGKILL to the child's process group.
func killProcessTreeKill(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = cmd.Process.Kill()
}

// childPIDs tracks live child process IDs in memory only (no files).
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

// processAlivePID reports whether pid exists (signal 0 succeeds or EPERM).
func processAlivePID(pid int) bool {
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}
