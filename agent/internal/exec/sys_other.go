//go:build !linux

package exec

import osexec "os/exec"

// setProcessGroup: process groups are a Linux feature here; elsewhere (dev builds) a no-op.
func setProcessGroup(cmd *osexec.Cmd) {}

// killProcessGroup kills only the process itself on non-Linux dev builds.
func killProcessGroup(cmd *osexec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	return cmd.Process.Kill()
}
