package exec

import (
	"context"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

var wantPresets = []string{
	// original six
	"restart_earnapp", "reboot", "status", "earnapp_log", "update_agent", "restart_tailscale",
	// addendum "Daftar preset baru"
	"earnapp_status",
	"wifiid_status", "wifiid_login", "wifiid_resume", "wifiid_renew_ip", "wifiid_service_restart",
	"wifiid_vouchers", "wifiid_check_vouchers",
	"bk_diag", "bk_primary", "bk_switch",
	"net_check", "wifi_qc", "tailscale_status",
}

func TestPresetKeysExact(t *testing.T) {
	var got []string
	for k, d := range Presets {
		got = append(got, k)
		if strings.TrimSpace(d.Script) == "" {
			t.Errorf("preset %s has an empty script", k)
		}
		if d.TimeoutS <= 0 {
			t.Errorf("preset %s has no timeout", k)
		}
	}
	want := append([]string(nil), wantPresets...)
	sort.Strings(got)
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("preset keys\n got %v\nwant %v", got, want)
	}
}

func TestPresetCommands(t *testing.T) {
	want := map[string]string{
		"earnapp_status":        "earnapp status",
		"earnapp_log":           "journalctl -u earnapp -n 200 --no-pager",
		"wifiid_status":         "wifiid-stb --status",
		"wifiid_login":          "wifiid-stb --login",
		"wifiid_resume":         "wifiid-stb --resume",
		"wifiid_renew_ip":       "wifiid-stb --renew-ip 3",
		"wifiid_vouchers":       "wifiid-stb --voucher-list",
		"wifiid_check_vouchers": "wifiid-stb --check-vouchers",
		"bk_diag":               "wifiid-stb --bk-diag",
		"bk_primary":            "wifiid-stb --bk-primary",
		"bk_switch":             "wifiid-stb --bk-switch 10",
		"net_check":             "stb-net-setup check",
		"wifi_qc":               "wifi-qc",
		"tailscale_status":      "tailscale status --self=true --peers=false",
	}
	for k, cmd := range want {
		if !strings.Contains(Presets[k].Script, cmd) {
			t.Errorf("preset %s = %q, want it to run %q", k, Presets[k].Script, cmd)
		}
	}
	if !strings.Contains(Presets["wifiid_service_restart"].Script, `wifiid-stb@$(cat /etc/wifiid-stb/active_profile 2>/dev/null || echo default).service`) {
		t.Errorf("wifiid_service_restart = %q", Presets["wifiid_service_restart"].Script)
	}
	for _, part := range []string{"uptime", "/proc/loadavg", "thermal", "df -h /", "free -m"} {
		if !strings.Contains(Presets["status"].Script, part) {
			t.Errorf("status preset lacks %q", part)
		}
	}
	if !strings.Contains(Presets["update_agent"].Script, "/etc/earnapp-agent/update.sh") {
		t.Errorf("update_agent must only run /etc/earnapp-agent/update.sh")
	}
	for _, bad := range []string{"curl", "wget", "http://", "https://"} {
		if strings.Contains(Presets["update_agent"].Script, bad) {
			t.Errorf("update_agent must never download (%q)", bad)
		}
	}
	if !Presets["reboot"].Reboot || strings.Contains(Presets["reboot"].Script, "systemctl reboot") {
		t.Errorf("reboot must be flagged Reboot and not reboot inside its script (result first)")
	}
	timeouts := map[string]int{"wifi_qc": 120, "wifiid_renew_ip": 300, "update_agent": 120, "status": 60, "bk_switch": 60}
	for k, s := range timeouts {
		if Presets[k].TimeoutS != s {
			t.Errorf("preset %s timeout %d, want %d", k, Presets[k].TimeoutS, s)
		}
	}
}

// No preset may start an interactive program or a network-changing stb-net-setup mode.
func TestNoInteractiveOrDangerousPreset(t *testing.T) {
	bareWifiid := regexp.MustCompile(`wifiid-stb(\s*$|\s*[;&|)\n]|\s+[^-\s])`)
	danger := regexp.MustCompile(`stb-net-setup\s+(migrate|identity|rollback)`)
	for k, d := range Presets {
		s := d.Script
		if bareWifiid.MatchString(s) {
			t.Errorf("preset %s calls wifiid-stb without an option (interactive menu): %q", k, s)
		}
		if strings.Contains(s, "--configure") || danger.MatchString(s) {
			t.Errorf("preset %s is interactive or changes the network: %q", k, s)
		}
		if strings.Contains(s, "stb-net-setup") && !strings.Contains(s, "stb-net-setup check") {
			t.Errorf("preset %s: only `stb-net-setup check` is allowed: %q", k, s)
		}
	}
	// the matcher itself works
	for _, s := range []string{"wifiid-stb", "wifiid-stb; ls", "wifiid-stb x", "x && wifiid-stb\n"} {
		if !bareWifiid.MatchString(s) {
			t.Errorf("matcher misses %q", s)
		}
	}
}

func TestRunPresetUnknown(t *testing.T) {
	if _, err := RunPreset(context.Background(), "nope", 10); err == nil {
		t.Fatal("unknown preset must be an error")
	}
	if _, err := RunPreset(context.Background(), "toString", 10); err == nil {
		t.Fatal("unknown preset must be an error")
	}
}

func TestEffectiveTimeout(t *testing.T) {
	cases := []struct{ req, max, want int }{
		{30, 120, 30}, {300, 120, 120}, {0, 60, 60}, {-5, 60, 60},
	}
	for _, c := range cases {
		if got := effectiveTimeout(c.req, c.max); got != c.want {
			t.Errorf("effectiveTimeout(%d,%d)=%d want %d", c.req, c.max, got, c.want)
		}
	}
}

func TestCapBufferTruncatesAtRuneBoundary(t *testing.T) {
	b := newCapBuffer(10)
	// "ééééé" = 10 bytes, then more: the cut must not split a rune and must stay <= 10 bytes.
	b.Write([]byte("aé"))         // 3 bytes
	b.Write([]byte("éééééééééé")) // 20 bytes
	s := b.String()
	if len(s) > 10 {
		t.Fatalf("len %d > cap", len(s))
	}
	if !utf8.ValidString(s) {
		t.Fatalf("cut inside a rune: %q", s)
	}
	if !b.Truncated() {
		t.Fatal("must report truncation")
	}
	small := newCapBuffer(100)
	small.Write([]byte("hi\n"))
	if small.String() != "hi\n" || small.Truncated() {
		t.Fatalf("small output altered: %q", small.String())
	}
}

func TestCapBufferMarkerFitsInCap(t *testing.T) {
	b := newCapBuffer(64)
	b.Write([]byte(strings.Repeat("€", 100))) // 300 bytes
	s := b.String()
	if len(s) > 64 || !utf8.ValidString(s) || !strings.HasSuffix(s, truncMarker) {
		t.Fatalf("bad truncated output (len %d): %q", len(s), s)
	}
}

func TestTruncateUTF8(t *testing.T) {
	s := "ab€" // 5 bytes, € = 3
	for n, want := range map[int]string{5: "ab€", 4: "ab", 3: "ab", 2: "ab", 1: "a", 0: ""} {
		if got := truncateUTF8(s, n); got != want {
			t.Errorf("truncateUTF8(%q,%d)=%q want %q", s, n, got, want)
		}
	}
}

func TestHandleRebootQueuesResultBeforeReboot(t *testing.T) {
	var order []string
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			order = append(order, "run")
			return CmdResult{Stdout: "rebooting\n"}
		},
		Systemctl: func(ctx context.Context, args ...string) error {
			order = append(order, "systemctl "+strings.Join(args, " "))
			return nil
		},
		Sleep: func(ctx context.Context, d time.Duration) {
			order = append(order, "sleep "+d.String())
		},
	}
	e.Handle(context.Background(), Request{T: "cmd", ID: "c1", Kind: "preset", Name: "reboot", TimeoutS: 30}, func(r CmdResult) {
		if r.ID != "c1" || r.T != "cmd_result" {
			t.Errorf("bad result %+v", r)
		}
		order = append(order, "queued")
	})
	got := strings.Join(order, "|")
	if got != "run|queued|sleep 3s|systemctl reboot" {
		t.Fatalf("order = %s", got)
	}
}

func TestHandleNonRebootPresetDoesNotReboot(t *testing.T) {
	rebooted := false
	var gotScript string
	var gotTimeout int
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			gotScript, gotTimeout = script, timeoutS
			return CmdResult{ExitCode: 0}
		},
		Systemctl: func(ctx context.Context, args ...string) error { rebooted = true; return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	var res CmdResult
	e.Handle(context.Background(), Request{ID: "x", Kind: "preset", Name: "wifi_qc", TimeoutS: 500}, func(r CmdResult) { res = r })
	if rebooted || gotScript != Presets["wifi_qc"].Script || gotTimeout != 120 || res.ID != "x" {
		t.Fatalf("rebooted=%v script=%q timeout=%d res=%+v", rebooted, gotScript, gotTimeout, res)
	}
}

func TestHandleUnknownPresetAndKind(t *testing.T) {
	ran := false
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			ran = true
			return CmdResult{}
		},
		Systemctl: func(ctx context.Context, args ...string) error { return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	for _, r := range []Request{
		{ID: "a", Kind: "preset", Name: "rm -rf /"},
		{ID: "b", Kind: "preset", Name: "constructor"},
		{ID: "c", Kind: "weird", Script: "id"},
		{ID: "d", Kind: "shell", Script: "  "},
	} {
		var res CmdResult
		e.Handle(context.Background(), r, func(x CmdResult) { res = x })
		if res.ID != r.ID || res.ExitCode == 0 || res.Stderr == "" {
			t.Errorf("%+v -> %+v, want an error result", r, res)
		}
	}
	if ran {
		t.Fatal("nothing must run for invalid requests")
	}
}

func TestHandleShellPassesScriptAndCaps(t *testing.T) {
	var gotScript string
	var gotTimeout, gotMax int
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			gotScript, gotTimeout, gotMax = script, timeoutS, maxOut
			return CmdResult{}
		},
		Systemctl: func(ctx context.Context, args ...string) error { return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	e.Handle(context.Background(), Request{ID: "s", Kind: "shell", Script: "uname -a", TimeoutS: 99999}, func(CmdResult) {})
	if gotScript != "uname -a" || gotTimeout != MaxShellTimeoutS || gotMax != MaxOutput {
		t.Fatalf("script=%q timeout=%d max=%d", gotScript, gotTimeout, gotMax)
	}
	e.Handle(context.Background(), Request{ID: "s", Kind: "shell", Script: "id", TimeoutS: 0}, func(CmdResult) {})
	if gotTimeout != DefaultTimeoutS {
		t.Fatalf("default timeout %d", gotTimeout)
	}
}

func TestPTYManagerLimitsAndUnknown(t *testing.T) {
	m := NewPTYManager()
	defer m.CloseAll()
	// operations on unknown sessions are harmless no-ops
	m.Write("nope", []byte("x"))
	m.Resize("nope", 80, 24)
	m.Close("nope")
	if err := m.Open("", 80, 24, func([]byte) {}); err == nil {
		t.Fatal("empty sid must be rejected")
	}
	if err := m.Open(strings.Repeat("a", 200), 80, 24, func([]byte) {}); err == nil {
		t.Fatal("oversized sid must be rejected")
	}
}
