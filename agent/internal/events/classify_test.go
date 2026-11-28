package events

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func TestClassifyLogLine(t *testing.T) {
	cases := []struct {
		unit, line, kind string
	}{
		{"earnapp", "lookup api.earnapp.com: no such host", "dns_fail"},
		{"earnapp", "dial tcp: lookup client.earnapp.com on 1.1.1.1:53: server misbehaving", "dns_fail"},
		{"earnapp", "Temporary failure in name resolution", "dns_fail"},
		{"kernel", "Out of memory: Killed process 812 (earnapp) total-vm:123kB", "oom"},
		{"kernel", "oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null)", "oom"},
		{"systemd", "earnapp.service: Stopped", "earnapp_stop"},
		{"systemd", "Stopped earnapp.service - EarnApp.", "earnapp_stop"},
		{"systemd", "earnapp.service: Failed with result 'exit-code'.", "earnapp_stop"},
		{"systemd", "earnapp.service: Scheduled restart job, restart counter is at 3.", "earnapp_restart"},
		{"NetworkManager", "<info>  [1700000000.1] device (wlan0): state change: activated -> disconnected (reason 'ssid-not-found')", "link_down"},
		{"NetworkManager", "<info>  device (eth0): carrier: link disconnected", "link_down"},
		{"NetworkManager", "<info>  device (eth0): carrier: link connected", "link_up"},
		{"NetworkManager", "<info>  device (wlan0): state change: ip-check -> activated (reason 'none')", "link_up"},
		{"tailscaled", "health(warnable=login-state): error: You are logged out.", "tailscale_down"},
		{"tailscaled", "health(warnable=login-state): ok", "tailscale_up"},
		{"tailscaled", "Tailscale is offline", "tailscale_down"},
		{"tailscaled", "Tailscale is online", "tailscale_up"},
	}
	for _, c := range cases {
		k, ok := ClassifyLogLine(c.unit, c.line)
		if !ok || k != c.kind {
			t.Errorf("%q/%q: got %q %v want %q", c.unit, c.line, k, ok, c.kind)
		}
	}
}

func TestClassifyUnknown(t *testing.T) {
	cases := []struct{ unit, line string }{
		{"earnapp", "random chatter 12345"},
		{"earnapp", ""},
		{"earnapp", "uploaded 12 bytes"},
		// unknown unit is rejected outright
		{"", "lookup api.earnapp.com: no such host"},
		{"", "earnapp.service: Stopped"},
		{"", "Out of memory: Killed process 812 (earnapp)"},
		// other units must never be classified through another unit's patterns
		{"NetworkManager", "lookup api.example.com: no such host"},
		{"tailscaled", "lookup controlplane.tailscale.com: no such host"},
		{"sshd", "earnapp.service: Stopped"},
		{"cron", "lookup api.earnapp.com: no such host and also Out of memory: Killed process 1"},
		{"sshd", "device (eth0): carrier: link disconnected"},
		{"NetworkManager", "earnapp.service: Stopped"},
		{"earnapp", "device (wlan0): state change: activated -> disconnected"},
		{"sshd", "Tailscale is offline"},
		// interfaces that are not the uplink
		{"NetworkManager", "device (lo): carrier: link disconnected"},
		{"NetworkManager", "device (tailscale0): state change: activated -> disconnected"},
		// near misses
		{"systemd", "other.service: Stopped"},
	}
	for _, c := range cases {
		if k, ok := ClassifyLogLine(c.unit, c.line); ok {
			t.Errorf("%q/%q: unexpectedly classified as %q", c.unit, c.line, k)
		}
	}
}

// jl builds one `journalctl -o json` line.
func jl(fields map[string]any) string {
	b, _ := json.Marshal(fields)
	return string(b) + "\n"
}

func unitMsg(unit, msg string) string {
	return jl(map[string]any{"MESSAGE": msg, "_SYSTEMD_UNIT": unit, "__REALTIME_TIMESTAMP": "1700000000123456"})
}

func kernelMsg(msg string) string {
	return jl(map[string]any{"MESSAGE": msg, "_TRANSPORT": "kernel", "__REALTIME_TIMESTAMP": "1700000001000000"})
}

func systemdMsg(msg string) string {
	return jl(map[string]any{"MESSAGE": msg, "_SYSTEMD_UNIT": "init.scope", "SYSLOG_IDENTIFIER": "systemd",
		"UNIT": "earnapp.service", "__REALTIME_TIMESTAMP": "1700000002000000"})
}

func run(t *testing.T, in io.Reader) ([]Event, error) {
	t.Helper()
	out := make(chan Event, 50)
	err := Watch(context.Background(), in, out)
	close(out)
	var evs []Event
	for e := range out {
		evs = append(evs, e)
	}
	return evs, err
}

func kinds(evs []Event) string {
	var k []string
	for _, e := range evs {
		k = append(k, e.Kind)
	}
	return strings.Join(k, ",")
}

func TestJournalArgs(t *testing.T) {
	got := strings.Join(JournalArgs(), " ")
	want := "-f -n0 -o json --no-pager _TRANSPORT=kernel + _SYSTEMD_UNIT=NetworkManager.service + _SYSTEMD_UNIT=tailscaled.service + _SYSTEMD_UNIT=earnapp.service + UNIT=earnapp.service"
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestWatchEmitsEventsWithRealUnitsAndTimestamps(t *testing.T) {
	in := unitMsg("sshd.service", "nothing to see") +
		unitMsg("earnapp.service", "lookup api.earnapp.com: no such host") +
		kernelMsg("Out of memory: Killed process 812 (earnapp)") +
		systemdMsg("earnapp.service: Stopped")
	restartStopWindow = 0
	defer func() { restartStopWindow = 10 * time.Second }()
	evs, err := run(t, strings.NewReader(in))
	if err != nil {
		t.Fatal(err)
	}
	if kinds(evs) != "dns_fail,oom,earnapp_stop" {
		t.Fatalf("kinds %s", kinds(evs))
	}
	if evs[0].TS != 1700000000123 || evs[1].TS != 1700000001000 || evs[0].T != "event" || evs[0].Detail == "" {
		t.Fatalf("%+v", evs)
	}
}

func TestWatchRejectsLinesFromWrongUnits(t *testing.T) {
	in := unitMsg("NetworkManager.service", "lookup api.example.com: no such host") +
		unitMsg("tailscaled.service", "lookup controlplane.tailscale.com: no such host") +
		jl(map[string]any{"MESSAGE": "lookup api.earnapp.com: no such host", "SYSLOG_IDENTIFIER": "myscript"}) +
		unitMsg("earnapp.service", "Out of memory: Killed process 1 (x)")
	evs, err := run(t, strings.NewReader(in))
	if err != nil || len(evs) != 0 {
		t.Fatalf("%v %v", evs, err)
	}
}

func TestWatchMessageByteArray(t *testing.T) {
	var arr []int
	for _, b := range []byte("lookup api.earnapp.com: no such host") {
		arr = append(arr, int(b))
	}
	in := jl(map[string]any{"MESSAGE": arr, "_SYSTEMD_UNIT": "earnapp.service"})
	evs, _ := run(t, strings.NewReader(in))
	if kinds(evs) != "dns_fail" {
		t.Fatalf("%v", evs)
	}
}

func TestWatchSkipsGarbageAndOversizedLines(t *testing.T) {
	huge := `{"MESSAGE":"` + strings.Repeat("x", 1200*1024) + `","_SYSTEMD_UNIT":"earnapp.service"}` + "\n"
	in := "not json\n" + huge + unitMsg("earnapp.service", "lookup api.earnapp.com: no such host")
	evs, err := run(t, strings.NewReader(in))
	if err != nil {
		t.Fatal(err)
	}
	if kinds(evs) != "dns_fail" {
		t.Fatalf("%v", evs)
	}
}

func TestWatchReturnsReadError(t *testing.T) {
	boom := errors.New("boom")
	in := io.MultiReader(strings.NewReader(unitMsg("earnapp.service", "lookup a: no such host")), iotest.ErrReader(boom))
	evs, err := run(t, in)
	if !errors.Is(err, boom) || kinds(evs) != "dns_fail" {
		t.Fatalf("%v %v", evs, err)
	}
}

func TestWatchDebouncesSameKind(t *testing.T) {
	in := unitMsg("earnapp.service", "lookup a: no such host") + unitMsg("earnapp.service", "lookup b: no such host")
	evs, _ := run(t, strings.NewReader(in))
	if len(evs) != 1 {
		t.Fatalf("want 1 event, got %d", len(evs))
	}
}

func TestWatchRestartSuppressesStop(t *testing.T) {
	restartStopWindow = 200 * time.Millisecond
	defer func() { restartStopWindow = 10 * time.Second }()
	restart := systemdMsg("earnapp.service: Scheduled restart job, restart counter is at 1.")
	stop := systemdMsg("earnapp.service: Stopped")
	for name, in := range map[string]string{"restart then stop": restart + stop, "stop then restart": stop + restart} {
		evs, _ := run(t, strings.NewReader(in))
		if kinds(evs) != "earnapp_restart" {
			t.Errorf("%s: got %s", name, kinds(evs))
		}
	}
	evs, _ := run(t, strings.NewReader(stop))
	if kinds(evs) != "earnapp_stop" {
		t.Errorf("lone stop must still be reported, got %s", kinds(evs))
	}
}

func TestWatchLonePendingStopFlushedAfterWindow(t *testing.T) {
	restartStopWindow = 50 * time.Millisecond
	defer func() { restartStopWindow = 10 * time.Second }()
	pr, pw := io.Pipe()
	out := make(chan Event, 5)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Watch(ctx, pr, out)
	fmt.Fprint(pw, systemdMsg("earnapp.service: Stopped"))
	select {
	case e := <-out:
		if e.Kind != "earnapp_stop" {
			t.Fatal(e.Kind)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("pending stop never flushed")
	}
	pw.Close()
}

func TestWatchStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	out := make(chan Event, 1)
	Watch(ctx, bytes.NewBufferString(unitMsg("earnapp.service", "lookup a: no such host")), out)
	if len(out) != 0 {
		t.Fatal("event after cancel")
	}
}

func TestPollTransitions(t *testing.T) {
	states := []bool{true, true, false, false, true}
	i := 0
	probe := func(context.Context) bool {
		s := states[min(i, len(states)-1)]
		i++
		return s
	}
	out := make(chan Event, 10)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		PollTransitions(ctx, time.Millisecond, probe, "tailscale_down", "tailscale_up", out)
		close(done)
	}()
	var got []string
	for len(got) < 2 {
		select {
		case e := <-out:
			got = append(got, e.Kind)
		case <-time.After(2 * time.Second):
			t.Fatal("timeout")
		}
	}
	cancel()
	<-done
	if got[0] != "tailscale_down" || got[1] != "tailscale_up" {
		t.Fatalf("%v", got)
	}
}
