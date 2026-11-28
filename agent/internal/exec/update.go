package exec

import "os"

// UpdateScriptPath is the only program update_agent may run (the agent never downloads).
const UpdateScriptPath = "/etc/earnapp-agent/update.sh"

// UpdateDir is the directory that holds UpdateScriptPath (and the agent's state file).
const UpdateDir = "/etc/earnapp-agent"

// statInfo is the part of an Lstat result the update check needs (nil = does not exist).
type statInfo struct {
	Mode os.FileMode
	UID  uint32
}

// updateDecision: update.sh runs only if it is a regular file (not a symlink), owned by root,
// executable and not group/world-writable, inside a root-owned directory that is not
// group/world-writable. The reason (Indonesian, for the operator) explains a refusal.
func updateDecision(dir, file *statInfo) (bool, string) {
	switch {
	case dir == nil:
		return false, UpdateDir + " tidak ada"
	case !dir.Mode.IsDir() || dir.UID != 0 || dir.Mode.Perm()&0o022 != 0:
		return false, UpdateDir + " harus direktori milik root yang tidak dapat ditulis group/others"
	case file == nil:
		return false, UpdateScriptPath + " tidak ada"
	case !file.Mode.IsRegular():
		return false, UpdateScriptPath + " bukan berkas biasa (symlink/direktori ditolak)"
	case file.UID != 0:
		return false, UpdateScriptPath + " bukan milik root"
	case file.Mode.Perm()&0o022 != 0:
		return false, UpdateScriptPath + " dapat ditulis group/others (jalankan: chmod go-w)"
	case file.Mode.Perm()&0o100 == 0:
		return false, UpdateScriptPath + " tidak dapat dieksekusi (jalankan: chmod 700)"
	}
	return true, ""
}

// checkUpdateScript applies updateDecision to the real files.
func checkUpdateScript() (bool, string) {
	return updateDecision(lstatInfo(UpdateDir), lstatInfo(UpdateScriptPath))
}
