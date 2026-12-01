// Package link keeps the agent's WebSocket connection to the server: hello/enroll, samples and
// events through the disk queue (nothing is lost while offline, the backlog is sent oldest first
// before live data), commands and terminal sessions, and reconnects with back-off.
package link

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"earnapp-agent/internal/events"
	"earnapp-agent/internal/exec"
	"earnapp-agent/internal/queue"

	"github.com/gorilla/websocket"
)

// Config is the agent's connection configuration.
type Config struct {
	URL         string        // ws:// or wss:// URL of the server's /agent endpoint
	Token       string        // shared ENROLL token (used until the server issues our own token)
	Station     string        // station name, ^[A-Za-z0-9._-]{1,64}$
	SampleEvery time.Duration // default 15 s
	StatePath   string        // per-STB token file (default /etc/earnapp-agent/state)
}

// PTY is the terminal session manager (exec.PTYManager).
type PTY interface {
	Open(sid string, cols, rows int, out func(data []byte)) error
	Write(sid string, data []byte)
	Resize(sid string, cols, rows int)
	Close(sid string)
	CloseAll()
}

// Deps are the agent's parts. Sample and Queue are required.
type Deps struct {
	Sample  func(ctx context.Context) any // one JSON sample (collect.Collector.Sample)
	Queue   *queue.Queue
	Events  <-chan events.Event                                                  // optional
	ShowID  func(ctx context.Context) *string                                    // optional: `earnapp showid`
	Exec    func(ctx context.Context, r exec.Request, emit func(exec.CmdResult)) // optional
	PTY     PTY                                                                  // optional
	Version string
	// Sleep waits between connection attempts (injectable so tests need not wait).
	Sleep func(ctx context.Context, d time.Duration) error
	Log   func(format string, args ...any)
	// Dialer defaults to a dialer with TLS certificate verification (system roots).
	Dialer *websocket.Dialer
	// After is the timer used for the hello-acceptance cap (default time.After).
	After func(d time.Duration) <-chan time.Time
	// Now is the clock for back-off decisions (default time.Now).
	Now func() time.Time
	// UUIDEvery overrides the package default (5 min) for the periodic uuid re-check.
	UUIDEvery time.Duration
	// SaveState persists the per-station token (default: atomic file write).
	SaveState func(path, tok string) error
}

// stateRetryEvery: how often a failed state save is retried while connected.
var stateRetryEvery = 60 * time.Second

// helloAckWait caps the wait for proof that the server accepted the hello before draining.
const helloAckWait = 5 * time.Second

const (
	DefaultSampleEvery = 15 * time.Second
	DefaultStatePath   = "/etc/earnapp-agent/state"
	// MaxFrame is the server's maxPayload.
	MaxFrame = 1 << 20
	// AuthBackoff follows close 4400 (invalid hello) and 4000 (replaced).
	AuthBackoff = 30 * time.Second
	MinBackoff  = time.Second
	MaxBackoff  = 30 * time.Second
	// stableAfter: a connection that lasted this long resets the exponential back-off.
	stableAfter  = time.Minute
	pingEvery    = 30 * time.Second
	readTimeout  = 2*pingEvery + 15*time.Second
	writeTimeout = 10 * time.Second
	maxCommands  = 16
)

// RemovedBackoff follows close 4403 (station deleted on the server) and 4401 (token rejected,
// e.g. a deleted station): retrying sooner cannot succeed and only loads the server.
const RemovedBackoff = 10 * time.Minute

// uuidEvery: how often `earnapp showid` is re-checked while connected (tests shorten it).
// Deps.UUIDEvery, when set, overrides it.
var uuidEvery = 5 * time.Minute

// showIDTimeout bounds `earnapp showid` so it never delays the hello.
var showIDTimeout = 5 * time.Second

var (
	stationRE = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	tokenRE   = regexp.MustCompile(`^[A-Za-z0-9._~+/=:-]{1,512}$`)
)

type agent struct {
	cfg  Config
	d    Deps
	logf func(string, ...any)

	notify    chan struct{} // queue has new messages
	uuidNudge chan struct{} // request an immediate uuid check (buffered 1)

	mu           sync.Mutex
	token        string
	statePending bool // token received but not yet saved (retried before each hello and while connected)

	cmdWG  sync.WaitGroup
	cmdSem chan struct{}
}

// Run connects and serves until ctx is done. It returns nil after a clean shutdown (all its
// goroutines have ended and running commands have queued their results), or a config error.
func Run(ctx context.Context, cfg Config, d Deps) error {
	if !strings.HasPrefix(cfg.URL, "ws://") && !strings.HasPrefix(cfg.URL, "wss://") {
		return errors.New("link: URL must start with ws:// or wss://")
	}
	if !stationRE.MatchString(cfg.Station) {
		return errors.New("link: invalid station name")
	}
	if !tokenRE.MatchString(cfg.Token) {
		return errors.New("link: missing or invalid token")
	}
	if d.Queue == nil || d.Sample == nil {
		return errors.New("link: Queue and Sample are required")
	}
	if cfg.SampleEvery <= 0 {
		cfg.SampleEvery = DefaultSampleEvery
	}
	if cfg.StatePath == "" {
		cfg.StatePath = DefaultStatePath
	}
	if d.Sleep == nil {
		d.Sleep = sleepCtx
	}
	if d.After == nil {
		d.After = time.After
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.SaveState == nil {
		d.SaveState = saveState
	}
	if d.Dialer == nil {
		d.Dialer = &websocket.Dialer{HandshakeTimeout: 15 * time.Second, Proxy: http.ProxyFromEnvironment}
	}
	a := &agent{cfg: cfg, d: d, logf: d.Log, notify: make(chan struct{}, 1), uuidNudge: make(chan struct{}, 1), cmdSem: make(chan struct{}, maxCommands)}
	if a.logf == nil {
		a.logf = log.Printf
	}
	a.token = cfg.Token
	if t, err := loadState(cfg.StatePath); t != "" {
		a.token = t
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		a.logf("link: state file %s is unreadable or invalid (%v); using TOKEN from the env file", cfg.StatePath, err)
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); a.sampler(ctx) }()
	if d.Events != nil {
		wg.Add(1)
		go func() { defer wg.Done(); a.eventPump(ctx) }()
	}

	attempt := 0
	for ctx.Err() == nil {
		started := a.d.Now()
		code, err := a.session(ctx)
		if ctx.Err() != nil {
			break
		}
		var delay time.Duration
		switch code {
		case 4401:
			a.logf("link: server rejected the token (close 4401): check the saved station token in %s and TOKEN in /etc/earnapp-agent.env, or allow re-enroll for this station in the web UI (a deleted station is rejected too); retrying in %s (restart earnapp-agent to retry now)", a.cfg.StatePath, RemovedBackoff)
			delay, attempt = RemovedBackoff+jitter(30*time.Second), 0
		case 4403:
			a.logf("link: station %q was removed on the server (close 4403); retrying in %s (uninstall this agent with uninstall.sh if the STB is retired)", a.cfg.Station, RemovedBackoff)
			delay, attempt = RemovedBackoff+jitter(30*time.Second), 0
		case 4400:
			a.logf("link: server rejected the hello (close 4400, invalid station name?); retrying in %s", AuthBackoff)
			delay, attempt = AuthBackoff+jitter(5*time.Second), 0
		case 4000:
			a.logf("link: replaced by another agent using station %q (close 4000); retrying in %s", a.cfg.Station, AuthBackoff)
			delay, attempt = AuthBackoff+jitter(5*time.Second), 0
		default:
			if a.d.Now().Sub(started) >= stableAfter {
				attempt = 0
			}
			delay = expBackoff(attempt)
			attempt++
			a.logf("link: disconnected (%v); reconnecting in %s", err, delay.Round(time.Millisecond))
		}
		if a.d.Sleep(ctx, delay) != nil {
			break
		}
	}
	a.cmdWG.Wait() // running commands were interrupted by ctx; their results are queued
	wg.Wait()
	return nil
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func jitter(max time.Duration) time.Duration { return time.Duration(rand.Int64N(int64(max) + 1)) }

// expBackoff: 1 s, 2 s, 4 s ... capped at 30 s, each with "equal jitter" (half fixed, half random).
func expBackoff(attempt int) time.Duration {
	d := MaxBackoff
	if attempt < 5 {
		d = MinBackoff << attempt
	}
	return d/2 + jitter(d/2)
}

func (a *agent) currentToken() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.token
}

// push queues one outbound message and wakes the flusher.
func (a *agent) push(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		a.logf("link: cannot encode %T: %v", v, err)
		return
	}
	if len(b) > MaxFrame {
		a.logf("link: dropping %d-byte message (server limit %d)", len(b), MaxFrame)
		return
	}
	if err := a.d.Queue.Push(b); err != nil {
		a.logf("link: queue: %v", err)
	}
	select {
	case a.notify <- struct{}{}:
	default:
	}
}

func (a *agent) sampler(ctx context.Context) {
	t := time.NewTicker(a.cfg.SampleEvery)
	defer t.Stop()
	for {
		if s := a.d.Sample(ctx); s != nil && ctx.Err() == nil {
			a.push(s)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (a *agent) eventPump(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-a.d.Events:
			if !ok {
				return
			}
			if ev.Kind == "link_mode" {
				continue // server-only event kind
			}
			a.push(ev)
			if ev.Kind == "earnapp_restart" {
				a.NudgeUUID() // a reinstall shows up as a restart: re-read the id now
			}
		}
	}
}

// NudgeUUID asks the connected session to re-check `earnapp showid` right away. Non-blocking:
// a pending request already covers a second one.
func (a *agent) NudgeUUID() {
	select {
	case a.uuidNudge <- struct{}{}:
	default:
	}
}

// uuidWatcher re-reads the EarnApp id every uuidEvery (and on NudgeUUID) and sends one
// {"t":"uuid"} frame when it is non-nil and differs from the last value sent or helloed.
func (a *agent) uuidWatcher(ctx context.Context, last *string) {
	every := a.d.UUIDEvery
	if every <= 0 {
		every = uuidEvery
	}
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-a.uuidNudge:
		}
		id := a.showID(ctx)
		if id == nil || ctx.Err() != nil || (last != nil && *last == *id) {
			continue
		}
		v := *id
		last = &v
		a.push(uuidFrame{T: "uuid", EarnappUUID: v})
	}
}

type uuidFrame struct {
	T           string `json:"t"`
	EarnappUUID string `json:"earnapp_uuid"`
}

func (a *agent) showID(ctx context.Context) *string {
	if a.d.ShowID == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, showIDTimeout)
	defer cancel()
	ch := make(chan *string, 1)
	go func() { ch <- a.d.ShowID(ctx) }() // buffered: a hung showid cannot block us or leak forever beyond its own call
	select {
	case id := <-ch:
		return id
	case <-ctx.Done():
		return nil
	}
}

// wsWriter serializes writes (gorilla allows one concurrent writer).
type wsWriter struct {
	mu sync.Mutex
	c  *websocket.Conn
}

func (w *wsWriter) write(b []byte) error {
	if len(b) > MaxFrame {
		return nil // can never be delivered; drop instead of blocking the queue
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.c.SetWriteDeadline(time.Now().Add(writeTimeout))
	return w.c.WriteMessage(websocket.TextMessage, b)
}

func (w *wsWriter) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return w.write(b)
}

type hello struct {
	T            string  `json:"t"`
	Station      string  `json:"station"`
	Token        string  `json:"token"`
	EarnappUUID  *string `json:"earnapp_uuid"`
	AgentVersion string  `json:"agent_version"`
}

type inbound struct {
	T     string `json:"t"`
	Token string `json:"token"`
	SID   string `json:"sid"`
	Cols  int    `json:"cols"`
	Rows  int    `json:"rows"`
	Data  string `json:"data"`
}

type ptyFrame struct {
	T    string `json:"t"`
	SID  string `json:"sid"`
	Data string `json:"data,omitempty"`
}

// session runs one connection. It returns the server's close code (0 if none) and the error.
func (a *agent) session(ctx context.Context) (int, error) {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	uuid := a.showID(sctx)

	c, resp, err := a.d.Dialer.DialContext(sctx, a.cfg.URL, nil)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		return 0, err
	}
	defer c.Close()
	c.SetReadLimit(MaxFrame)
	w := &wsWriter{c: c}
	a.trySaveState() // a token from an earlier enrollment that could not be saved yet
	if err := w.writeJSON(hello{T: "hello", Station: a.cfg.Station, Token: a.currentToken(), EarnappUUID: uuid, AgentVersion: a.d.Version}); err != nil {
		return 0, err
	}
	a.logf("link: connected to server as %q", a.cfg.Station)

	// The queue is drained only once the server has proven it accepted the hello: a pong to the
	// ping below (Node ws does not pong after it sent a close, e.g. 4401) or any server frame.
	// A rejected hello therefore never consumes the backlog (written frames would be dropped).
	accepted := make(chan struct{})
	var acceptOnce sync.Once
	accept := func() { acceptOnce.Do(func() { close(accepted) }) }
	c.SetReadDeadline(time.Now().Add(readTimeout))
	c.SetPongHandler(func(string) error {
		accept()
		return c.SetReadDeadline(time.Now().Add(readTimeout))
	})
	if err := c.WriteControl(websocket.PingMessage, []byte("hello"), time.Now().Add(writeTimeout)); err != nil {
		return 0, err
	}

	var swg sync.WaitGroup
	defer func() {
		cancel()
		c.Close()
		if a.d.PTY != nil {
			a.d.PTY.CloseAll() // terminal sessions die with the connection
		}
		swg.Wait()
	}()

	swg.Add(5)
	go func() { defer swg.Done(); a.uuidWatcher(sctx, uuid) }()
	go func() { // closes the socket when the session ends (unblocks ReadMessage)
		defer swg.Done()
		<-sctx.Done()
		c.Close()
	}()
	go func() { // keepalive
		defer swg.Done()
		t := time.NewTicker(pingEvery)
		defer t.Stop()
		for {
			select {
			case <-sctx.Done():
				return
			case <-t.C:
				if err := c.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	go func() { // state save retry while connected
		defer swg.Done()
		t := time.NewTicker(stateRetryEvery)
		defer t.Stop()
		for {
			select {
			case <-sctx.Done():
				return
			case <-t.C:
				a.trySaveState()
			}
		}
	}()
	go func() { // flusher: after acceptance (or the cap), backlog first (oldest first), then each new message
		defer swg.Done()
		select {
		case <-accepted:
		case <-a.d.After(helloAckWait): // server slow to pong: drain anyway; a later close is handled normally
		case <-sctx.Done():
			return // closed while waiting (hello rejected): keep the backlog
		}
		for {
			if err := a.d.Queue.Drain(w.write); err != nil {
				cancel()
				return
			}
			select {
			case <-sctx.Done():
				return
			case <-a.notify:
			}
		}
	}()

	for {
		typ, data, err := c.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				return ce.Code, err
			}
			return 0, err
		}
		c.SetReadDeadline(time.Now().Add(readTimeout))
		accept() // any server frame proves the hello was accepted
		if typ != websocket.TextMessage {
			continue
		}
		a.handle(ctx, w, data)
	}
}

// handle processes one server frame. Malformed or unknown frames are ignored.
func (a *agent) handle(ctx context.Context, w *wsWriter, data []byte) {
	var m inbound
	if err := json.Unmarshal(data, &m); err != nil {
		a.logf("link: ignoring malformed server frame (%d bytes)", len(data))
		return
	}
	switch m.T {
	case "enrolled":
		a.enrolled(m.Token)
	case "cmd":
		var r exec.Request
		if err := json.Unmarshal(data, &r); err != nil || r.ID == "" || len(r.ID) > 128 {
			a.logf("link: ignoring malformed cmd frame")
			return
		}
		a.command(ctx, r)
	case "pty_open":
		if a.d.PTY == nil {
			w.writeJSON(ptyFrame{T: "pty_close", SID: m.SID})
			return
		}
		sid := m.SID
		out := func(b []byte) {
			if b == nil {
				w.writeJSON(ptyFrame{T: "pty_close", SID: sid})
				return
			}
			for len(b) > 0 { // flow control: bounded frames, synchronous (a slow socket throttles the shell)
				n := min(len(b), exec.PTYChunk)
				if w.writeJSON(ptyFrame{T: "pty_data", SID: sid, Data: base64.StdEncoding.EncodeToString(b[:n])}) != nil {
					return
				}
				b = b[n:]
			}
		}
		if err := a.d.PTY.Open(sid, m.Cols, m.Rows, out); err != nil {
			msg := fmt.Sprintf("\r\n[agent: terminal tidak dapat dibuka: %v]\r\n", err)
			w.writeJSON(ptyFrame{T: "pty_data", SID: sid, Data: base64.StdEncoding.EncodeToString([]byte(msg))})
			w.writeJSON(ptyFrame{T: "pty_close", SID: sid})
		}
	case "pty_data":
		if a.d.PTY == nil {
			return
		}
		b, err := base64.StdEncoding.DecodeString(m.Data)
		if err != nil {
			a.logf("link: ignoring pty_data with invalid base64")
			return
		}
		a.d.PTY.Write(m.SID, b)
	case "pty_resize":
		if a.d.PTY != nil {
			a.d.PTY.Resize(m.SID, m.Cols, m.Rows)
		}
	case "pty_close":
		if a.d.PTY != nil {
			a.d.PTY.Close(m.SID)
		}
	default:
		a.logf("link: ignoring unknown server frame type %q", truncate(m.T, 32))
	}
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

func (a *agent) enrolled(tok string) {
	if !tokenRE.MatchString(tok) {
		a.logf("link: ignoring enrolled frame with an invalid token")
		return
	}
	a.mu.Lock()
	a.token = tok
	a.statePending = true
	a.mu.Unlock()
	a.logf("link: enrolled by the server")
	a.trySaveState()
}

// trySaveState persists a token that is not saved yet. A failure is logged every time (loudly:
// after an agent restart the enroll token no longer works for this station) and retried before
// the next hello and every stateRetryEvery while connected. The token itself is never logged.
func (a *agent) trySaveState() {
	a.mu.Lock()
	pending, tok := a.statePending, a.token
	a.mu.Unlock()
	if !pending {
		return
	}
	if err := a.d.SaveState(a.cfg.StatePath, tok); err != nil {
		a.logf("link: ERROR saving the station token to %s failed: %v (kept in memory, retrying; fix this before the agent restarts or the station must be re-enrolled)", a.cfg.StatePath, err)
		return
	}
	a.mu.Lock()
	if a.token == tok {
		a.statePending = false
	}
	a.mu.Unlock()
	a.logf("link: station token saved to %s", a.cfg.StatePath)
}

// command runs a cmd in the background; its result goes through the queue, so it survives a
// disconnect (and shutdown: the command is interrupted and its result still queued).
func (a *agent) command(ctx context.Context, r exec.Request) {
	emit := func(res exec.CmdResult) {
		res.T, res.ID = "cmd_result", r.ID
		a.push(res)
	}
	if a.d.Exec == nil {
		emit(exec.CmdResult{ExitCode: exec.ExitNotRun, Stderr: "agent: commands are not available"})
		return
	}
	select {
	case a.cmdSem <- struct{}{}:
	default:
		emit(exec.CmdResult{ExitCode: exec.ExitNotRun, Stderr: "agent: too many commands running"})
		return
	}
	a.cmdWG.Add(1)
	go func() {
		defer a.cmdWG.Done()
		defer func() { <-a.cmdSem }()
		a.d.Exec(ctx, r, emit)
	}()
}

// loadState returns the saved per-station token ("" if none or invalid).
func loadState(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	tok := strings.TrimSpace(string(b))
	if !tokenRE.MatchString(tok) {
		return "", errors.New("invalid token format") // never echo the content
	}
	return tok, nil
}

// saveState writes the token atomically: temp file (0600) in the same directory (0700), fsync,
// rename, directory fsync.
func saveState(path, tok string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".state-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	fail := func(err error) error {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Chmod(0o600); err != nil && !isWindows() {
		return fail(err)
	}
	if _, err := f.WriteString(tok + "\n"); err != nil {
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	if d, err := os.Open(dir); err == nil {
		d.Sync()
		d.Close()
	}
	return nil
}

func isWindows() bool { return runtime.GOOS == "windows" }
