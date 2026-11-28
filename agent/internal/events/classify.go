// Package events classifies journal lines into the EventKinds the server accepts.
package events

import (
	"regexp"
	"strings"
)

type rule struct {
	kind  string
	units map[string]bool // allowed units; "" = unknown unit (journalctl -o cat carries none)
	re    *regexp.Regexp
}

func set(u ...string) map[string]bool {
	m := map[string]bool{}
	for _, x := range u {
		m[x] = true
	}
	return m
}

var (
	unitsSystemd = set("", "systemd")
	unitsNM      = set("", "NetworkManager")
	unitsTS      = set("", "tailscaled")

	// Interfaces that are not the uplink and would only produce noise.
	ignoredDev = regexp.MustCompile(`device \((lo|tailscale0|docker\d*|veth\w*|br-\w+)\)`)
)

// Order matters only between rules with overlapping units; patterns are anchored to distinctive text.
var rules = []rule{
	{"oom", set("", "kernel", "systemd", "systemd-oomd"), regexp.MustCompile(`Out of memory: Kill(ed)? process \d+|oom-kill:|invoked oom-killer`)},
	{"dns_fail", set("", "earnapp"), regexp.MustCompile(`no such host|Temporary failure in name resolution|lookup [^ ]+ on [^ ]+: server misbehaving`)},
	{"earnapp_restart", unitsSystemd, regexp.MustCompile(`earnapp\.service: Scheduled restart job`)},
	{"earnapp_stop", unitsSystemd, regexp.MustCompile(`earnapp\.service: (Stopped|Deactivated successfully|Failed with result)|Stopped earnapp\.service`)},
	{"link_down", unitsNM, regexp.MustCompile(`device \([^)]+\): (carrier: link disconnected|state change: \w[\w-]* -> (disconnected|unavailable))`)},
	{"link_up", unitsNM, regexp.MustCompile(`device \([^)]+\): (carrier: link connected|state change: \w[\w-]* -> activated)`)},
	{"tailscale_down", unitsTS, regexp.MustCompile(`health\(warnable=[^)]*\): error|Tailscale is offline`)},
	{"tailscale_up", unitsTS, regexp.MustCompile(`health\(warnable=[^)]*\): ok|Tailscale is online`)},
}

// ClassifyLogLine maps a journal line from `unit` ("" when unknown) to an EventKind.
// `link_mode` is server-only and is never returned.
func ClassifyLogLine(unit string, line string) (kind string, ok bool) {
	line = strings.TrimSpace(line)
	if line == "" {
		return "", false
	}
	for _, r := range rules {
		if !r.units[unit] || !r.re.MatchString(line) {
			continue
		}
		if (r.kind == "link_down" || r.kind == "link_up") && ignoredDev.MatchString(line) {
			continue
		}
		return r.kind, true
	}
	return "", false
}
