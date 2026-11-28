//go:build linux

package exec

import (
	"os"
	"syscall"
)

func lstatInfo(path string) *statInfo {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	return &statInfo{Mode: fi.Mode(), UID: st.Uid}
}
