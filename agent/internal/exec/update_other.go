//go:build !linux

package exec

// lstatInfo: ownership checks need Linux; elsewhere the script is treated as missing (refused).
func lstatInfo(path string) *statInfo { return nil }
