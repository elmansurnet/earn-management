package exec

import (
	"errors"
	"io"
	"regexp"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// MaxPTYSessions is the number of concurrent terminal sessions per agent.
	MaxPTYSessions = 4
	// DefaultIdleTimeout closes a session without input or output for this long.
	DefaultIdleTimeout = 30 * time.Minute
	// PTYChunk is the largest output chunk handed to `out` (one pty_data frame).
	PTYChunk   = 16 * 1024
	ptyInQueue = 256
)

var sidRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// ptyProc is a started process attached to a pseudo-terminal (platform specific).
type ptyProc interface {
	io.ReadWriter
	Resize(cols, rows int) error
	// Kill kills the process group (idempotent).
	Kill()
	// Wait reaps the process and releases the terminal (call once, after reading ended).
	Wait()
}

// PTYManager runs interactive shells for the server's terminal. Sessions end on Close, on
// process exit, after IdleTimeout and on CloseAll (the link calls it when the connection drops).
type PTYManager struct {
	Shell       []string      // default: bash -l
	IdleTimeout time.Duration // default: DefaultIdleTimeout

	mu       sync.Mutex
	sessions map[string]*ptySession
}

type ptySession struct {
	proc     ptyProc
	in       chan []byte
	done     chan struct{}
	once     sync.Once
	lastUsed atomic.Int64 // unix nanos
}

// NewPTYManager returns an empty manager.
func NewPTYManager() *PTYManager {
	return &PTYManager{sessions: map[string]*ptySession{}}
}

func clampDim(v, def int) int {
	if v <= 0 {
		return def
	}
	if v > 1000 {
		return 1000
	}
	return v
}

func (s *ptySession) touch() { s.lastUsed.Store(time.Now().UnixNano()) }

func (s *ptySession) stop() {
	s.once.Do(func() {
		close(s.done)
		s.proc.Kill()
	})
}

// Open starts a shell for sid. out receives output chunks (at most PTYChunk bytes; out may block,
// which throttles the shell: flow control) and finally out(nil) once the session has ended.
func (m *PTYManager) Open(sid string, cols, rows int, out func(data []byte)) error {
	if !sidRE.MatchString(sid) {
		return errors.New("pty: invalid session id")
	}
	shell := m.Shell
	if len(shell) == 0 {
		shell = []string{"bash", "-l"}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions == nil {
		m.sessions = map[string]*ptySession{}
	}
	if _, dup := m.sessions[sid]; dup {
		return errors.New("pty: session id already open")
	}
	if len(m.sessions) >= MaxPTYSessions {
		return errors.New("pty: too many sessions")
	}
	proc, err := startPTY(shell, clampDim(cols, 80), clampDim(rows, 24))
	if err != nil {
		return err
	}
	s := &ptySession{proc: proc, in: make(chan []byte, ptyInQueue), done: make(chan struct{})}
	s.touch()
	m.sessions[sid] = s

	idle := m.IdleTimeout
	if idle <= 0 {
		idle = DefaultIdleTimeout
	}
	go func() { // reader: the only caller of out
		buf := make([]byte, PTYChunk)
		for {
			n, err := proc.Read(buf)
			if n > 0 {
				s.touch()
				out(append([]byte(nil), buf[:n]...))
			}
			if err != nil {
				break
			}
		}
		s.stop()
		proc.Wait()
		m.mu.Lock()
		if m.sessions[sid] == s {
			delete(m.sessions, sid)
		}
		m.mu.Unlock()
		out(nil)
	}()
	go func() { // writer: input never blocks the caller (the link's read loop)
		for {
			select {
			case <-s.done:
				return
			case d := <-s.in:
				s.touch()
				if _, err := proc.Write(d); err != nil {
					s.stop()
					return
				}
			}
		}
	}()
	go func() { // idle watchdog
		t := time.NewTicker(idle / 4)
		defer t.Stop()
		for {
			select {
			case <-s.done:
				return
			case <-t.C:
				if time.Since(time.Unix(0, s.lastUsed.Load())) >= idle {
					s.stop()
					return
				}
			}
		}
	}()
	return nil
}

func (m *PTYManager) get(sid string) *ptySession {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[sid]
}

// Write sends input to the session (dropped when its input queue is full or it is unknown).
func (m *PTYManager) Write(sid string, data []byte) {
	s := m.get(sid)
	if s == nil || len(data) == 0 {
		return
	}
	select {
	case s.in <- append([]byte(nil), data...):
	case <-s.done:
	default:
	}
}

// Resize changes the terminal size.
func (m *PTYManager) Resize(sid string, cols, rows int) {
	if s := m.get(sid); s != nil {
		s.touch()
		_ = s.proc.Resize(clampDim(cols, 80), clampDim(rows, 24))
	}
}

// Close kills the session's process group; out(nil) follows once it is gone.
func (m *PTYManager) Close(sid string) {
	if s := m.get(sid); s != nil {
		s.stop()
	}
}

// CloseAll ends every session (connection lost, shutdown).
func (m *PTYManager) CloseAll() {
	m.mu.Lock()
	all := make([]*ptySession, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	for _, s := range all {
		s.stop()
	}
}

// Count returns the number of live sessions.
func (m *PTYManager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sessions)
}
