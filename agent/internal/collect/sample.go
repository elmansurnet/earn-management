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
	Get       func(url string) (string, error)
	Providers []string
	LocalIP   func() string
	DriverOf  func(iface string) string

	mu                  sync.Mutex
	prevIdle, prevTotal uint64
	havePrev            bool
	pubIP               *string
	pubAt               time.Time
}

// NewCollector returns a Collector for the real host.
func NewCollector(providers []string, get func(string) (string, error)) *Collector {
	return &Collector{FS: os.DirFS("/"), Run: ExecRunner, Get: get, Providers: providers, LocalIP: LocalIPv4, DriverOf: SysfsDriverOf}
}

// ExecRunner runs a command and returns its stdout.
func ExecRunner(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return string(out), err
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
	s := Sample{T: "sample", TS: time.Now().UnixMilli()}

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

func (c *Collector) publicIP(ctx context.Context) *string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pubIP != nil && time.Since(c.pubAt) < publicIPTTL {
		return c.pubIP
	}
	ip := PublicIP(ctx, c.Providers, c.Get)
	if ip != nil {
		c.pubIP, c.pubAt = ip, time.Now()
		return ip
	}
	return nil
}
