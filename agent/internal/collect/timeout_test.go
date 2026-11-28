package collect

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"
)

// TestHelperBlockingProcess is not a real test: NewExecRunner's test re-executes the test binary
// with EARNAPP_COLLECT_HELPER=block to get a child process that hangs (like a stuck nmcli).
func TestHelperBlockingProcess(t *testing.T) {
	if os.Getenv("EARNAPP_COLLECT_HELPER") != "block" {
		t.Skip("helper process only")
	}
	time.Sleep(60 * time.Second)
	os.Exit(0)
}

func TestNewExecRunnerKillsHungCommand(t *testing.T) {
	t.Setenv("EARNAPP_COLLECT_HELPER", "block")
	run := NewExecRunner(200 * time.Millisecond)
	start := time.Now()
	_, err := run(context.Background(), os.Args[0], "-test.run=^TestHelperBlockingProcess$")
	el := time.Since(start)
	if err == nil {
		t.Fatal("hung command: want an error")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, want context.DeadlineExceeded", err)
	}
	if el > 5*time.Second {
		t.Fatalf("hung command returned after %v, want about 200ms", el)
	}
}

func TestExecRunnerHasBound(t *testing.T) {
	if RunTimeout != 5*time.Second {
		t.Fatalf("RunTimeout = %v, want 5s", RunTimeout)
	}
}

// A Runner that blocks until its context ends (what a hung nmcli/systemctl does under
// exec.CommandContext). With a per-call deadline the sample still returns, and the next one too.
func TestSampleReturnsWhenHostCommandsHang(t *testing.T) {
	var calls atomic.Int32
	blocking := func(ctx context.Context, name string, args ...string) (string, error) {
		calls.Add(1)
		<-ctx.Done()
		return "", ctx.Err()
	}
	c := &Collector{
		FS:        fstest.MapFS{"proc/uptime": {Data: []byte("100.0 50.0\n")}},
		Run:       TimeoutRunner(blocking, 50*time.Millisecond),
		Get:       func(context.Context, string) (string, error) { return "", errors.New("x") },
		Providers: []string{"p"},
		LocalIP:   func() string { return "192.168.1.2" },
		DriverOf:  func(string) string { return "" },
	}
	for i := 0; i < 2; i++ {
		before := calls.Load()
		done := make(chan Sample, 1)
		start := time.Now()
		go func() { done <- c.Sample(context.Background()) }() // the sampler's long-lived context
		select {
		case s := <-done:
			if s.UptimeS != 100 || s.EarnappActive {
				t.Errorf("sample %d: uptime %d active %v", i, s.UptimeS, s.EarnappActive)
			}
			if calls.Load() == before {
				t.Errorf("sample %d: no host command was run", i)
			}
			t.Logf("sample %d returned in %v after %d hung commands", i, time.Since(start), calls.Load()-before)
		case <-time.After(5 * time.Second):
			t.Fatalf("sample %d blocked on hung host commands", i)
		}
	}
}
