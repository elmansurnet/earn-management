// Command earnapp-agent runs on each STB (as root, under systemd): it reports samples and events
// to the EarnApp Management server and executes its commands and terminal sessions.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	osexec "os/exec"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"earnapp-agent/internal/collect"
	"earnapp-agent/internal/events"
	"earnapp-agent/internal/exec"
	"earnapp-agent/internal/link"
	"earnapp-agent/internal/queue"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

const queueMax = 5 << 20 // 5 MB of buffered samples/events/results while offline

var ipProviders = []string{"https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"}

func main() {
	envPath := flag.String("env", "/etc/earnapp-agent.env", "env file with SERVER_URL, TOKEN, STATION")
	statePath := flag.String("state", link.DefaultStatePath, "per-STB token file (written on enrollment)")
	queuePath := flag.String("queue", "/var/lib/earnapp-agent/queue", "offline queue file")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	log.SetFlags(0) // journald adds timestamps
	if err := run(*envPath, *statePath, *queuePath); err != nil {
		log.Printf("earnapp-agent: %v", err)
		os.Exit(1)
	}
}

func run(envPath, statePath, queuePath string) error {
	cfg, err := loadConfig(envPath, os.Getenv)
	if err != nil {
		return err
	}
	log.Printf("earnapp-agent %s starting: %s", version, cfg)
	if err := os.MkdirAll(filepath.Dir(queuePath), 0o700); err != nil {
		return err
	}
	q, err := queue.Open(queuePath, queueMax)
	if err != nil {
		return fmt.Errorf("opening queue %s: %v", queuePath, err)
	}
	defer q.Close() // flushes the queue to disk

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	h := newHost(ctx, stop)
	evCh := make(chan events.Event, 64)
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); h.journal(ctx, evCh) }()
	go func() {
		defer wg.Done()
		events.PollTransitions(ctx, 15*time.Second, h.defaultRoute, "link_down", "link_up", evCh)
	}()
	go func() {
		defer wg.Done()
		events.PollTransitions(ctx, 30*time.Second, h.tailscaleUp, "tailscale_down", "tailscale_up", evCh)
	}()

	ptys := exec.NewPTYManager()
	executor := &exec.Executor{}
	err = link.Run(ctx, link.Config{URL: cfg.URL, Token: cfg.Token, Station: cfg.Station, StatePath: statePath, SampleEvery: h.sampleEvery}, link.Deps{
		Sample:  h.sample,
		Queue:   q,
		Events:  evCh,
		ShowID:  h.showID,
		Exec:    executor.Handle,
		PTY:     ptys,
		Version: version,
		Sleep:   h.sleep,
	})
	ptys.CloseAll()
	stop()
	wg.Wait()
	log.Printf("earnapp-agent: stopped")
	return err
}

// host is everything the agent reads from or probes on the STB. host_real.go (default build)
// wires the real host; host_fake.go (build tag fakecollect, integration tests only) wires
// deterministic fakes. Nil/zero fields mean the link package defaults.
type host struct {
	sample       func(ctx context.Context) any
	journal      func(ctx context.Context, out chan<- events.Event)
	defaultRoute func(ctx context.Context) bool
	tailscaleUp  func(ctx context.Context) bool
	showID       func(ctx context.Context) *string
	sampleEvery  time.Duration
	sleep        func(ctx context.Context, d time.Duration) error
}

func output(ctx context.Context, timeout time.Duration, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	out, err := osexec.CommandContext(ctx, name, args...).Output()
	return string(out), err
}

func showID(ctx context.Context) *string {
	out, err := output(ctx, 5*time.Second, "earnapp", "showid")
	if err != nil {
		return nil
	}
	return parseShowID(out)
}

func hasDefaultRoute(ctx context.Context) bool {
	out, err := output(ctx, 5*time.Second, "ip", "-4", "route", "show", "default")
	if err != nil {
		return false
	}
	_, _, ok := collect.ParseDefaultRoute(out)
	return ok
}

func tailscaleUp(ctx context.Context) bool {
	_, err := output(ctx, 10*time.Second, "tailscale", "status", "--self=true", "--peers=false")
	return err == nil
}

// runJournal feeds `journalctl -f -o json ...` (root: full journal access) to events.Watch and
// restarts it with back-off (5 s doubling to 60 s; reset after a minute of healthy running).
func runJournal(ctx context.Context, out chan<- events.Event) {
	delay := 5 * time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := watchJournalOnce(ctx, out)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			delay = 5 * time.Second
		}
		log.Printf("journal watcher ended (%v); restarting in %s", err, delay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, time.Minute)
	}
}

func watchJournalOnce(ctx context.Context, out chan<- events.Event) error {
	cmd := osexec.CommandContext(ctx, "journalctl", events.JournalArgs()...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	werr := events.Watch(ctx, stdout, out)
	_ = cmd.Process.Kill()
	cerr := cmd.Wait()
	if werr != nil {
		return werr
	}
	if cerr != nil {
		return cerr
	}
	return errors.New("journalctl exited")
}
