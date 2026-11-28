package link

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// rawServer gives each test full control of the server side of a connection, in the reader
// goroutine (like the real ingest: it reacts to the hello before reading anything else).
type rawServer struct {
	srv   *httptest.Server
	count atomic.Int32
}

func newRawServer(t *testing.T, handle func(n int, ws *websocket.Conn)) *rawServer {
	s := &rawServer{}
	up := websocket.Upgrader{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		n := int(s.count.Add(1))
		handle(n, ws)
		ws.Close()
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *rawServer) url() string { return "ws" + strings.TrimPrefix(s.srv.URL, "http") + "/agent" }

func pushBacklog(t *testing.T, h *harness, n int) {
	for i := 1; i <= n; i++ {
		b, _ := json.Marshal(map[string]any{"t": "event", "ts": 1700000000000 + i, "kind": "dns_fail", "detail": fmt.Sprint("backlog-", i)})
		if err := h.deps.Queue.Push(b); err != nil {
			t.Fatal(err)
		}
	}
}

// (a) hello rejected with 4401: nothing but the hello is written, the backlog stays queued.
func TestRejectedHelloDoesNotDrainQueue(t *testing.T) {
	var mu sync.Mutex
	var frames []string
	rejected := make(chan struct{}, 8)
	s := newRawServer(t, func(n int, ws *websocket.Conn) {
		_, hello, err := ws.ReadMessage()
		if err != nil {
			return
		}
		mu.Lock()
		frames = append(frames, string(hello))
		mu.Unlock()
		// like Node ws: close at once, never pong after the close was sent
		ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4401, "unauthorized"), time.Now().Add(time.Second))
		for {
			_, m, err := ws.ReadMessage()
			if err != nil {
				break
			}
			mu.Lock()
			frames = append(frames, string(m))
			mu.Unlock()
		}
		rejected <- struct{}{}
	})
	h := newHarness(t, s.url())
	pushBacklog(t, h, 3)
	h.start(t)
	for i := 0; i < 3; i++ {
		select {
		case <-rejected:
		case <-time.After(10 * time.Second):
			t.Fatal("no rejection")
		}
	}
	h.stop()
	mu.Lock()
	defer mu.Unlock()
	for _, f := range frames {
		if !strings.Contains(f, `"t":"hello"`) {
			t.Fatalf("a frame other than hello was written to a rejecting server: %s", f)
		}
	}
	if h.deps.Queue.Len() < 4 { // 3 backlog + the first sample
		t.Fatalf("backlog lost: queue len %d", h.deps.Queue.Len())
	}
	var got []string
	h.deps.Queue.Drain(func(m []byte) error { got = append(got, string(m)); return nil })
	for i := 1; i <= 3; i++ {
		if !strings.Contains(got[i-1], fmt.Sprint("backlog-", i)) {
			t.Fatalf("backlog order/content changed: %v", got)
		}
	}
}

// (b) the server pongs (hello accepted): backlog drains in order before live samples.
func TestAcceptedHelloDrainsBacklogFirst(t *testing.T) {
	s := newServer(t) // gorilla answers pings automatically
	h := newHarness(t, s.url())
	h.cfg.SampleEvery = 20 * time.Millisecond
	pushBacklog(t, h, 3)
	h.start(t)
	c := s.next()
	if c.recv(t)["t"] != "hello" {
		t.Fatal("hello first")
	}
	for i := 1; i <= 3; i++ {
		m := c.recv(t)
		if m["t"] != "event" || m["detail"] != fmt.Sprint("backlog-", i) {
			t.Fatalf("message %d = %v, want backlog-%d", i, m, i)
		}
	}
	if c.recv(t)["t"] != "sample" {
		t.Fatal("live sample after the backlog")
	}
}

// (c) no pong and no close within the cap: draining starts anyway when the timer fires.
func TestNoPongDrainStartsAfterCap(t *testing.T) {
	got := make(chan string, 64)
	s := newRawServer(t, func(n int, ws *websocket.Conn) {
		ws.SetPingHandler(func(string) error { return nil }) // never pong
		for {
			_, m, err := ws.ReadMessage()
			if err != nil {
				return
			}
			got <- string(m)
		}
	})
	h := newHarness(t, s.url())
	pushBacklog(t, h, 2)
	fire := make(chan time.Time)
	var asked atomic.Int64
	h.deps.After = func(d time.Duration) <-chan time.Time {
		asked.Store(int64(d))
		return fire
	}
	h.start(t)
	recvS := func() string {
		select {
		case m := <-got:
			return m
		case <-time.After(10 * time.Second):
			t.Fatal("no message")
			return ""
		}
	}
	if m := recvS(); !strings.Contains(m, `"t":"hello"`) {
		t.Fatalf("first %s", m)
	}
	select {
	case m := <-got:
		t.Fatalf("nothing may be sent before acceptance or the cap: %s", m)
	case <-time.After(300 * time.Millisecond):
	}
	if time.Duration(asked.Load()) != helloAckWait {
		t.Fatalf("cap %v, want %v", time.Duration(asked.Load()), helloAckWait)
	}
	fire <- time.Now()
	if m := recvS(); !strings.Contains(m, "backlog-1") {
		t.Fatalf("after the cap the backlog must drain: %s", m)
	}
}

type logRec struct {
	mu   sync.Mutex
	msgs []string
}

func (l *logRec) logf(f string, a ...any) {
	l.mu.Lock()
	l.msgs = append(l.msgs, fmt.Sprintf(f, a...))
	l.mu.Unlock()
}

func (l *logRec) all() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.msgs, "\n")
}

func (l *logRec) count(sub string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, m := range l.msgs {
		if strings.Contains(m, sub) {
			n++
		}
	}
	return n
}

// Minor 1: a failing state save is retried while connected (and before the next hello).
func TestEnrollSaveFailureRetried(t *testing.T) {
	old := stateRetryEvery
	stateRetryEvery = 30 * time.Millisecond
	defer func() { stateRetryEvery = old }()
	s := newServer(t)
	h := newHarness(t, s.url())
	lr := &logRec{}
	h.deps.Log = lr.logf
	var calls atomic.Int32
	saved := make(chan string, 1)
	h.deps.SaveState = func(path, tok string) error {
		if calls.Add(1) <= 2 {
			return errors.New("read-only file system")
		}
		saved <- tok
		return nil
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "enrolled", "token": "tok-retry_1"})
	select {
	case tok := <-saved:
		if tok != "tok-retry_1" {
			t.Fatal(tok)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("save never retried")
	}
	if n := lr.count("saving the station token"); n < 2 {
		t.Fatalf("each failure must be logged, got %d:\n%s", n, lr.all())
	}
	if strings.Contains(lr.all(), "tok-retry_1") {
		t.Fatal("token leaked into the log")
	}
	n := calls.Load()
	time.Sleep(150 * time.Millisecond)
	if calls.Load() != n {
		t.Fatal("no more retries after success")
	}
}

func TestEnrollSaveRetriedBeforeNextHello(t *testing.T) {
	old := stateRetryEvery
	stateRetryEvery = time.Hour
	defer func() { stateRetryEvery = old }()
	s := newServer(t)
	h := newHarness(t, s.url())
	var calls atomic.Int32
	h.deps.SaveState = func(path, tok string) error {
		if calls.Add(1) == 1 {
			return errors.New("disk full")
		}
		return nil
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "enrolled", "token": "tok-2"})
	deadline := time.Now().Add(5 * time.Second)
	for calls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	c.closeWith(websocket.CloseGoingAway, "")
	if m := s.next().recv(t); m["token"] != "tok-2" {
		t.Fatalf("hello %v", m)
	}
	if calls.Load() < 2 {
		t.Fatal("save must be retried before the next hello")
	}
}

// Minor 2: an invalid/unreadable state file is reported once; the 4401 log names the state path.
func TestInvalidStateLoggedAndEnrollTokenUsed(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	lr := &logRec{}
	h.deps.Log = lr.logf
	os.MkdirAll(dirOf(h.cfg.StatePath), 0o700)
	os.WriteFile(h.cfg.StatePath, []byte("bad token with spaces\n"), 0o600)
	h.start(t)
	if m := s.next().recv(t); m["token"] != "ENROLL" {
		t.Fatalf("hello %v", m)
	}
	if lr.count(h.cfg.StatePath) != 1 || lr.count("invalid") < 1 {
		t.Fatalf("want one log line naming the state file:\n%s", lr.all())
	}
	if strings.Contains(lr.all(), "bad token with spaces") {
		t.Fatal("state content leaked into the log")
	}
}

func TestUnauthorizedLogNamesStatePath(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	lr := &logRec{}
	h.deps.Log = lr.logf
	h.start(t)
	c := s.next()
	c.recv(t)
	c.closeWith(4401, "unauthorized")
	s.next()
	h.stop()
	found := false
	for _, m := range strings.Split(lr.all(), "\n") {
		if strings.Contains(m, "4401") && strings.Contains(m, h.cfg.StatePath) {
			found = true
		}
	}
	if !found {
		t.Fatalf("4401 log must mention the state path:\n%s", lr.all())
	}
}

func dirOf(p string) string {
	i := strings.LastIndexAny(p, `/\`)
	return p[:i]
}

// Minor 4: a connection that stayed up > 60 s resets the back-off to ~1 s.
func TestBackoffResetsAfterStableConnection(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	var offset atomic.Int64
	h.deps.Now = func() time.Time { return time.Now().Add(time.Duration(offset.Load())) }
	h.start(t)
	for i := 0; i < 4; i++ { // four quick drops: back-off grows
		c := s.next()
		c.recv(t)
		c.closeWith(websocket.CloseGoingAway, "")
	}
	c := s.next()
	c.recv(t)
	offset.Add(int64(61 * time.Second)) // this connection was up for more than a minute
	c.closeWith(websocket.CloseGoingAway, "")
	s.next()
	h.stop()
	sl := h.sleepsCopy()
	if len(sl) < 5 {
		t.Fatalf("sleeps %v", sl)
	}
	if sl[3] < 4*time.Second {
		t.Fatalf("back-off must have grown before the stable connection: %v", sl)
	}
	if sl[4] > time.Second {
		t.Fatalf("back-off after a stable connection must reset to ~1s: %v", sl)
	}
}
