package collect

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func newTestCollector(get func(context.Context, string) (string, error)) (*Collector, *time.Time) {
	clock := time.Unix(1_700_000_000, 0)
	return &Collector{
		FS:        fstest.MapFS{},
		Run:       func(context.Context, string, ...string) (string, error) { return "", errors.New("x") },
		Get:       get,
		Providers: []string{"p"},
		LocalIP:   func() string { return "" },
		DriverOf:  func(string) string { return "" },
		Now:       func() time.Time { return clock },
	}, &clock
}

func TestPublicIPCachedFiveMinutes(t *testing.T) {
	calls := 0
	c, clock := newTestCollector(func(context.Context, string) (string, error) { calls++; return "1.1.1.1", nil })
	c.Sample(context.Background())
	*clock = clock.Add(4 * time.Minute)
	if s := c.Sample(context.Background()); s.PublicIP == nil || calls != 1 {
		t.Fatalf("calls %d ip %v", calls, s.PublicIP)
	}
	*clock = clock.Add(2 * time.Minute)
	c.Sample(context.Background())
	if calls != 2 {
		t.Fatalf("calls %d", calls)
	}
}

func TestPublicIPFailureBackoff(t *testing.T) {
	calls := 0
	ok := false
	c, clock := newTestCollector(func(context.Context, string) (string, error) {
		calls++
		if ok {
			return "2.2.2.2", nil
		}
		return "", errors.New("down")
	})
	if s := c.Sample(context.Background()); s.PublicIP != nil || calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	*clock = clock.Add(30 * time.Second)
	if s := c.Sample(context.Background()); s.PublicIP != nil || calls != 1 {
		t.Fatalf("must back off, calls %d", calls)
	}
	*clock = clock.Add(31 * time.Second)
	ok = true
	if s := c.Sample(context.Background()); s.PublicIP == nil || *s.PublicIP != "2.2.2.2" || calls != 2 {
		t.Fatalf("calls %d ip %v", calls, s.PublicIP)
	}
}

func TestPublicIPNotFetchedUnderLock(t *testing.T) {
	var c *Collector
	locked := false
	c, _ = newTestCollector(func(context.Context, string) (string, error) {
		if !c.mu.TryLock() {
			locked = true
		} else {
			c.mu.Unlock()
		}
		return "3.3.3.3", nil
	})
	c.Sample(context.Background())
	if locked {
		t.Fatal("c.mu must not be held during the network call")
	}
}

func TestHTTPGetter(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			fmt.Fprint(w, "4.4.4.4\n")
		case "/big":
			fmt.Fprint(w, strings.Repeat("9", 1000))
		case "/slow":
			select {
			case <-time.After(3 * time.Second):
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	get := HTTPGetter(10 * time.Second)
	if b, err := get(context.Background(), srv.URL+"/ok"); err != nil || strings.TrimSpace(b) != "4.4.4.4" {
		t.Fatalf("%q %v", b, err)
	}
	if b, err := get(context.Background(), srv.URL+"/big"); err != nil || len(b) > 64 {
		t.Fatalf("len %d %v", len(b), err)
	}
	if _, err := get(context.Background(), srv.URL+"/missing"); err == nil {
		t.Fatal("non-200 must fail")
	}
	start := time.Now()
	if _, err := HTTPGetter(300*time.Millisecond)(context.Background(), srv.URL+"/slow"); err == nil || time.Since(start) > 2*time.Second {
		t.Fatalf("timeout expected, err %v after %v", err, time.Since(start))
	}
}

func TestLinkOfNoRouteStillReportsWifiid(t *testing.T) {
	fsys := wifiidFS()
	fsys["sys/class/net/lo/x"] = &fstest.MapFile{}
	fsys["sys/class/net/eth0/x"] = &fstest.MapFile{}
	fsys["sys/class/net/wlan0/x"] = &fstest.MapFile{}
	l := LinkOf(context.Background(), deps(fakeRun{}, fsys, func(string) string { return "" }))
	if l == nil {
		t.Fatal("link must not be nil when the route is gone")
	}
	if l.DefaultIface != nil || l.DefaultMetric != nil || l.Tether || l.SSID != nil {
		t.Fatalf("%+v", l)
	}
	if l.Iface == nil || *l.Iface != "wlan0" {
		t.Fatalf("iface %v", l.Iface)
	}
	if l.Wifiid == nil || !l.Wifiid.BackupActive {
		t.Fatalf("wifiid %+v", l.Wifiid)
	}
}

func TestLinkOfNoRouteNoWifiIface(t *testing.T) {
	l := LinkOf(context.Background(), deps(fakeRun{}, fstest.MapFS{}, func(string) string { return "" }))
	if l == nil || l.Iface != nil || l.Wifiid != nil {
		t.Fatalf("%+v", l)
	}
}

func TestLinkOfIfacePrefersWifiInterface(t *testing.T) {
	fsys := fstest.MapFS{"sys/class/net/wlan0/x": &fstest.MapFile{}, "sys/class/net/usb0/x": &fstest.MapFile{}}
	f := fakeRun{"ip -4 route show default": routeMulti, "iw dev wlan0 link": "Not connected.\n"}
	l := LinkOf(context.Background(), deps(f, fsys, func(string) string { return "rndis_host" }))
	if l.Iface == nil || *l.Iface != "wlan0" || *l.DefaultIface != "usb0" {
		t.Fatalf("%+v", l)
	}
}

func TestStringFieldsTruncatedToServerLimits(t *testing.T) {
	long := strings.Repeat("é", 300) // 2 bytes per rune; limit is 256 chars
	fsys := wifiidFS()
	fsys["etc/wifiid-stb/profiles/home/ssid"] = &fstest.MapFile{Data: []byte(long)}
	fsys["etc/wifiid-stb/profiles/home/backup.reason"] = &fstest.MapFile{Data: []byte(strings.Repeat("r", 2000))}
	st := ReadWifiidState(fsys, time.Now)
	if n := len([]rune(*st.PrimarySSID)); n != 256 {
		t.Fatalf("ssid runes %d", n)
	}
	if n := len([]rune(*st.Reason)); n != 1024 {
		t.Fatalf("reason runes %d", n)
	}
	f := fakeRun{"ip -4 route show default": "default dev wlan0 metric 1\n", "iw dev wlan0 link": "\tSSID: " + long + "\n"}
	l := LinkOf(context.Background(), deps(f, fstest.MapFS{}, func(string) string { return "" }))
	if n := len([]rune(*l.SSID)); n != 256 {
		t.Fatalf("link ssid runes %d", n)
	}
	if limit("aé", 2) != "aé" || limit("aéb", 2) != "aé" || limit("abc", 0) != "" {
		t.Fatal("limit broken")
	}
}

func TestReadWifiidStateRejectsTraversalProfiles(t *testing.T) {
	for _, p := range []string{"..", "../x", "a/b", `a\b`, "x/../y"} {
		fsys := fstest.MapFS{
			"etc/wifiid-stb/active_profile":  {Data: []byte(p + "\n")},
			"etc/ssid":                       {Data: []byte("leak")},
			"etc/wifiid-stb/profiles/x/ssid": {Data: []byte("leak")},
		}
		st := ReadWifiidState(fsys, time.Now)
		if st == nil || st.Profile != nil || st.PrimarySSID != nil {
			t.Fatalf("%q accepted: %+v", p, st)
		}
	}
}

func TestParseDefaultRouteIgnoresNegativeMetric(t *testing.T) {
	iface, m, ok := ParseDefaultRoute("default via 1.1.1.1 dev eth0 metric -5\ndefault via 2.2.2.2 dev wlan0 metric 100\n")
	if !ok || iface != "wlan0" || m != 100 {
		t.Fatalf("%q %d %v", iface, m, ok)
	}
	if _, _, ok := ParseDefaultRoute("default dev eth0 metric -5\n"); ok {
		t.Fatal("negative-metric only route must be ignored")
	}
}
