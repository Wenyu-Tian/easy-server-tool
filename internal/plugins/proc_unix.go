//go:build !windows

package plugins

import (
	"os/exec"
	"syscall"
)

// configureProcessGroup places the child in its own process group so the
// whole tree (e.g. sh -> node) can be terminated together.
func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// killProcessTree terminates the child process group (SIGTERM then SIGKILL).
func killProcessTree(cmd *exec.Cmd, force bool) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if force {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = cmd.Process.Kill()
		return
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
}
