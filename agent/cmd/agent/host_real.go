//go:build !fakecollect

package main

import (
	"context"
	"time"

	"earnapp-agent/internal/collect"
)

// newHost wires the real STB: /proc, /sys, systemctl, nmcli/iw, journalctl, `earnapp showid`.
// The production build contains no fake code paths and reads no test switches.
func newHost(ctx context.Context, stop context.CancelFunc) host {
	col := collect.NewCollector(ipProviders, collect.HTTPGetter(5*time.Second))
	return host{
		sample:       func(ctx context.Context) any { return col.Sample(ctx) },
		journal:      runJournal,
		defaultRoute: hasDefaultRoute,
		tailscaleUp:  tailscaleUp,
		showID:       showID,
	}
}
