package collect

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

const routeMulti = `default via 192.168.42.129 dev usb0 proto dhcp src 192.168.42.50 metric 50
default via 192.168.1.1 dev wlan0 proto dhcp src 192.168.1.20 metric 100
default via 192.168.8.1 dev wlan0 proto dhcp metric 700
default via 10.0.0.1 dev eth0 proto dhcp metric 200
192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.20 metric 100
`

func TestParseDefaultRoute(t *testing.T) {
	cases := []struct {
		name, in, iface string
		metric          int
		ok              bool
	}{
		{"tether lowest", routeMulti, "usb0", 50, true},
		{"wlan0 only", "default via 192.168.1.1 dev wlan0 proto dhcp metric 900\n", "wlan0", 900, true},
		{"wlan0 vs eth0", "default via 1.1.1.1 dev eth0 metric 200\ndefault via 2.2.2.2 dev wlan0 metric 100\n", "wlan0", 100, true},
		{"no metric", "default via 1.1.1.1 dev eth0\n", "eth0", 0, true},
		{"crlf", "default via 1.1.1.1 dev wlan0 metric 100\r\n", "wlan0", 100, true},
		{"none", "192.168.1.0/24 dev wlan0 scope link\n", "", 0, false},
		{"empty", "", "", 0, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			iface, m, ok := ParseDefaultRoute(c.in)
			if iface != c.iface || m != c.metric || ok != c.ok {
				t.Fatalf("got %q %d %v", iface, m, ok)
			}
		})
	}
}

func TestParseIwLink(t *testing.T) {
	cases := []struct {
		name, in, ssid string
		ok             bool
	}{
		{"connected", "Connected to aa:bb:cc:dd:ee:ff (on wlan0)\n\tSSID: wifi.id\n\tfreq: 2412\n\tsignal: -50 dBm\n", "wifi.id", true},
		{"spaces", "Connected to aa (on wlan0)\r\n\tSSID: My Home WiFi\r\n", "My Home WiFi", true},
		{"not connected", "Not connected.\n", "", false},
		{"empty", "", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, ok := ParseIwLink(c.in)
			if s != c.ssid || ok != c.ok {
				t.Fatalf("got %q %v", s, ok)
			}
		})
	}
}

func wifiidFS() fstest.MapFS {
	p := "etc/wifiid-stb/profiles/home/"
	return fstest.MapFS{
		"etc/wifiid-stb/active_profile":   {Data: []byte("home\n")},
		p + "ssid":                        {Data: []byte("wifi.id\r\n")},
		p + "bk_ssid":                     {Data: []byte(" Backup-AP \n")},
		p + "stb_id":                      {Data: []byte("STB-07\n")},
		p + "backup.reason":               {Data: []byte("login gagal\n")},
		p + "backup.hold":                 {Data: []byte("1800000000\n")},
		p + "backup.active":               {Data: []byte("1799999000\n")},
		"etc/wifiid-stb/autologin.paused": {Data: []byte("")},
	}
}

func TestReadWifiidState(t *testing.T) {
	st := ReadWifiidState(wifiidFS(), time.Now)
	if st == nil {
		t.Fatal("nil")
	}
	eq := func(p *string, want string) {
		t.Helper()
		if p == nil || *p != want {
			t.Fatalf("want %q got %v", want, p)
		}
	}
	eq(st.Profile, "home")
	eq(st.PrimarySSID, "wifi.id")
	eq(st.BackupSSID, "Backup-AP")
	eq(st.STBID, "STB-07")
	eq(st.Reason, "login gagal")
	if !st.BackupActive || st.FailoverActive || !st.Paused {
		t.Fatalf("flags %+v", st)
	}
	if st.HoldUntil == nil || *st.HoldUntil != 1800000000000 {
		t.Fatalf("hold %v", st.HoldUntil)
	}
}

func TestReadWifiidStateMissing(t *testing.T) {
	if st := ReadWifiidState(fstest.MapFS{}, time.Now); st != nil {
		t.Fatalf("want nil, got %+v", st)
	}
	st := ReadWifiidState(fstest.MapFS{"etc/wifiid-stb/x": {Data: nil}}, time.Now)
	if st == nil || st.Profile != nil || st.BackupActive || st.HoldUntil != nil || st.Reason != nil {
		t.Fatalf("got %+v", st)
	}
	st = ReadWifiidState(fstest.MapFS{"etc/wifiid-stb/active_profile": {Data: []byte("../x\n")}}, time.Now)
	if st == nil || st.Profile != nil {
		t.Fatalf("traversal profile must be ignored: %+v", st)
	}
}

type fakeRun map[string]string

func (f fakeRun) run(ctx context.Context, name string, args ...string) (string, error) {
	key := name + " " + strings.Join(args, " ")
	if v, ok := f[key]; ok {
		return v, nil
	}
	return "", errors.New("unexpected: " + key)
}

func deps(f fakeRun, fsys fstest.MapFS, drv func(string) string) LinkDeps {
	return LinkDeps{Run: f.run, FS: fsys, Now: time.Now, DriverOf: drv}
}

func TestLinkOfBackupWifi(t *testing.T) {
	f := fakeRun{
		"ip -4 route show default": "default via 192.168.8.1 dev wlan0 proto dhcp metric 700\n",
		"iw dev wlan0 link":        "Connected to aa (on wlan0)\n\tSSID: Backup-AP\n",
	}
	l := LinkOf(context.Background(), deps(f, wifiidFS(), func(string) string { return "brcmfmac" }))
	if l == nil || l.DefaultIface == nil || *l.DefaultIface != "wlan0" || *l.DefaultMetric != 700 || l.Tether {
		t.Fatalf("%+v", l)
	}
	if l.SSID == nil || *l.SSID != "Backup-AP" || l.Iface == nil || *l.Iface != "wlan0" {
		t.Fatalf("%+v", l)
	}
	if l.Wifiid == nil || !l.Wifiid.BackupActive {
		t.Fatalf("wifiid %+v", l.Wifiid)
	}
}

func TestLinkOfTetherAndNmcliFallback(t *testing.T) {
	f := fakeRun{
		"ip -4 route show default":                         routeMulti,
		"iw dev wlan0 link":                                "Not connected.\n",
		"nmcli -t -g GENERAL.CONNECTION device show wlan0": "wifi.id\n",
	}
	l := LinkOf(context.Background(), deps(f, fstest.MapFS{}, func(i string) string {
		if i == "usb0" {
			return "rndis_host"
		}
		return ""
	}))
	if l == nil || !l.Tether || *l.DefaultIface != "usb0" || *l.DefaultMetric != 50 {
		t.Fatalf("%+v", l)
	}
	if l.SSID == nil || *l.SSID != "wifi.id" {
		t.Fatalf("ssid %+v", l.SSID)
	}
	if l.Wifiid != nil {
		t.Fatalf("wifiid should be nil: %+v", l.Wifiid)
	}
}

func TestLinkOfWiredNoSSID(t *testing.T) {
	f := fakeRun{
		"ip -4 route show default":                         "default via 10.0.0.1 dev eth0 metric 200\n",
		"iw dev wlan0 link":                                "Not connected.\n",
		"nmcli -t -g GENERAL.CONNECTION device show wlan0": "--\n",
	}
	l := LinkOf(context.Background(), deps(f, fstest.MapFS{}, func(string) string { return "r8152" }))
	if l == nil || l.SSID != nil || *l.DefaultIface != "eth0" {
		t.Fatalf("%+v", l)
	}
}

func TestLinkOfNoRouteIsNil(t *testing.T) {
	if l := LinkOf(context.Background(), deps(fakeRun{}, fstest.MapFS{}, func(string) string { return "" })); l != nil {
		t.Fatalf("want nil, got %+v", l)
	}
}

func TestTetherDrivers(t *testing.T) {
	for _, d := range []string{"rndis_host", "cdc_ether", "cdc_ncm", "ipheth"} {
		if !isTetherDriver(d) {
			t.Fatalf("%s", d)
		}
	}
	if isTetherDriver("r8152") || isTetherDriver("") {
		t.Fatal("false positive")
	}
}

func TestLinkJSONShape(t *testing.T) {
	b, _ := json.Marshal(&LinkInfo{})
	want := `{"iface":null,"ssid":null,"default_iface":null,"default_metric":null,"tether":false,"wifiid":null}`
	if string(b) != want {
		t.Fatalf("got %s", b)
	}
	w, _ := json.Marshal(&WifiidState{})
	wantW := `{"profile":null,"primary_ssid":null,"backup_ssid":null,"stb_id":null,"backup_active":false,"failover_active":false,"reason":null,"hold_until":null,"paused":false}`
	if string(w) != wantW {
		t.Fatalf("got %s", w)
	}
}
