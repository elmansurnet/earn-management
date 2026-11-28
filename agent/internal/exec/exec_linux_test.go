//go:build linux

package exec

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestRunShellExitCodeAndStdout(t *testing.T) {
	r := RunShell(context.Background(), "echo hi; echo err >&2; exit 3", 10, MaxOutput)
	if r.Stdout != "hi\n" || r.Stderr != "err\n" || r.ExitCode != 3 || r.TimedOut {
		t.Fatalf("got %+v", r)
	}
}

func TestRunShellTimeoutKillsGroup(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pid")
	start := time.Now()
	// a background grandchild in the same process group must die too
	r := RunShell(context.Background(), "sleep 30 & echo $! > "+pidFile+"; sleep 5", 1, MaxOutput)
	if el := time.Since(start); el >= 3*time.Second {
		t.Fatalf("timeout took %v", el)
	}
	if !r.TimedOut {
		t.Fatalf("want TimedOut, got %+v", r)
	}
	b, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	time.Sleep(200 * time.Millisecond)
	if err := syscall.Kill(pid, 0); err == nil {
		syscall.Kill(pid, syscall.SIGKILL)
		t.Fatalf("grandchild %d survived the timeout", pid)
	}
}

func TestRunShellTruncatesOutput(t *testing.T) {
	r := RunShell(context.Background(), "yes", 1, 65536)
	if len(r.Stdout) > 65536 || len(r.Stdout) < 60000 {
		t.Fatalf("stdout len %d", len(r.Stdout))
	}
}

func TestRunShellNoStdin(t *testing.T) {
	r := RunShell(context.Background(), "read x; echo rc=$?", 5, MaxOutput)
	if r.TimedOut || !strings.Contains(r.Stdout, "rc=1") {
		t.Fatalf("stdin must be empty (no interactive wait): %+v", r)
	}
}

func TestRunShellPath(t *testing.T) {
	r := RunShell(context.Background(), "echo $PATH", 5, MaxOutput)
	if !strings.Contains(r.Stdout, "/usr/local/sbin") || !strings.Contains(r.Stdout, "/usr/local/bin") {
		t.Fatalf("PATH = %q", r.Stdout)
	}
}

type sink struct {
	mu  sync.Mutex
	buf bytes.Buffer
	eof chan struct{}
	one sync.Once
}

func (s *sink) out(b []byte) {
	if b == nil {
		s.one.Do(func() { close(s.eof) })
		return
	}
	s.mu.Lock()
	s.buf.Write(b)
	s.mu.Unlock()
}

func (s *sink) has(sub string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Contains(s.buf.String(), sub)
}

func waitFor(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestPTYEchoAndClose(t *testing.T) {
	m := NewPTYManager()
	m.Shell = []string{"/bin/sh"}
	defer m.CloseAll()
	s := &sink{eof: make(chan struct{})}
	if err := m.Open("s1", 80, 24, s.out); err != nil {
		t.Fatal(err)
	}
	m.Resize("s1", 100, 30)
	m.Write("s1", []byte("echo o''k; stty size\n"))
	waitFor(t, func() bool { return s.has("ok") }, "ok")
	waitFor(t, func() bool { return s.has("30 100") }, "resized")
	m.Close("s1")
	select {
	case <-s.eof:
	case <-time.After(5 * time.Second):
		t.Fatal("closing must end the session (out(nil))")
	}
	if m.Count() != 0 {
		t.Fatalf("sessions left: %d", m.Count())
	}
}

func TestPTYExitEndsSession(t *testing.T) {
	m := NewPTYManager()
	m.Shell = []string{"/bin/sh"}
	defer m.CloseAll()
	s := &sink{eof: make(chan struct{})}
	if err := m.Open("s1", 80, 24, s.out); err != nil {
		t.Fatal(err)
	}
	m.Write("s1", []byte("exit\n"))
	select {
	case <-s.eof:
	case <-time.After(5 * time.Second):
		t.Fatal("exit must end the session")
	}
	waitFor(t, func() bool { return m.Count() == 0 }, "session removed")
}

func TestPTYMaxSessionsAndIdle(t *testing.T) {
	m := NewPTYManager()
	m.Shell = []string{"/bin/sh"}
	m.IdleTimeout = 300 * time.Millisecond
	defer m.CloseAll()
	sinks := []*sink{}
	for i := 0; i < MaxPTYSessions; i++ {
		s := &sink{eof: make(chan struct{})}
		sinks = append(sinks, s)
		if err := m.Open("s"+strconv.Itoa(i), 80, 24, s.out); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Open("extra", 80, 24, func([]byte) {}); err == nil {
		t.Fatal("5th session must be refused")
	}
	if err := m.Open("s0", 80, 24, func([]byte) {}); err == nil {
		t.Fatal("duplicate sid must be refused")
	}
	for _, s := range sinks {
		select {
		case <-s.eof:
		case <-time.After(5 * time.Second):
			t.Fatal("idle session must be closed")
		}
	}
}
