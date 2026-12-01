package link

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"earnapp-agent/internal/events"
	"earnapp-agent/internal/exec"
	"earnapp-agent/internal/queue"

	"github.com/gorilla/websocket"
)

// ---------- test server ----------

type conn struct {
	ws *websocket.Conn
	in chan map[string]any
}

type server struct {
	t     *testing.T
	srv   *httptest.Server
	conns chan *conn
	count atomic.Int32
}

func newServer(t *testing.T) *server {
	s := &server{t: t, conns: make(chan *conn, 16)}
	up := websocket.Upgrader{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent" {
			http.NotFound(w, r)
			return
		}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		s.count.Add(1)
		c := &conn{ws: ws, in: make(chan map[string]any, 1024)}
		go func() {
			defer close(c.in)
			for {
				_, data, err := ws.ReadMessage()
				if err != nil {
					return
				}
				var m map[string]any
				if json.Unmarshal(data, &m) == nil {
					c.in <- m
				}
			}
		}()
		s.conns <- c
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *server) url() string { return "ws" + strings.TrimPrefix(s.srv.URL, "http") + "/agent" }

func (s *server) next() *conn {
	s.t.Helper()
	select {
	case c := <-s.conns:
		return c
	case <-time.After(10 * time.Second):
		s.t.Fatal("no connection")
		return nil
	}
}

func (c *conn) recv(t *testing.T) map[string]any {
	t.Helper()
	select {
	case m, ok := <-c.in:
		if !ok {
			t.Fatal("connection closed")
		}
		return m
	case <-time.After(10 * time.Second):
		t.Fatal("no message")
		return nil
	}
}

// recvT returns the next message of type typ (others skipped).
func (c *conn) recvT(t *testing.T, typ string) map[string]any {
	t.Helper()
	for {
		m := c.recv(t)
		if m["t"] == typ {
			return m
		}
	}
}

func (c *conn) send(t *testing.T, v any) {
	t.Helper()
	b, _ := json.Marshal(v)
	if err := c.ws.WriteMessage(websocket.TextMessage, b); err != nil {
		t.Fatal(err)
	}
}

func (c *conn) closeWith(code int, reason string) {
	c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	c.ws.Close()
}

// ---------- agent harness ----------

type testSample struct {
	T   string `json:"t"`
	TS  int64  `json:"ts"`
	Seq int64  `json:"seq"`
}

type harness struct {
	cfg     Config
	deps    Deps
	seq     atomic.Int64
	sleepMu sync.Mutex
	sleeps  []time.Duration
	done    chan struct{}
	cancel  context.CancelFunc
	err     error
}

func newHarness(t *testing.T, url string) *harness {
	dir := t.TempDir()
	q, err := queue.Open(filepath.Join(dir, "queue"), 5<<20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { q.Close() })
	h := &harness{done: make(chan struct{})}
	uuid := "uuid-1"
	h.cfg = Config{URL: url, Token: "ENROLL", Station: "stb-01", SampleEvery: time.Hour, StatePath: filepath.Join(dir, "state", "state")}
	h.deps = Deps{
		Queue:   q,
		Version: "test",
		ShowID:  func(ctx context.Context) *string { return &uuid },
		Sample: func(ctx context.Context) any {
			n := h.seq.Add(1)
			return testSample{T: "sample", TS: time.Now().UnixMilli(), Seq: n}
		},
		Sleep: func(ctx context.Context, d time.Duration) error {
			h.sleepMu.Lock()
			h.sleeps = append(h.sleeps, d)
			h.sleepMu.Unlock()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(5 * time.Millisecond):
				return nil
			}
		},
		Log: func(string, ...any) {},
	}
	return h
}

func (h *harness) start(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	go func() {
		h.err = Run(ctx, h.cfg, h.deps)
		close(h.done)
	}()
	t.Cleanup(h.stop)
}

func (h *harness) stop() {
	if h.cancel != nil {
		h.cancel()
	}
	select {
	case <-h.done:
	case <-time.After(10 * time.Second):
		panic("Run did not stop")
	}
}

func (h *harness) sleepsCopy() []time.Duration {
	h.sleepMu.Lock()
	defer h.sleepMu.Unlock()
	return append([]time.Duration(nil), h.sleeps...)
}

func seqOf(m map[string]any) int64 { return int64(m["seq"].(float64)) }

// ---------- tests ----------

func TestFirstMessageIsHello(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.cfg.SampleEvery = 20 * time.Millisecond
	h.start(t)
	c := s.next()
	m := c.recv(t)
	if m["t"] != "hello" || m["station"] != "stb-01" || m["token"] != "ENROLL" || m["earnapp_uuid"] != "uuid-1" || m["agent_version"] != "test" {
		t.Fatalf("first message %v", m)
	}
	if c.recv(t)["t"] != "sample" {
		t.Fatal("samples must follow hello")
	}
}

func TestHelloUUIDNullWhenShowIDFailsOrHangs(t *testing.T) {
	old := showIDTimeout
	showIDTimeout = 100 * time.Millisecond
	defer func() { showIDTimeout = old }()
	for name, f := range map[string]func(ctx context.Context) *string{
		"fails": func(ctx context.Context) *string { return nil },
		"hangs": func(ctx context.Context) *string { <-ctx.Done(); time.Sleep(time.Hour); return nil },
	} {
		t.Run(name, func(t *testing.T) {
			s := newServer(t)
			h := newHarness(t, s.url())
			h.deps.ShowID = f
			h.start(t)
			m := s.next().recv(t)
			v, present := m["earnapp_uuid"]
			if m["t"] != "hello" || !present || v != nil {
				t.Fatalf("hello %v", m)
			}
		})
	}
}

func TestEnrolledTokenPersistedAndUsedNext(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.start(t)
	c := s.next()
	if c.recv(t)["token"] != "ENROLL" {
		t.Fatal("first hello must use the enroll token")
	}
	c.send(t, map[string]any{"t": "enrolled", "token": "per-stb-token_1"})
	deadline := time.Now().Add(5 * time.Second)
	for {
		b, err := os.ReadFile(h.cfg.StatePath)
		if err == nil && strings.TrimSpace(string(b)) == "per-stb-token_1" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("state not written: %q %v", b, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(h.cfg.StatePath)
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("state mode %v", st.Mode().Perm())
		}
	}
	c.closeWith(websocket.CloseGoingAway, "bye")
	c2 := s.next()
	if m := c2.recv(t); m["t"] != "hello" || m["token"] != "per-stb-token_1" {
		t.Fatalf("hello after reconnect %v", m)
	}
	h.stop()

	// a fresh agent process reads the saved state token
	h2 := newHarness(t, s.url())
	h2.cfg.StatePath = h.cfg.StatePath
	h2.start(t)
	if m := s.next().recv(t); m["token"] != "per-stb-token_1" {
		t.Fatalf("restarted agent hello %v", m)
	}
}

func TestEnrolledInvalidTokenIgnored(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "enrolled", "token": ""})
	c.send(t, map[string]any{"t": "enrolled", "token": "bad token\nwith newline"})
	c.send(t, map[string]any{"t": "cmd", "id": "after", "kind": "shell", "script": "x", "timeout_s": 5})
	if m := c.recvT(t, "cmd_result"); m["id"] != "after" {
		t.Fatalf("%v", m)
	}
	if _, err := os.Stat(h.cfg.StatePath); err == nil {
		t.Fatal("an invalid token must not be saved")
	}
}

func testCloseBackoff(t *testing.T, code int, reason string, atLeast time.Duration) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.start(t)
	for i := 0; i < 3; i++ {
		c := s.next()
		c.recv(t) // hello
		c.closeWith(code, reason)
	}
	s.next() // 4th connection: three backoffs have happened
	h.stop()
	sl := h.sleepsCopy()
	if len(sl) < 3 {
		t.Fatalf("sleeps %v", sl)
	}
	for _, d := range sl[:3] {
		if d < atLeast {
			t.Fatalf("close %d must back off >= %v, got %v", code, atLeast, sl)
		}
	}
	if n := s.count.Load(); int(n) > len(sl)+1 {
		t.Fatalf("%d connections for %d backoffs: hot loop", n, len(sl))
	}
}

// 4401 (token rejected, e.g. the station was deleted) and 4403 (station removed): 10 minutes.
func TestClose4401BacksOff10m(t *testing.T) {
	testCloseBackoff(t, 4401, "unauthorized", 10*time.Minute)
}
func TestClose4403BacksOff10m(t *testing.T) { testCloseBackoff(t, 4403, "removed", 10*time.Minute) }
func TestClose4000BacksOff30s(t *testing.T) { testCloseBackoff(t, 4000, "replaced", 30*time.Second) }
func TestClose4400BacksOff30s(t *testing.T) {
	testCloseBackoff(t, 4400, "invalid station name", 30*time.Second)
}

func TestDialFailureExponentialBackoff(t *testing.T) {
	h := newHarness(t, "ws://127.0.0.1:1/agent")
	h.start(t)
	deadline := time.Now().Add(10 * time.Second)
	for len(h.sleepsCopy()) < 8 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	h.stop()
	sl := h.sleepsCopy()
	if len(sl) < 8 {
		t.Fatalf("sleeps %v", sl)
	}
	if sl[0] > time.Second || sl[0] < 500*time.Millisecond {
		t.Fatalf("first backoff %v, want ~1s", sl[0])
	}
	for i, d := range sl {
		if d > 30*time.Second {
			t.Fatalf("backoff %d = %v exceeds 30s", i, d)
		}
	}
	if sl[7] < 15*time.Second {
		t.Fatalf("backoff must grow towards 30s: %v", sl)
	}
}

func TestOfflineQueueDrainedInOrderBeforeLiveSamples(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.cfg.SampleEvery = 15 * time.Millisecond
	var offlineStart, offlineEnd atomic.Int64
	var first atomic.Bool
	sleep := h.deps.Sleep
	h.deps.Sleep = func(ctx context.Context, d time.Duration) error {
		if first.CompareAndSwap(false, true) {
			// offline: let the sampler queue several samples
			offlineStart.Store(h.seq.Load())
			for h.seq.Load() < offlineStart.Load()+6 {
				time.Sleep(5 * time.Millisecond)
			}
			offlineEnd.Store(h.seq.Load())
		}
		return sleep(ctx, d)
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	last1 := seqOf(c.recvT(t, "sample"))
	c.closeWith(websocket.CloseGoingAway, "server restart")

	c2 := s.next()
	if c2.recv(t)["t"] != "hello" {
		t.Fatal("hello first after reconnect")
	}
	var got []int64
	for {
		m := c2.recvT(t, "sample")
		got = append(got, seqOf(m))
		if seqOf(m) > offlineEnd.Load()+1 {
			break
		}
	}
	for i := 1; i < len(got); i++ {
		if got[i] <= got[i-1] {
			t.Fatalf("out of order after reconnect: %v", got)
		}
	}
	if got[0] > offlineStart.Load()+1 || got[0] <= last1 {
		t.Fatalf("backlog must come first: first=%d last1=%d offline=(%d,%d] got=%v", got[0], last1, offlineStart.Load(), offlineEnd.Load(), got)
	}
	seen := map[int64]bool{}
	for _, n := range got {
		seen[n] = true
	}
	for n := offlineStart.Load() + 1; n <= offlineEnd.Load(); n++ {
		if !seen[n] {
			t.Fatalf("sample %d taken while offline is missing: %v", n, got)
		}
	}
}

func TestEventsAreQueuedAndSent(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	ev := make(chan events.Event, 4)
	h.deps.Events = ev
	ev <- events.Event{T: "event", TS: 1700000000123, Kind: "dns_fail", Detail: "x"}
	h.start(t)
	c := s.next()
	c.recv(t)
	m := c.recvT(t, "event")
	if m["kind"] != "dns_fail" || m["ts"].(float64) != 1700000000123 {
		t.Fatalf("event %v", m)
	}
}

func TestCmdResultCorrelatedByID(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.deps.Exec = func(ctx context.Context, r exec.Request, emit func(exec.CmdResult)) {
		if r.ID == "slow" {
			time.Sleep(150 * time.Millisecond)
		}
		emit(exec.CmdResult{T: "cmd_result", ID: r.ID, ExitCode: 7, Stdout: "ran " + r.Name})
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "cmd", "id": "slow", "kind": "preset", "name": "status", "timeout_s": 30})
	c.send(t, map[string]any{"t": "cmd", "id": "fast", "kind": "preset", "name": "earnapp_log", "timeout_s": 30})
	want := map[string]string{"slow": "ran status", "fast": "ran earnapp_log"}
	for i := 0; i < 2; i++ {
		m := c.recvT(t, "cmd_result")
		id, _ := m["id"].(string)
		if want[id] == "" || m["stdout"] != want[id] || m["exit_code"].(float64) != 7 {
			t.Fatalf("result %v", m)
		}
		delete(want, id)
	}
}

func TestMalformedFramesIgnored(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	h.deps.Exec = func(ctx context.Context, r exec.Request, emit func(exec.CmdResult)) {
		emit(exec.CmdResult{T: "cmd_result", ID: r.ID})
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	for _, raw := range []string{"not json", `{"t":"cmd"`, `{"t":"nope"}`, `[1,2]`, `{"t":"cmd","id":5}`, `{"t":"cmd","kind":"shell"}`, `{"t":"pty_data","sid":"zz","data":"%%%"}`, `{"t":"pty_open","sid":"x","cols":"wide"}`} {
		if err := c.ws.WriteMessage(websocket.TextMessage, []byte(raw)); err != nil {
			t.Fatal(err)
		}
	}
	c.ws.WriteMessage(websocket.BinaryMessage, []byte{0, 1, 2})
	c.send(t, map[string]any{"t": "cmd", "id": "ok", "kind": "preset", "name": "status", "timeout_s": 5})
	if m := c.recvT(t, "cmd_result"); m["id"] != "ok" {
		t.Fatalf("%v", m)
	}
	if n := s.count.Load(); n != 1 {
		t.Fatalf("malformed frames must not drop the connection (%d connections)", n)
	}
}

type fakePTY struct {
	mu     sync.Mutex
	outs   map[string]func([]byte)
	writes []string
	sizes  []string
	all    int
}

func (f *fakePTY) Open(sid string, cols, rows int, out func([]byte)) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.outs == nil {
		f.outs = map[string]func([]byte){}
	}
	f.outs[sid] = out
	f.sizes = append(f.sizes, sid+":"+itoa(cols)+"x"+itoa(rows))
	go out([]byte("welcome "))
	return nil
}
func (f *fakePTY) Write(sid string, data []byte) {
	f.mu.Lock()
	out := f.outs[sid]
	f.writes = append(f.writes, string(data))
	f.mu.Unlock()
	if out != nil {
		out([]byte("echo:" + string(data)))
	}
}
func (f *fakePTY) Resize(sid string, cols, rows int) {
	f.mu.Lock()
	f.sizes = append(f.sizes, sid+":"+itoa(cols)+"x"+itoa(rows))
	f.mu.Unlock()
}
func (f *fakePTY) Close(sid string) {
	f.mu.Lock()
	out := f.outs[sid]
	delete(f.outs, sid)
	f.mu.Unlock()
	if out != nil {
		out(nil)
	}
}
func (f *fakePTY) CloseAll() {
	f.mu.Lock()
	f.all++
	f.mu.Unlock()
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func ptyText(t *testing.T, c *conn, sid, want string) {
	t.Helper()
	var acc string
	for !strings.Contains(acc, want) {
		m := c.recvT(t, "pty_data")
		if m["sid"] != sid {
			continue
		}
		b, err := base64.StdEncoding.DecodeString(m["data"].(string))
		if err != nil {
			t.Fatal(err)
		}
		acc += string(b)
	}
}

func TestPTYFramesRoundTrip(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	f := &fakePTY{}
	h.deps.PTY = f
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "pty_open", "sid": "s1", "cols": 100, "rows": 30})
	ptyText(t, c, "s1", "welcome")
	c.send(t, map[string]any{"t": "pty_data", "sid": "s1", "data": b64("ls\n")})
	ptyText(t, c, "s1", "echo:ls\n")
	c.send(t, map[string]any{"t": "pty_resize", "sid": "s1", "cols": 120, "rows": 40})
	c.send(t, map[string]any{"t": "pty_close", "sid": "s1"})
	if m := c.recvT(t, "pty_close"); m["sid"] != "s1" {
		t.Fatalf("%v", m)
	}
	f.mu.Lock()
	sizes := strings.Join(f.sizes, ",")
	f.mu.Unlock()
	if sizes != "s1:100x30,s1:120x40" {
		t.Fatalf("sizes %s", sizes)
	}
	// sessions die with the connection
	c.closeWith(websocket.CloseGoingAway, "")
	s.next()
	f.mu.Lock()
	all := f.all
	f.mu.Unlock()
	if all < 1 {
		t.Fatal("CloseAll must run on disconnect")
	}
}

func TestPTYOutputIsChunked(t *testing.T) {
	s := newServer(t)
	h := newHarness(t, s.url())
	big := strings.Repeat("x", 100*1024)
	h.deps.PTY = &chunkPTY{data: big}
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "pty_open", "sid": "s1", "cols": 80, "rows": 24})
	total := 0
	for total < len(big) {
		m := c.recvT(t, "pty_data")
		b, _ := base64.StdEncoding.DecodeString(m["data"].(string))
		if len(b) > exec.PTYChunk {
			t.Fatalf("frame of %d bytes exceeds cap %d", len(b), exec.PTYChunk)
		}
		total += len(b)
	}
}

type chunkPTY struct{ data string }

func (p *chunkPTY) Open(sid string, cols, rows int, out func([]byte)) error {
	go out([]byte(p.data))
	return nil
}
func (p *chunkPTY) Write(string, []byte)    {}
func (p *chunkPTY) Resize(string, int, int) {}
func (p *chunkPTY) Close(string)            {}
func (p *chunkPTY) CloseAll()               {}

func TestCancelStopsAllGoroutines(t *testing.T) {
	before := runtime.NumGoroutine()
	s := newServer(t)
	h := newHarness(t, s.url())
	h.cfg.SampleEvery = 10 * time.Millisecond
	ev := make(chan events.Event)
	h.deps.Events = ev
	h.deps.PTY = &fakePTY{}
	h.deps.Exec = func(ctx context.Context, r exec.Request, emit func(exec.CmdResult)) {
		<-ctx.Done() // a long command is interrupted by shutdown and still reports
		emit(exec.CmdResult{T: "cmd_result", ID: r.ID, ExitCode: -1})
	}
	h.start(t)
	c := s.next()
	c.recv(t)
	c.send(t, map[string]any{"t": "cmd", "id": "long", "kind": "shell", "script": "sleep 999", "timeout_s": 999})
	c.recvT(t, "sample")
	time.Sleep(50 * time.Millisecond)
	h.stop()
	if h.err != nil && h.err != context.Canceled {
		t.Fatalf("Run returned %v", h.err)
	}
	// the interrupted command's result was queued (for the next connection)
	found := false
	h.deps.Queue.Drain(func(m []byte) error {
		if strings.Contains(string(m), `"id":"long"`) {
			found = true
		}
		return nil
	})
	if !found {
		t.Fatal("result of a command interrupted by shutdown must be queued")
	}
	s.srv.CloseClientConnections()
	s.srv.Close()
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > before+2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > before+2 {
		buf := make([]byte, 1<<16)
		t.Fatalf("goroutines leaked: before=%d after=%d\n%s", before, n, buf[:runtime.Stack(buf, true)])
	}
}

func TestConfigValidation(t *testing.T) {
	q, _ := queue.Open(filepath.Join(t.TempDir(), "q"), 1<<20)
	defer q.Close()
	d := Deps{Queue: q, Sample: func(context.Context) any { return nil }}
	for _, cfg := range []Config{
		{URL: "http://x/agent", Token: "t", Station: "a"},
		{URL: "ws://x/agent", Token: "", Station: "a"},
		{URL: "ws://x/agent", Token: "t", Station: "bad name"},
	} {
		if err := Run(context.Background(), cfg, d); err == nil {
			t.Errorf("config %+v must be rejected", cfg)
		}
	}
}

func TestSaveStateAtomic(t *testing.T) {
	p := filepath.Join(t.TempDir(), "sub", "state")
	if err := saveState(p, "tok1"); err != nil {
		t.Fatal(err)
	}
	if err := saveState(p, "tok2"); err != nil {
		t.Fatal(err)
	}
	if tok, _ := loadState(p); tok != "tok2" {
		t.Fatalf("state %q", tok)
	}
	ents, _ := os.ReadDir(filepath.Dir(p))
	if len(ents) != 1 {
		t.Fatalf("temp files left: %v", ents)
	}
	if tok, _ := loadState(filepath.Join(t.TempDir(), "missing")); tok != "" {
		t.Fatal("missing state must be empty")
	}
}

// ---------- uuid updates ----------

// uuidFrames collects every {"t":"uuid"} frame received on c.
func uuidFrames(c *conn, out chan<- string) {
	go func() {
		for m := range c.in {
			if m["t"] == "uuid" {
				out <- m["earnapp_uuid"].(string)
			}
		}
	}()
}

func TestUUIDChangeIsReportedOnce(t *testing.T) {
	old := uuidEvery
	uuidEvery = 20 * time.Millisecond
	defer func() { uuidEvery = old }()
	s := newServer(t)
	h := newHarness(t, s.url())
	var cur atomic.Pointer[string]
	first := "sdk-node-aaa"
	cur.Store(&first)
	h.deps.ShowID = func(ctx context.Context) *string { return cur.Load() }
	h.start(t)
	c := s.next()
	if m := c.recv(t); m["earnapp_uuid"] != "sdk-node-aaa" {
		t.Fatalf("hello %v", m)
	}
	got := make(chan string, 8)
	uuidFrames(c, got)
	time.Sleep(150 * time.Millisecond) // several checks, same id: nothing is sent
	select {
	case u := <-got:
		t.Fatalf("unchanged id must not be sent, got %q", u)
	default:
	}
	next := "sdk-node-bbb"
	cur.Store(&next)
	select {
	case u := <-got:
		if u != "sdk-node-bbb" {
			t.Fatalf("uuid frame %q", u)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no uuid frame")
	}
	time.Sleep(150 * time.Millisecond)
	select {
	case u := <-got:
		t.Fatalf("duplicate uuid frame %q", u)
	default:
	}
	// a failing showid (nil) never sends anything
	cur.Store(nil)
	time.Sleep(100 * time.Millisecond)
	select {
	case u := <-got:
		t.Fatalf("nil id sent %q", u)
	default:
	}
}

func TestUUIDRestartEventTriggersImmediateCheck(t *testing.T) {
	old := uuidEvery
	uuidEvery = time.Hour // only the nudge can trigger the check
	defer func() { uuidEvery = old }()
	s := newServer(t)
	h := newHarness(t, s.url())
	var cur atomic.Pointer[string]
	first := "sdk-node-aaa"
	cur.Store(&first)
	h.deps.ShowID = func(ctx context.Context) *string { return cur.Load() }
	ev := make(chan events.Event, 2)
	h.deps.Events = ev
	h.start(t)
	c := s.next()
	c.recv(t)
	got := make(chan string, 4)
	uuidFrames(c, got)
	next := "sdk-node-ccc"
	cur.Store(&next)
	ev <- events.Event{T: "event", TS: time.Now().UnixMilli(), Kind: "earnapp_restart", Detail: "x"}
	select {
	case u := <-got:
		if u != "sdk-node-ccc" {
			t.Fatalf("uuid frame %q", u)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("restart event did not trigger a uuid check")
	}
}

func TestNudgeUUIDNeverBlocks(t *testing.T) {
	a := &agent{uuidNudge: make(chan struct{}, 1)}
	done := make(chan struct{})
	go func() {
		for i := 0; i < 5; i++ {
			a.NudgeUUID()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("NudgeUUID blocked")
	}
}
