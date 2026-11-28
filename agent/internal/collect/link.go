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
				if n, err := strconv.Atoi(f[i+1]); err == nil {
					m = n
				}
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

func clean(s string) string { return strings.TrimSpace(strings.Trim(s, "\r\n")) }

func readTrim(fsys fs.FS, name string) (string, bool) {
	b, err := fs.ReadFile(fsys, name)
	if err != nil {
		return "", false
	}
	return clean(string(b)), true
}

func readPtr(fsys fs.FS, name string) *string {
	s, ok := readTrim(fsys, name)
	if !ok || s == "" {
		return nil
	}
	return &s
}

func exists(fsys fs.FS, name string) bool {
	_, err := fs.Stat(fsys, name)
	return err == nil
}

// ReadWifiidState reads /etc/wifiid-stb (paths in fsys have no leading slash).
// Returns nil when the directory does not exist. Missing files give null/false.
func ReadWifiidState(fsys fs.FS, now func() time.Time) *WifiidState {
	const base = "etc/wifiid-stb"
	if fi, err := fs.Stat(fsys, base); err != nil || !fi.IsDir() {
		return nil
	}
	st := &WifiidState{Paused: exists(fsys, base+"/autologin.paused")}
	prof, _ := readTrim(fsys, base+"/active_profile")
	if prof == "" || strings.ContainsAny(prof, "/\\") || strings.Contains(prof, "..") {
		return st
	}
	st.Profile = &prof
	dir := path.Join(base, "profiles", prof)
	st.PrimarySSID = readPtr(fsys, dir+"/ssid")
	st.BackupSSID = readPtr(fsys, dir+"/bk_ssid")
	st.STBID = readPtr(fsys, dir+"/stb_id")
	st.Reason = readPtr(fsys, dir+"/backup.reason")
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

// LinkOf collects the link object. Returns nil when no default route can be determined.
func LinkOf(ctx context.Context, d LinkDeps) *LinkInfo {
	out, err := d.Run(ctx, "ip", "-4", "route", "show", "default")
	if err != nil {
		return nil
	}
	iface, metric, ok := ParseDefaultRoute(out)
	if !ok {
		return nil
	}
	l := &LinkInfo{Iface: strPtr(iface), DefaultIface: strPtr(iface), DefaultMetric: &metric}
	if d.DriverOf != nil {
		l.Tether = isTetherDriver(d.DriverOf(iface))
	}
	// SSID of the Wi-Fi radio: the default iface when wireless, else wlan0 (e.g. while a tether/LAN is primary).
	wifi := "wlan0"
	if strings.HasPrefix(iface, "wl") {
		wifi = iface
	}
	l.SSID = wifiSSID(ctx, d.Run, wifi)
	l.Wifiid = ReadWifiidState(d.FS, d.Now)
	return l
}

func wifiSSID(ctx context.Context, run Runner, iface string) *string {
	if out, err := run(ctx, "iw", "dev", iface, "link"); err == nil {
		if s, ok := ParseIwLink(out); ok {
			return &s
		}
	}
	if out, err := run(ctx, "nmcli", "-t", "-g", "GENERAL.CONNECTION", "device", "show", iface); err == nil {
		first, _, _ := strings.Cut(out, "\n")
		if s := clean(first); s != "" && s != "--" {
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
