//go:build fakecollect

// Integration-test build (go build -tags fakecollect): deterministic fakes instead of the STB.
// NEVER shipped: the release build (no tag) compiles host_real.go instead and contains none of
// this (agent/build.sh and TestFakeCodeOnlyInTaggedFiles check it).
//
// Environment switches (read once at start):
//
//	FAKE_PUBLIC_IP        public_ip of every sample (default 203.0.113.7)
//	FAKE_LOCAL_IP         local_ip (default 192.168.1.50)
//	FAKE_LINK_JSON        `link` object of every sample (server protocol.ts Link JSON)
//	FAKE_EVENTS_FILE      file tailed as `journalctl -o json` output (one JSON entry per line)
//	FAKE_EARNAPP_UUID     what `earnapp showid` returns (unset: no id)
//	FAKE_SAMPLE_EVERY_MS  sample interval (default 15 s)
//	FAKE_BACKOFF_MS       caps every reconnect back-off (incl. the 30 s after close 4401)
//	FAKE_STDIN_STOP=1     a clean shutdown when stdin reaches EOF (Windows has no SIGTERM)
//
// The dangerous presets (restart_earnapp, reboot, restart_tailscale, update_agent, agent_uninstall) and status /
// wifi_qc are replaced by harmless scripts so a test machine is never touched.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"strconv"
	"time"

	"earnapp-agent/internal/collect"
	"earnapp-agent/internal/events"
	"earnapp-agent/internal/exec"
)

func init() {
	safe := func(name, script string) {
		def := exec.Presets[name]
		def.Script, def.Reboot, def.Update, def.Uninstall = script, false, false, false
		exec.Presets[name] = def // TimeoutS is kept: it must stay equal to the server's table
	}
	safe("restart_earnapp", `echo "fake restart_earnapp ok"`)
	safe("reboot", `echo "fake reboot (not rebooting)"`)
	safe("restart_tailscale", `echo "fake restart_tailscale ok"`)
	safe("update_agent", `echo "fake update_agent (nothing updated)"`)
	safe("agent_uninstall", `echo "fake agent_uninstall (nothing removed)"`)
	safe("status", `echo "== fake status"; echo "uptime ok"`)
	safe("wifi_qc", `sleep 2; echo done`)
}

func envMs(name string) time.Duration {
	v := os.Getenv(name)
	if v == "" {
		return 0
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		log.Fatalf("fake: %s must be a positive integer (ms)", name)
	}
	return time.Duration(n) * time.Millisecond
}

func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func newHost(ctx context.Context, stop context.CancelFunc) host {
	log.Printf("earnapp-agent: FAKE COLLECTOR BUILD (tests only)")
	start := time.Now()
	publicIP := envOr("FAKE_PUBLIC_IP", "203.0.113.7")
	localIP := envOr("FAKE_LOCAL_IP", "192.168.1.50")
	var lk *collect.LinkInfo
	if v := os.Getenv("FAKE_LINK_JSON"); v != "" {
		lk = new(collect.LinkInfo)
		if err := json.Unmarshal([]byte(v), lk); err != nil {
			log.Fatalf("fake: FAKE_LINK_JSON: %v", err)
		}
	}
	if os.Getenv("FAKE_STDIN_STOP") == "1" {
		go func() {
			io.Copy(io.Discard, os.Stdin)
			stop()
		}()
	}
	h := host{
		sample: func(ctx context.Context) any {
			up := int64(time.Since(start).Seconds()) + 1000
			temp := 48.0
			ip := publicIP
			return collect.Sample{T: "sample", TS: time.Now().UnixMilli(), CPUPct: 12, TempC: &temp, UptimeS: up,
				LocalIP: localIP, PublicIP: &ip, EarnappActive: true, EarnappSinceS: &up, Link: lk}
		},
		journal:      fakeJournal(os.Getenv("FAKE_EVENTS_FILE")),
		defaultRoute: func(context.Context) bool { return true },
		tailscaleUp:  func(context.Context) bool { return true },
		showID: func(context.Context) *string {
			if id := os.Getenv("FAKE_EARNAPP_UUID"); id != "" {
				return &id
			}
			return nil
		},
		sampleEvery: envMs("FAKE_SAMPLE_EVERY_MS"),
	}
	if max := envMs("FAKE_BACKOFF_MS"); max > 0 {
		h.sleep = func(ctx context.Context, d time.Duration) error {
			t := time.NewTimer(min(d, max))
			defer t.Stop()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-t.C:
				return nil
			}
		}
	}
	return h
}

// fakeJournal feeds the lines appended to path (journalctl -o json format) to the real
// events.Watch classifier, like `journalctl -f` would.
func fakeJournal(path string) func(ctx context.Context, out chan<- events.Event) {
	return func(ctx context.Context, out chan<- events.Event) {
		if path == "" {
			<-ctx.Done()
			return
		}
		if err := events.Watch(ctx, &tail{ctx: ctx, path: path}, out); err != nil && ctx.Err() == nil {
			log.Printf("fake journal: %v", err)
		}
	}
}

// tail reads a growing file (created if missing), polling for new data, until ctx is done.
type tail struct {
	ctx  context.Context
	path string
	f    *os.File
}

func (t *tail) Read(p []byte) (int, error) {
	for {
		if t.f == nil {
			f, err := os.OpenFile(t.path, os.O_RDONLY|os.O_CREATE, 0o600)
			if err != nil {
				return 0, err
			}
			t.f = f
		}
		n, err := t.f.Read(p)
		if n > 0 {
			return n, nil
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return 0, err
		}
		select {
		case <-t.ctx.Done():
			t.f.Close()
			return 0, io.EOF
		case <-time.After(100 * time.Millisecond):
		}
	}
}
