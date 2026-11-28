//go:build linux

package link

import (
	"testing"

	"earnapp-agent/internal/exec"
)

// Real PTY through the link: open a shell, type, read the echo, close.
func TestRealPTYRoundTrip(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	m := exec.NewPTYManager()
	m.Shell = []string{"/bin/sh"}
	h.deps.PTY = m
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "pty_open", "sid": "r1", "cols": 80, "rows": 24})
	c.send(t, map[string]any{"t": "pty_data", "sid": "r1", "data": b64("echo p''ty-ok\n")})
	ptyText(t, c, "r1", "pty-ok")
	c.send(t, map[string]any{"t": "pty_close", "sid": "r1"})
	if msg := c.recvT(t, "pty_close"); msg["sid"] != "r1" {
		t.Fatalf("%v", msg)
	}
}
