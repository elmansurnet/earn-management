//go:build !linux

package exec

import "errors"

// startPTY: terminals are only supported on the Linux STBs.
func startPTY(argv []string, cols, rows int) (ptyProc, error) {
	return nil, errors.New("pty: not supported on this platform")
}
