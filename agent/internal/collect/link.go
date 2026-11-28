package collect

import (
	"context"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
)

// WifiidState mirrors the server's `link.wifiid` object (state of wifiid-stb on the STB).
type WifiidState struct {
	Profile        *string `json:"profile"`
	PrimarySSID    *string `json:"primary_ssid"`
	BackupSSID     *string `json:"backup_ssid"`
	STBID          *string `json:"stb_id"`
	BackupActive   bool    `json:"backup_active"`
	FailoverActive bool    `json:"failover_active"`
	Reason         *string `json:"reason"`
	HoldUntil      *int64  `json:"hold_until"` // epoch ms
	Paused         bool    `json:"paused"`
}

// LinkInfo mirrors the server's `link` object.
type LinkInfo struct {
	Iface         *string      `json:"iface"`
	SSID          *string      `json:"ssid"`
	DefaultIface  *string      `json:"default_iface"`
	DefaultMetric *int         `json:"default_metric"`
	Tether        bool         `json:"tether"`
	Wifiid        *WifiidState `json:"wifiid"`
}

// LinkDeps are the host-facing dependencies of LinkOf.
type LinkDeps struct {
	Run      Runner
	FS       fs.FS            // rooted at "/"
	Now      func() time.Time // reserved for hold expiry handling
	DriverOf func(iface string) string
}

var tetherDrivers = map[string]bool{"rndis_host": true, "cdc_ether": true, "cdc_ncm": true, "ipheth": true}

func isTetherDriver(d string) bool { return tetherDrivers[d] }

// ParseDefaultRoute picks the `default` route with the lowest metric from `ip -4 route show default`.
// A route without an explicit metric counts as 0.
func ParseDefaultRoute(text string) (iface string, metric int, ok bool) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 || f[0] != "default" {
			continue
		}
		dev, m := "", 0
		for i := 1; i+1 < len(f); i++ {
			switch f[i] {
			case "dev":
				dev = f[i+1]
			case "metric":
				n, err := strconv.Atoi(f[i+1])
				if err != nil || n < 0 {
					dev = "" // malformed route, ignore the whole line
					break
				}
				m = n
			}
		}
		if dev == "" {
			continue
		}
		if !ok || m < metric {
			iface, metric, ok = dev, m, true
		}
	}
	return
}

// ParseIwLink extracts the SSID from `iw dev <if> link` output.
func ParseIwLink(text string) (string, bool) {
	for _, line := range strings.Split(text, "\n") {
		l := strings.TrimLeft(strings.TrimRight(line, "\r"), " \t")
		if strings.HasPrefix(l, "SSID: ") {
			if s := l[len("SSID: "):]; s != "" {
				return s, true
			}
		}
	}
	return "", false
}

// limit cuts s to at most n runes (server schema limits), never splitting a rune.
func limit(s string, n int) string {
	if n <= 0 {
		return ""
	}
	for i := range s {
		if n == 0 {
			return s[:i]
		}
		n--
	}
	return s
}

func clean(s string) string { return strings.TrimSpace(strings.Trim(s, "\r\n")) }

func readTrim(fsys fs.FS, name string) (string, bool) {
	b, err := fs.ReadFile(fsys, name)
	if err != nil {
		return "", false
	}
	return clean(string(b)), true
}

func readPtr(fsys fs.FS, name string, max int) *string {
	s, ok := readTrim(fsys, name)
	if !ok || s == "" {
		return nil
	}
	s = limit(s, max)
	return &s
}

func exists(fsys fs.FS, name string) bool {
	_, err := fs.Stat(fsys, name)
	return err == nil
}

// activeProfile returns the validated active profile name ("" if missing or suspicious).
func activeProfile(fsys fs.FS) string {
	prof, _ := readTrim(fsys, "etc/wifiid-stb/active_profile")
	if prof == "" || strings.ContainsAny(prof, "/\\") || strings.Contains(prof, "..") {
		return ""
	}
	return prof
}

// wifiIface finds the Wi-Fi interface: the default-route iface if wireless, else the first wl*
// entry of /sys/class/net, else the `iface` file of the active wifiid profile. "" if none.
func wifiIface(fsys fs.FS, defIface string) string {
	if strings.HasPrefix(defIface, "wl") {
		return defIface
	}
	if ents, err := fs.ReadDir(fsys, "sys/class/net"); err == nil {
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), "wl") {
				return e.Name()
			}
		}
	}
	if p := activeProfile(fsys); p != "" {
		if s, ok := readTrim(fsys, path.Join("etc/wifiid-stb/profiles", p, "iface")); ok && s != "" && !strings.ContainsAny(s, "/\\ ") {
			return s
		}
	}
	return ""
}

// ReadWifiidState reads /etc/wifiid-stb (paths in fsys have no leading slash).
// Returns nil when the directory does not exist. Missing files give null/false.
func ReadWifiidState(fsys fs.FS, now func() time.Time) *WifiidState {
	const base = "etc/wifiid-stb"
	if fi, err := fs.Stat(fsys, base); err != nil || !fi.IsDir() {
		return nil
	}
	st := &WifiidState{Paused: exists(fsys, base+"/autologin.paused")}
	prof := activeProfile(fsys)
	if prof == "" {
		return st
	}
	p := limit(prof, 256)
	st.Profile = &p
	dir := path.Join(base, "profiles", prof)
	st.PrimarySSID = readPtr(fsys, dir+"/ssid", 256)
	st.BackupSSID = readPtr(fsys, dir+"/bk_ssid", 256)
	st.STBID = readPtr(fsys, dir+"/stb_id", 256)
	st.Reason = readPtr(fsys, dir+"/backup.reason", 1024)
	st.BackupActive = exists(fsys, dir+"/backup.active")
	st.FailoverActive = exists(fsys, dir+"/failover.active")
	if s, ok := readTrim(fsys, dir+"/backup.hold"); ok {
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			ms := n * 1000
			st.HoldUntil = &ms
		}
	}
	return st
}

func strPtr(s string) *string { return &s }

// LinkOf collects the link object. It never returns nil: without a default route the route
// fields are null (the link is down) but the wifiid state is still reported.
func LinkOf(ctx context.Context, d LinkDeps) *LinkInfo {
	l := &LinkInfo{}
	defIface := ""
	if out, err := d.Run(ctx, "ip", "-4", "route", "show", "default"); err == nil {
		if iface, metric, ok := ParseDefaultRoute(out); ok {
			defIface = iface
			l.DefaultIface = strPtr(limit(iface, 256))
			l.DefaultMetric = &metric
			if d.DriverOf != nil {
				l.Tether = isTetherDriver(d.DriverOf(iface))
			}
		}
	}
	wifi := wifiIface(d.FS, defIface)
	switch {
	case wifi != "":
		l.Iface = strPtr(limit(wifi, 256))
	case defIface != "":
		l.Iface = strPtr(limit(defIface, 256))
	}
	if defIface != "" {
		// SSID of the Wi-Fi radio even while a tether/LAN carries the default route; wlan0 is the
		// conventional name when no wireless interface could be discovered.
		probe := wifi
		if probe == "" {
			probe = "wlan0"
		}
		l.SSID = wifiSSID(ctx, d.Run, probe)
	} else if wifi != "" {
		l.SSID = wifiSSID(ctx, d.Run, wifi)
	}
	l.Wifiid = ReadWifiidState(d.FS, d.Now)
	return l
}

func wifiSSID(ctx context.Context, run Runner, iface string) *string {
	if out, err := run(ctx, "iw", "dev", iface, "link"); err == nil {
		if s, ok := ParseIwLink(out); ok {
			s = limit(s, 256)
			return &s
		}
	}
	if out, err := run(ctx, "nmcli", "-t", "-g", "GENERAL.CONNECTION", "device", "show", iface); err == nil {
		first, _, _ := strings.Cut(out, "\n")
		if s := clean(first); s != "" && s != "--" {
			s = limit(s, 256)
			return &s
		}
	}
	return nil
}

// Link collects the link object using the real host (exec runner, "/" filesystem, sysfs drivers).
func Link(ctx context.Context, run Runner) *LinkInfo {
	return LinkOf(ctx, LinkDeps{Run: run, FS: os.DirFS("/"), Now: time.Now, DriverOf: SysfsDriverOf})
}

// SysfsDriverOf returns the kernel driver basename of a network interface ("" if unknown).
func SysfsDriverOf(iface string) string {
	if iface == "" || strings.ContainsAny(iface, "/\\") {
		return ""
	}
	t, err := os.Readlink("/sys/class/net/" + iface + "/device/driver")
	if err != nil {
		return ""
	}
	return path.Base(strings.ReplaceAll(t, "\\", "/"))
}
