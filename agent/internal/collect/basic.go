// Package collect gathers STB metrics. Parsers are pure; anything touching the
// host goes through injectable interfaces (fs.FS, Runner, DriverOf).
package collect

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

// Runner runs an external command and returns its stdout.
type Runner func(ctx context.Context, name string, args ...string) (string, error)

// ParseProcStat parses the aggregate "cpu" line of /proc/stat. idle includes iowait.
func ParseProcStat(text string) (idle, total uint64, err error) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 || f[0] != "cpu" {
			continue
		}
		var vals []uint64
		for i, s := range f[1:] {
			if i >= 8 {
				break
			}
			v, perr := strconv.ParseUint(s, 10, 64)
			if perr != nil {
				return 0, 0, perr
			}
			vals = append(vals, v)
			total += v
		}
		idle = vals[3]
		if len(vals) > 4 {
			idle += vals[4]
		}
		return idle, total, nil
	}
	return 0, 0, errors.New("no cpu line in /proc/stat")
}

// CPUPercent returns busy percentage (0-100) between two /proc/stat readings.
func CPUPercent(prevIdle, prevTotal, idle, total uint64) float64 {
	if total <= prevTotal || idle < prevIdle {
		return 0
	}
	dt := float64(total - prevTotal)
	di := float64(idle - prevIdle)
	if di > dt {
		return 0
	}
	return (dt - di) / dt * 100
}

// ParseThermal converts a thermal_zone temp (millidegrees) to Celsius.
func ParseThermal(text string) (float64, error) {
	v, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	if err != nil {
		return 0, err
	}
	return v / 1000, nil
}

// ParseUptime parses /proc/uptime into whole seconds.
func ParseUptime(text string) (int64, error) {
	f := strings.Fields(text)
	if len(f) == 0 {
		return 0, errors.New("empty uptime")
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil {
		return 0, err
	}
	return int64(v), nil
}

// PublicIP asks each provider in turn; nil when all fail or answer with a non-IP.
func PublicIP(ctx context.Context, providers []string, get func(ctx context.Context, url string) (string, error)) *string {
	for _, p := range providers {
		if ctx.Err() != nil {
			return nil
		}
		body, err := get(ctx, p)
		if err != nil {
			continue
		}
		s := strings.TrimSpace(body)
		if net.ParseIP(s) != nil {
			return &s
		}
	}
	return nil
}

// HTTPGetter returns a context-aware GET that requires status 200 and reads at most 64 bytes.
func HTTPGetter(timeout time.Duration) func(ctx context.Context, url string) (string, error) {
	client := &http.Client{Timeout: timeout}
	return func(ctx context.Context, url string) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return "", err
		}
		resp, err := client.Do(req)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return "", fmt.Errorf("GET %s: status %d", url, resp.StatusCode)
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, 64))
		return string(b), err
	}
}

// LocalIPv4 returns the first IPv4 address of an up, non-loopback interface ("" if none).
func LocalIPv4() string {
	ifs, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, ifc := range ifs {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				if v4 := ipn.IP.To4(); v4 != nil {
					return v4.String()
				}
			}
		}
	}
	return ""
}

// EarnappState reports whether the earnapp unit is active and for how long (seconds).
// runner receives the systemctl arguments.
func EarnappState(runner func(args ...string) (string, error)) (active bool, sinceSeconds *int64) {
	return earnappState(runner, hostUptime())
}

func earnappState(runner func(args ...string) (string, error), uptime float64) (bool, *int64) {
	out, err := runner("show", "earnapp", "-p", "ActiveState", "-p", "ActiveEnterTimestampMonotonic")
	if err != nil {
		return false, nil
	}
	var state string
	var mono int64 = -1
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "ActiveState":
			state = v
		case "ActiveEnterTimestampMonotonic":
			if n, e := strconv.ParseInt(v, 10, 64); e == nil {
				mono = n
			}
		}
	}
	if state != "active" {
		return false, nil
	}
	if mono <= 0 || uptime <= 0 {
		return true, nil
	}
	d := int64(uptime - float64(mono)/1e6)
	if d < 0 {
		d = 0
	}
	return true, &d
}

// hostUptime reads /proc/uptime (0 when unavailable, e.g. not on Linux).
func hostUptime() float64 {
	b, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return v
}
