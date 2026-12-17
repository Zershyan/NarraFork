//go:build windows

package handlers

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// windowlessChild keeps a handler child off the desktop. The executor itself is
// started detached (no console), so a child without this flag makes Windows open a
// fresh visible console window for every command.
func windowlessChild() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
}

// configureProcAttr gives the child a windowless console of its own. Windows has no
// POSIX process groups; tree-kill is best-effort via taskkill in killProcessGroup.
func configureProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = windowlessChild()
}

// killProcessGroup terminates the child and its descendants via taskkill /T.
func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	kill := exec.Command("taskkill", "/T", "/F", "/PID", itoa(pid))
	kill.SysProcAttr = windowlessChild()
	_ = kill.Run()
	_ = cmd.Process.Kill()
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
