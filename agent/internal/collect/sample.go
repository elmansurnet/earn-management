package collect

import (
	"context"
	"io/fs"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Sample is the JSON frame sent to the server (field names match server/src/protocol.ts).
type Sample struct {
	T             string    `json:"t"`
	TS            int64     `json:"ts"` // epoch milliseconds when the sample was taken
	CPUPct        float64   `json:"cpu_pct"`
	TempC         *float64  `json:"temp_c"`
	UptimeS       int64     `json:"uptime_s"`
	LocalIP       string    `json:"local_ip"`
	PublicIP      *string   `json:"public_ip"`
	EarnappActive bool      `json:"earnapp_active"`
	EarnappSinceS *int64    `json:"earnapp_since_s"` // duration in seconds
	Link          *LinkInfo `json:"link,omitempty"`
}

const publicIPTTL = 5 * time.Minute

// Collector builds Samples. All host access is injectable; NewCollector wires the real host.
type Collector struct {
	FS        fs.FS // rooted at "/"
	Run       Runner
	Get       func(ctx context.Context, url string) (string, error)
	Now       func() time.Time // clock for caching/back-off (default time.Now)
	Providers []string
	LocalIP   func() string
	DriverOf  func(iface string) string

	mu                  sync.Mutex
	prevIdle, prevTotal uint64
	havePrev            bool
	pubIP               *string
	pubAt               time.Time
	pubFailUntil        time.Time
}

// NewCollector returns a Collector for the real host.
func NewCollector(providers []string, get func(context.Context, string) (string, error)) *Collector {
	return &Collector{FS: os.DirFS("/"), Run: ExecRunner, Get: get, Providers: providers, LocalIP: LocalIPv4, DriverOf: SysfsDriverOf}
}

// RunTimeout bounds every host command of the sampler (systemctl, ip, iw, nmcli). The sampler is
// one long-lived goroutine: without a bound, one hung nmcli/systemctl (e.g. during a
// NetworkManager restart) would stop all samples while the socket stays up.
const RunTimeout = 5 * time.Second

// ExecRunner runs a command and returns its stdout; the process is killed after RunTimeout.
func ExecRunner(ctx context.Context, name string, args ...string) (string, error) {
	return NewExecRunner(RunTimeout)(ctx, name, args...)
}

// NewExecRunner returns a Runner that executes real commands, each bounded by timeout: on expiry
// the process is killed and Wait gives up on its output pipes shortly after (a grandchild that
// keeps stdout open cannot block us either).
func NewExecRunner(timeout time.Duration) Runner {
	return func(ctx context.Context, name string, args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, name, args...)
		cmd.WaitDelay = time.Second
		out, err := cmd.Output()
		if ctx.Err() != nil && err != nil {
			err = ctx.Err()
		}
		return string(out), err
	}
}

// TimeoutRunner wraps run so that every call gets its own deadline of d (the wrapped Runner must
// honour its context, as NewExecRunner's commands do).
func TimeoutRunner(run Runner, d time.Duration) Runner {
	return func(ctx context.Context, name string, args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, d)
		defer cancel()
		return run(ctx, name, args...)
	}
}

func (c *Collector) read(name string) string {
	b, err := fs.ReadFile(c.FS, name)
	if err != nil {
		return ""
	}
	return string(b)
}

// Sample takes one measurement. Failing sources give zero values / nil, never an error.
func (c *Collector) Sample(ctx context.Context) Sample {
	s := Sample{T: "sample", TS: c.clock().UnixMilli()}

	if idle, total, err := ParseProcStat(c.read("proc/stat")); err == nil {
		c.mu.Lock()
		if c.havePrev {
			s.CPUPct = CPUPercent(c.prevIdle, c.prevTotal, idle, total)
		} else {
			s.CPUPct = CPUPercent(0, 0, idle, total)
		}
		c.prevIdle, c.prevTotal, c.havePrev = idle, total, true
		c.mu.Unlock()
	}
	if t, err := ParseThermal(c.read("sys/class/thermal/thermal_zone0/temp")); err == nil {
		s.TempC = &t
	}
	var uptimeF float64
	if up, err := ParseUptime(c.read("proc/uptime")); err == nil {
		s.UptimeS = up
		uptimeF = float64(up)
		if f := strings.Fields(c.read("proc/uptime")); len(f) > 0 {
			if v, e := strconv.ParseFloat(f[0], 64); e == nil {
				uptimeF = v
			}
		}
	}
	if c.LocalIP != nil {
		s.LocalIP = c.LocalIP()
	}
	s.PublicIP = c.publicIP(ctx)
	s.EarnappActive, s.EarnappSinceS = earnappState(func(args ...string) (string, error) {
		return c.Run(ctx, "systemctl", args...)
	}, uptimeF)
	s.Link = LinkOf(ctx, LinkDeps{Run: c.Run, FS: c.FS, Now: time.Now, DriverOf: c.DriverOf})
	return s
}

const publicIPBackoff = 60 * time.Second

func (c *Collector) clock() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// publicIP returns the cached IP (at most publicIPTTL old); after all providers fail it does not
// try again for publicIPBackoff. The network call runs without holding c.mu.
func (c *Collector) publicIP(ctx context.Context) *string {
	now := c.clock()
	c.mu.Lock()
	if c.pubIP != nil && now.Sub(c.pubAt) < publicIPTTL {
		ip := c.pubIP
		c.mu.Unlock()
		return ip
	}
	if now.Before(c.pubFailUntil) {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()

	ip := PublicIP(ctx, c.Providers, c.Get)

	c.mu.Lock()
	defer c.mu.Unlock()
	if ip == nil {
		c.pubIP = nil
		c.pubFailUntil = c.clock().Add(publicIPBackoff)
		return nil
	}
	c.pubIP, c.pubAt, c.pubFailUntil = ip, c.clock(), time.Time{}
	return ip
}
