package exec

import (
	"context"
	"errors"
	"fmt"
	"os"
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
	// Update 2: delete station
	"agent_uninstall",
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
	timeouts := map[string]int{"wifi_qc": 120, "wifiid_renew_ip": 300, "update_agent": 120, "status": 60, "bk_switch": 150, "wifiid_login": 200, "agent_uninstall": 30}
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

// Shell scripts honour the request's timeout, clamped to 1..3600 s (<= 0 means the default).
func TestShellTimeout(t *testing.T) {
	cases := []struct{ req, want int }{
		{30, 30}, {10, 10}, {1, 1}, {3600, 3600}, {99999, MaxShellTimeoutS}, {0, DefaultTimeoutS}, {-5, DefaultTimeoutS},
	}
	for _, c := range cases {
		if got := shellTimeout(c.req); got != c.want {
			t.Errorf("shellTimeout(%d)=%d want %d", c.req, got, c.want)
		}
	}
}

// Presets: the preset's own timeout is authoritative; the request's timeout_s is ignored
// (the server always sends 30; killing wifiid-stb --renew-ip mid-run skips its cleanup).
func TestPresetIgnoresRequestTimeout(t *testing.T) {
	var got []int
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			got = append(got, timeoutS)
			return CmdResult{}
		},
		Systemctl: func(ctx context.Context, args ...string) error { return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	for _, req := range []float64{30, 5, 0, 9999} {
		e.Handle(context.Background(), Request{ID: "r", Kind: "preset", Name: "wifiid_renew_ip", TimeoutS: req}, func(CmdResult) {})
		e.Handle(context.Background(), Request{ID: "q", Kind: "preset", Name: "wifi_qc", TimeoutS: req}, func(CmdResult) {})
	}
	for i, v := range got {
		want := 300
		if i%2 == 1 {
			want = 120
		}
		if v != want {
			t.Fatalf("preset timeouts %v (request value must be ignored)", got)
		}
	}
}

func TestShellHonoursSmallerRequestTimeout(t *testing.T) {
	var got int
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			got = timeoutS
			return CmdResult{}
		},
		Systemctl: func(ctx context.Context, args ...string) error { return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	e.Handle(context.Background(), Request{ID: "s", Kind: "shell", Script: "id", TimeoutS: 10}, func(CmdResult) {})
	if got != 10 {
		t.Fatalf("shell timeout %d, want 10", got)
	}
}

func TestUpdateScriptDecision(t *testing.T) {
	root := func(mode os.FileMode) *statInfo { return &statInfo{Mode: mode, UID: 0} }
	cases := []struct {
		name      string
		dir, file *statInfo
		ok        bool
		reason    string
	}{
		{"ok", root(os.ModeDir | 0o700), root(0o700), true, ""},
		{"ok 755", root(os.ModeDir | 0o755), root(0o755), true, ""},
		{"missing", root(os.ModeDir | 0o700), nil, false, "tidak ada"},
		{"symlink", root(os.ModeDir | 0o700), root(os.ModeSymlink | 0o777), false, "bukan berkas biasa"},
		{"not executable", root(os.ModeDir | 0o700), root(0o600), false, "tidak dapat dieksekusi"},
		{"not root", root(os.ModeDir | 0o700), &statInfo{Mode: 0o700, UID: 1000}, false, "bukan milik root"},
		{"group writable", root(os.ModeDir | 0o700), root(0o770), false, "dapat ditulis"},
		{"world writable", root(os.ModeDir | 0o700), root(0o707), false, "dapat ditulis"},
		{"dir not root", &statInfo{Mode: os.ModeDir | 0o700, UID: 1000}, root(0o700), false, "/etc/earnapp-agent"},
		{"dir writable", root(os.ModeDir | 0o777), root(0o700), false, "/etc/earnapp-agent"},
		{"dir missing", nil, nil, false, "tidak ada"},
	}
	for _, c := range cases {
		ok, reason := updateDecision(c.dir, c.file)
		if ok != c.ok || (c.reason != "" && !strings.Contains(reason, c.reason)) {
			t.Errorf("%s: ok=%v reason=%q", c.name, ok, reason)
		}
	}
}

func TestUpdateAgentRunsScriptOnlyWhenAllowed(t *testing.T) {
	var scripts []string
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			scripts = append(scripts, script)
			return CmdResult{Stdout: "out\n"}
		},
		Systemctl: func(ctx context.Context, args ...string) error { return nil },
		Sleep:     func(ctx context.Context, d time.Duration) {},
	}
	e.UpdateCheck = func() (bool, string) { return false, "update.sh bukan milik root" }
	var res CmdResult
	e.Handle(context.Background(), Request{ID: "u", Kind: "preset", Name: "update_agent"}, func(r CmdResult) { res = r })
	if len(scripts) != 1 || scripts[0] != Presets["update_agent"].Script || !strings.Contains(res.Stdout, "bukan milik root") {
		t.Fatalf("refused: scripts=%q res=%+v", scripts, res)
	}
	scripts = nil
	e.UpdateCheck = func() (bool, string) { return true, "" }
	e.Handle(context.Background(), Request{ID: "u", Kind: "preset", Name: "update_agent"}, func(r CmdResult) { res = r })
	if len(scripts) != 1 || scripts[0] != "exec "+UpdateScriptPath {
		t.Fatalf("allowed: scripts=%q", scripts)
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

// agent_uninstall: the preset itself only prints; the removal runs AFTER the result was queued,
// in a detached transient systemd unit (it stops this very agent).
func TestAgentUninstallPresetFlagged(t *testing.T) {
	d := Presets["agent_uninstall"]
	if !d.Uninstall || d.Reboot || d.Update || d.TimeoutS != 30 {
		t.Fatalf("agent_uninstall def %+v", d)
	}
	for _, bad := range []string{"rm ", "systemctl", "systemd-run --"} {
		if strings.Contains(d.Script, bad) {
			t.Errorf("agent_uninstall script must not remove anything itself (%q): %q", bad, d.Script)
		}
	}
}

func TestUninstallScriptRemovesOnlyTheAgent(t *testing.T) {
	s := UninstallScript
	for _, want := range []string{
		"systemctl disable --now earnapp-agent.service",
		"/usr/local/bin/earnapp-agent",
		"/etc/earnapp-agent.env",
		"/etc/earnapp-agent",
		"/var/lib/earnapp-agent",
		"/etc/systemd/system/earnapp-agent.service",
		"systemctl daemon-reload",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("uninstall script lacks %q:\n%s", want, s)
		}
	}
	// EarnApp itself is never touched: every "earnapp" in the script is "earnapp-agent".
	if n, m := strings.Count(s, "earnapp"), strings.Count(s, "earnapp-agent"); n != m {
		t.Errorf("uninstall script mentions earnapp other than earnapp-agent (%d vs %d):\n%s", n, m, s)
	}
	// No globbing, variables or relative paths in rm targets: every rm argument is one of the fixed paths.
	allowed := map[string]bool{"-f": true, "-rf": true, "--": true, "/usr/local/bin/earnapp-agent": true, "/etc/earnapp-agent.env": true,
		"/etc/systemd/system/earnapp-agent.service": true, "/etc/earnapp-agent": true, "/var/lib/earnapp-agent": true}
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 || f[0] != "rm" {
			continue
		}
		for _, a := range f[1:] {
			if !allowed[a] {
				t.Errorf("rm argument %q not in the fixed list: %q", a, line)
			}
		}
	}
}

func TestUninstallArgvIsDetachedTransientUnit(t *testing.T) {
	argv := UninstallArgv()
	want := []string{"systemd-run", "--no-block", "--collect", "--quiet", "--unit=earnapp-agent-uninstall", "--description=Remove earnapp-agent (EarnApp Management)", "/bin/sh", "-c", UninstallScript}
	if strings.Join(argv, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("argv\n got %q\nwant %q", argv, want)
	}
}

func TestHandleUninstallQueuesResultThenDetaches(t *testing.T) {
	var order []string
	var gotArgv []string
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			order = append(order, "run")
			return CmdResult{ExitCode: 0, Stdout: "bye\n"}
		},
		Systemctl: func(ctx context.Context, args ...string) error { order = append(order, "systemctl"); return nil },
		Sleep:     func(ctx context.Context, d time.Duration) { order = append(order, "sleep "+d.String()) },
		Detach: func(ctx context.Context, argv []string) error {
			order = append(order, "detach")
			gotArgv = argv
			return nil
		},
	}
	e.Handle(context.Background(), Request{ID: "u1", Kind: "preset", Name: "agent_uninstall", TimeoutS: 30}, func(r CmdResult) {
		if r.ID != "u1" || r.ExitCode != 0 {
			t.Errorf("bad result %+v", r)
		}
		order = append(order, "queued")
	})
	if got := strings.Join(order, "|"); got != "run|queued|sleep 3s|detach" {
		t.Fatalf("order = %s", got)
	}
	if strings.Join(gotArgv, "\x00") != strings.Join(UninstallArgv(), "\x00") {
		t.Fatalf("argv %q", gotArgv)
	}
}

func TestHandleUninstallLogsDetachError(t *testing.T) {
	var logged []string
	e := &Executor{
		Shell:  func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult { return CmdResult{} },
		Sleep:  func(ctx context.Context, d time.Duration) {},
		Detach: func(ctx context.Context, argv []string) error { return errors.New("unit exists") },
		Log:    func(format string, args ...any) { logged = append(logged, fmt.Sprintf(format, args...)) },
	}
	e.Handle(context.Background(), Request{ID: "u", Kind: "preset", Name: "agent_uninstall"}, func(CmdResult) {})
	if len(logged) != 1 || !strings.Contains(logged[0], "unit exists") || !strings.Contains(logged[0], "agent_uninstall") {
		t.Fatalf("logged %q", logged)
	}
}

func TestHandleUninstallSkippedOnFailureOrShutdown(t *testing.T) {
	detached := false
	e := &Executor{
		Shell: func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
			return CmdResult{ExitCode: 1}
		},
		Sleep:  func(ctx context.Context, d time.Duration) {},
		Detach: func(ctx context.Context, argv []string) error { detached = true; return nil },
	}
	e.Handle(context.Background(), Request{ID: "u", Kind: "preset", Name: "agent_uninstall"}, func(CmdResult) {})
	if detached {
		t.Fatal("a failed precheck must not uninstall")
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.Shell = func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult {
		return CmdResult{ExitCode: 0}
	}
	e.Sleep = func(ctx context.Context, d time.Duration) { cancel() }
	e.Handle(ctx, Request{ID: "u", Kind: "preset", Name: "agent_uninstall"}, func(CmdResult) {})
	if detached {
		t.Fatal("agent shutting down during the delay: must not uninstall")
	}
	// Other presets never detach.
	e.Sleep = func(ctx context.Context, d time.Duration) {}
	e.Handle(context.Background(), Request{ID: "s", Kind: "preset", Name: "status"}, func(CmdResult) {})
	if detached {
		t.Fatal("status must not uninstall")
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
