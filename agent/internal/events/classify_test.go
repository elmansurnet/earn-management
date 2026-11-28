package events

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"
)

func TestClassifyLogLine(t *testing.T) {
	cases := []struct {
		unit, line, kind string
	}{
		{"", "lookup api.earnapp.com: no such host", "dns_fail"},
		{"earnapp", "dial tcp: lookup client.earnapp.com on 1.1.1.1:53: server misbehaving", "dns_fail"},
		{"earnapp", "Temporary failure in name resolution", "dns_fail"},
		{"", "Out of memory: Killed process 812 (earnapp) total-vm:123kB", "oom"},
		{"kernel", "oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null)", "oom"},
		{"", "earnapp.service: Stopped", "earnapp_stop"},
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
		{"", "random chatter 12345"},
		{"", ""},
		{"earnapp", "uploaded 12 bytes"},
		// other units must never be classified through another unit's patterns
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
		{"", "connected to server"},
		{"systemd", "other.service: Stopped"},
	}
	for _, c := range cases {
		if k, ok := ClassifyLogLine(c.unit, c.line); ok {
			t.Errorf("%q/%q: unexpectedly classified as %q", c.unit, c.line, k)
		}
	}
}

func TestWatchEmitsEvents(t *testing.T) {
	in := strings.Join([]string{
		"nothing to see",
		"lookup api.earnapp.com: no such host",
		"Out of memory: Killed process 812 (earnapp)",
		"earnapp.service: Stopped",
	}, "\n") + "\n"
	out := make(chan Event, 10)
	before := time.Now().UnixMilli()
	Watch(context.Background(), bytes.NewBufferString(in), out)
	after := time.Now().UnixMilli()
	close(out)
	var kinds []string
	for e := range out {
		if e.T != "event" || e.TS < before || e.TS > after || e.Detail == "" {
			t.Fatalf("bad event %+v", e)
		}
		kinds = append(kinds, e.Kind)
	}
	if strings.Join(kinds, ",") != "dns_fail,oom,earnapp_stop" {
		t.Fatalf("kinds %v", kinds)
	}
}

func TestWatchDebouncesSameKind(t *testing.T) {
	in := "lookup a: no such host\nlookup b: no such host\n"
	out := make(chan Event, 10)
	Watch(context.Background(), bytes.NewBufferString(in), out)
	close(out)
	n := 0
	for range out {
		n++
	}
	if n != 1 {
		t.Fatalf("want 1 event, got %d", n)
	}
}

func TestWatchStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	out := make(chan Event, 1)
	Watch(ctx, bytes.NewBufferString("lookup a: no such host\n"), out)
	if len(out) != 0 {
		t.Fatal("event after cancel")
	}
}

func TestPollTransitions(t *testing.T) {
	states := []bool{true, true, false, false, true}
	i := 0
	probe := func(context.Context) bool { s := states[i]; i++; return s }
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
