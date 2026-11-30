package exec

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	osexec "os/exec"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Request is the server's `cmd` frame (protocol.ts Cmd).
type Request struct {
	T        string  `json:"t"`
	ID       string  `json:"id"`
	Kind     string  `json:"kind"` // "preset" | "shell"
	Name     string  `json:"name,omitempty"`
	Script   string  `json:"script,omitempty"`
	TimeoutS float64 `json:"timeout_s"`
}

// CmdResult is the agent's `cmd_result` frame (protocol.ts CmdResult).
type CmdResult struct {
	T        string `json:"t"`
	ID       string `json:"id"`
	ExitCode int    `json:"exit_code"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	TimedOut bool   `json:"timed_out"`
}

const (
	// ExitTimeout is reported when the command was killed by its timeout (like coreutils timeout).
	ExitTimeout = 124
	// ExitNotRun is reported when the command could not be started or the request was invalid.
	ExitNotRun = 127
)

// agentPath makes sure the STB tools in /usr/local/{s,}bin are found (systemd's default PATH
// for services may lack them).
const agentPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

const truncMarker = "\n[... output dipotong]"

// truncateUTF8 cuts s to at most n bytes without splitting a UTF-8 sequence.
func truncateUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	if n <= 0 {
		return ""
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// capBuffer keeps at most max bytes (memory stays bounded however much the command prints).
type capBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	max       int
	truncated bool
}

func newCapBuffer(max int) *capBuffer { return &capBuffer{max: max} }

func (b *capBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	room := b.max - b.buf.Len()
	if len(p) > room {
		b.truncated = true
		if room > 0 {
			b.buf.Write(p[:room])
		}
	} else {
		b.buf.Write(p)
	}
	return len(p), nil // never fail the writer: the process keeps running, the rest is discarded
}

func (b *capBuffer) Truncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

// String returns the output, valid UTF-8 at the cut, marker included, at most max bytes.
func (b *capBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.buf.String()
	if !b.truncated {
		return s
	}
	s = trimPartialRune(s) // the byte cap may have split the last character
	if b.max <= len(truncMarker) {
		return truncateUTF8(s, b.max)
	}
	return truncateUTF8(s, b.max-len(truncMarker)) + truncMarker
}

func commandEnv(term string) []string {
	env := []string{}
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		switch k {
		case "PATH", "TOKEN", "SERVER_URL", "STATION", "TERM":
			continue // the agent's secrets never reach commands
		}
		env = append(env, kv)
	}
	env = append(env, "PATH="+agentPath, "TERM="+term)
	if os.Getenv("HOME") == "" {
		env = append(env, "HOME=/root")
	}
	return env
}

// RunShell runs script with `bash -lc` (stdin empty, so nothing can wait for input), kills the
// whole process group when timeoutS expires and keeps at most maxOut bytes per stream.
func RunShell(ctx context.Context, script string, timeoutS int, maxOut int) CmdResult {
	if timeoutS <= 0 {
		timeoutS = DefaultTimeoutS
	}
	if maxOut <= 0 || maxOut > MaxOutput {
		maxOut = MaxOutput
	}
	tctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutS)*time.Second)
	defer cancel()

	cmd := osexec.CommandContext(tctx, "bash", "-lc", script)
	cmd.Env = commandEnv("dumb")
	cmd.Dir = "/"
	stdout, stderr := newCapBuffer(maxOut), newCapBuffer(maxOut)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	setProcessGroup(cmd)
	cmd.Cancel = func() error { return killProcessGroup(cmd) }
	cmd.WaitDelay = 2 * time.Second // pipes held by escaped grandchildren cannot hang us

	err := cmd.Run()
	res := CmdResult{T: "cmd_result", Stdout: stdout.String(), Stderr: stderr.String()}
	switch {
	case errors.Is(tctx.Err(), context.DeadlineExceeded) && ctx.Err() == nil:
		res.TimedOut = true
		res.ExitCode = ExitTimeout
	case err == nil:
		res.ExitCode = 0
	default:
		var ee *osexec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() >= 0 {
			res.ExitCode = ee.ExitCode()
		} else if cmd.ProcessState != nil {
			res.ExitCode = -1 // killed by a signal (e.g. agent shutdown)
		} else {
			res.ExitCode = ExitNotRun
			res.Stderr = truncateUTF8(res.Stderr+"agent: cannot start bash: "+err.Error(), maxOut)
		}
	}
	return res
}

// RunPreset runs a preset by name with the preset's own timeout. timeoutS (the request's value)
// is ignored on purpose: the preset table is authoritative (see PresetDef).
func RunPreset(ctx context.Context, name string, timeoutS int) (CmdResult, error) {
	def, ok := lookupPreset(name)
	if !ok {
		return CmdResult{}, fmt.Errorf("unknown preset %q", name)
	}
	return (&Executor{}).runPreset(ctx, def), nil
}

func lookupPreset(name string) (PresetDef, bool) {
	def, ok := Presets[name]
	return def, ok && def.Script != ""
}

// Executor turns a `cmd` request into a `cmd_result`. Fields are injectable for tests; nil
// fields use the real implementations.
type Executor struct {
	Shell     func(ctx context.Context, script string, timeoutS, maxOut int) CmdResult
	Systemctl func(ctx context.Context, args ...string) error
	Sleep     func(ctx context.Context, d time.Duration)
	// UpdateCheck decides whether update_agent may run UpdateScriptPath (default checkUpdateScript).
	UpdateCheck func() (bool, string)
	// Detach starts argv without waiting for what it starts (default runDetached; tests inject a
	// recorder so the uninstall is never executed).
	Detach func(ctx context.Context, argv []string) error
	// Log reports failures that happen after the result was sent (default log.Printf).
	Log func(format string, args ...any)
}

// runDetached runs argv (systemd-run --no-block returns as soon as the unit is queued). It is
// deliberately not tied to ctx: the agent may be stopping, the removal must still be queued.
func runDetached(_ context.Context, argv []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := osexec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = commandEnv("dumb") // PATH for systemd-run; the agent's secrets stay out
	cmd.Dir = "/"
	return cmd.Run()
}

// runPreset runs def with its own timeout; an Update preset runs UpdateScriptPath only when the
// ownership/permission check passes, otherwise its instructions plus the reason.
func (e *Executor) runPreset(ctx context.Context, def PresetDef) CmdResult {
	if def.Update {
		check := e.UpdateCheck
		if check == nil {
			check = checkUpdateScript
		}
		ok, reason := check()
		if ok {
			return e.shell()(ctx, "exec "+UpdateScriptPath, def.TimeoutS, MaxOutput)
		}
		res := e.shell()(ctx, def.Script, def.TimeoutS, MaxOutput)
		res.Stdout = truncateUTF8("agent: "+reason+"\n"+res.Stdout, MaxOutput)
		return res
	}
	return e.shell()(ctx, def.Script, def.TimeoutS, MaxOutput)
}

// RebootDelay separates queuing the reboot preset's result from the actual reboot.
const RebootDelay = 3 * time.Second

func (e *Executor) shell() func(context.Context, string, int, int) CmdResult {
	if e.Shell != nil {
		return e.Shell
	}
	return RunShell
}

func errResult(id, msg string) CmdResult {
	return CmdResult{T: "cmd_result", ID: id, ExitCode: ExitNotRun, Stderr: "agent: " + msg}
}

// Handle runs r and passes the result to emit (which queues it). For a reboot preset the reboot
// happens only after emit returned and RebootDelay elapsed, so the result is sent first. The same
// holds for agent_uninstall (Uninstall), whose removal starts only when its precheck exited 0.
func (e *Executor) Handle(ctx context.Context, r Request, emit func(CmdResult)) {
	timeout := 0
	if r.TimeoutS >= 1 {
		timeout = int(min(r.TimeoutS, MaxShellTimeoutS))
	}
	var res CmdResult
	var reboot, uninstall bool
	switch r.Kind {
	case "preset":
		def, ok := lookupPreset(r.Name)
		if !ok {
			res = errResult(r.ID, fmt.Sprintf("unknown preset %q", truncateUTF8(r.Name, 64)))
			break
		}
		res = e.runPreset(ctx, def) // the request's timeout_s is ignored for presets
		reboot = def.Reboot
		uninstall = def.Uninstall && res.ExitCode == 0 && !res.TimedOut
	case "shell":
		if strings.TrimSpace(r.Script) == "" {
			res = errResult(r.ID, "empty script")
			break
		}
		res = e.shell()(ctx, r.Script, shellTimeout(timeout), MaxOutput)
	default:
		res = errResult(r.ID, fmt.Sprintf("unknown command kind %q", truncateUTF8(r.Kind, 32)))
	}
	res.T, res.ID = "cmd_result", r.ID
	emit(res)
	if !reboot && !uninstall {
		return
	}
	sleep := e.Sleep
	if sleep == nil {
		sleep = func(ctx context.Context, d time.Duration) {
			select {
			case <-ctx.Done():
			case <-time.After(d):
			}
		}
	}
	sleep(ctx, RebootDelay)
	if ctx.Err() != nil {
		return // agent shutting down: do not reboot / uninstall behind its back
	}
	if uninstall {
		detach := e.Detach
		if detach == nil {
			detach = runDetached
		}
		if err := detach(ctx, UninstallArgv()); err != nil {
			logf := e.Log
			if logf == nil {
				logf = log.Printf
			}
			logf("exec: agent_uninstall: could not start the removal unit: %v", err)
		}
		return
	}
	systemctl := e.Systemctl
	if systemctl == nil {
		systemctl = func(ctx context.Context, args ...string) error {
			return osexec.CommandContext(ctx, "systemctl", args...).Run()
		}
	}
	_ = systemctl(ctx, "reboot")
}

// trimPartialRune drops an incomplete UTF-8 sequence at the end of s.
func trimPartialRune(s string) string {
	if r, size := utf8.DecodeLastRuneInString(s); r != utf8.RuneError || size != 1 {
		return s
	}
	for i := len(s) - 1; i >= 0 && len(s)-i <= utf8.UTFMax; i-- {
		if utf8.RuneStart(s[i]) {
			if !utf8.FullRuneInString(s[i:]) {
				return s[:i]
			}
			break
		}
	}
	return s
}
