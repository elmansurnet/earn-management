//go:build linux

package exec

import (
	"os"
	osexec "os/exec"
	"sync"
	"syscall"

	"github.com/creack/pty"
)

type linuxPTY struct {
	f    *os.File
	cmd  *osexec.Cmd
	once sync.Once
}

// startPTY starts argv as a session leader (own process group) on a new pseudo-terminal.
func startPTY(argv []string, cols, rows int) (ptyProc, error) {
	cmd := osexec.Command(argv[0], argv[1:]...)
	cmd.Env = commandEnv("xterm-256color")
	cmd.Dir = "/"
	if home := os.Getenv("HOME"); home != "" {
		cmd.Dir = home
	} else if st, err := os.Stat("/root"); err == nil && st.IsDir() {
		cmd.Dir = "/root"
	}
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, err
	}
	return &linuxPTY{f: f, cmd: cmd}, nil
}

func (p *linuxPTY) Read(b []byte) (int, error)  { return p.f.Read(b) }
func (p *linuxPTY) Write(b []byte) (int, error) { return p.f.Write(b) }

func (p *linuxPTY) Resize(cols, rows int) error {
	return pty.Setsize(p.f, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// Kill sends SIGKILL to the session's process group (pty.Start makes the shell a session leader,
// so its pgid is its pid): background jobs started in the terminal die with it.
func (p *linuxPTY) Kill() {
	p.once.Do(func() {
		if p.cmd.Process != nil {
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		}
	})
}

func (p *linuxPTY) Wait() {
	_ = p.cmd.Wait()
	_ = p.f.Close()
}
