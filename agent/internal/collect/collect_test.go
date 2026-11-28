package collect

import (
	"context"
	"errors"
	"math"
	"testing"
	"testing/fstest"
	"time"
)

func TestParseProcStat(t *testing.T) {
	idle, total, err := ParseProcStat("cpu  100 0 50 800 50 0 0 0\ncpu0 1 2 3 4 5 6 7 8\n")
	if err != nil || idle != 850 || total != 1000 {
		t.Fatalf("got %d %d %v", idle, total, err)
	}
	if _, _, err := ParseProcStat("garbage"); err == nil {
		t.Fatal("expected error")
	}
}

func TestCPUPercent(t *testing.T) {
	if got := CPUPercent(850, 1000, 900, 1200); got != 75.0 {
		t.Fatalf("got %v", got)
	}
	if got := CPUPercent(850, 1000, 850, 1000); got != 0 {
		t.Fatalf("zero delta got %v", got)
	}
}

func TestParseThermal(t *testing.T) {
	c, err := ParseThermal("48312\n")
	if err != nil || math.Abs(c-48.312) > 1e-9 {
		t.Fatalf("got %v %v", c, err)
	}
	if _, err := ParseThermal("x"); err == nil {
		t.Fatal("expected error")
	}
}

func TestParseUptime(t *testing.T) {
	s, err := ParseUptime("3600.55 100.0")
	if err != nil || s != 3600 {
		t.Fatalf("got %d %v", s, err)
	}
	if _, err := ParseUptime(""); err == nil {
		t.Fatal("expected error")
	}
}

func TestPublicIPFallsBack(t *testing.T) {
	get := func(_ context.Context, u string) (string, error) {
		if u == "a" {
			return "", errors.New("boom")
		}
		return "1.2.3.4\n", nil
	}
	ip := PublicIP(context.Background(), []string{"a", "b"}, get)
	if ip == nil || *ip != "1.2.3.4" {
		t.Fatalf("got %v", ip)
	}
}

func TestPublicIPAllFail(t *testing.T) {
	get := func(context.Context, string) (string, error) { return "", errors.New("x") }
	if ip := PublicIP(context.Background(), []string{"a", "b"}, get); ip != nil {
		t.Fatalf("want nil got %q", *ip)
	}
	garbage := func(context.Context, string) (string, error) { return "<html>", nil }
	if ip := PublicIP(context.Background(), []string{"a"}, garbage); ip != nil {
		t.Fatalf("non-IP must be nil, got %q", *ip)
	}
}

func TestEarnappState(t *testing.T) {
	run := func(args ...string) (string, error) {
		return "ActiveState=active\nActiveEnterTimestampMonotonic=1000000000\n", nil
	}
	active, since := earnappState(run, 1500.7)
	if !active || since == nil || *since != 500 {
		t.Fatalf("got %v %v", active, since)
	}
	run2 := func(args ...string) (string, error) {
		return "ActiveState=inactive\nActiveEnterTimestampMonotonic=0\n", nil
	}
	if a, s := earnappState(run2, 100); a || s != nil {
		t.Fatalf("inactive got %v %v", a, s)
	}
	run3 := func(args ...string) (string, error) { return "", errors.New("no systemctl") }
	if a, s := earnappState(run3, 100); a || s != nil {
		t.Fatalf("err got %v %v", a, s)
	}
}

func TestCollectorSample(t *testing.T) {
	fsys := fstest.MapFS{
		"proc/stat":                            {Data: []byte("cpu  100 0 50 800 50 0 0 0\n")},
		"proc/uptime":                          {Data: []byte("2000.5 1.0\n")},
		"sys/class/thermal/thermal_zone0/temp": {Data: []byte("48312\n")},
	}
	c := &Collector{
		FS: fsys,
		Run: func(ctx context.Context, name string, args ...string) (string, error) {
			if name == "systemctl" {
				return "ActiveState=active\nActiveEnterTimestampMonotonic=1000000000\n", nil
			}
			return "", errors.New("n/a")
		},
		Get:       func(context.Context, string) (string, error) { return "9.9.9.9", nil },
		Providers: []string{"p"},
		LocalIP:   func() string { return "10.0.0.5" },
		DriverOf:  func(string) string { return "" },
	}
	before := time.Now().UnixMilli()
	s := c.Sample(context.Background())
	after := time.Now().UnixMilli()
	if s.T != "sample" || s.TS < before || s.TS > after {
		t.Fatalf("ts %d not in [%d,%d]", s.TS, before, after)
	}
	if s.UptimeS != 2000 || s.TempC == nil || math.Abs(*s.TempC-48.312) > 1e-9 {
		t.Fatalf("bad %+v", s)
	}
	if s.LocalIP != "10.0.0.5" || s.PublicIP == nil || *s.PublicIP != "9.9.9.9" {
		t.Fatalf("ips %+v", s)
	}
	if !s.EarnappActive || s.EarnappSinceS == nil || *s.EarnappSinceS != 1000 {
		t.Fatalf("earnapp %+v", s)
	}
	if s.Link == nil || s.Link.DefaultIface != nil || s.Link.DefaultMetric != nil {
		t.Fatalf("link without a default route must exist with null route fields: %+v", s.Link)
	}
}

func TestSampleFailuresAreNull(t *testing.T) {
	c := &Collector{
		FS:        fstest.MapFS{},
		Run:       func(context.Context, string, ...string) (string, error) { return "", errors.New("x") },
		Get:       func(context.Context, string) (string, error) { return "", errors.New("x") },
		Providers: []string{"p"},
		LocalIP:   func() string { return "" },
		DriverOf:  func(string) string { return "" },
	}
	s := c.Sample(context.Background())
	if s.TempC != nil || s.PublicIP != nil || s.EarnappActive || s.EarnappSinceS != nil {
		t.Fatalf("%+v", s)
	}
}
