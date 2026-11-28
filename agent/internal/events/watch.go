package events

import (
	"bufio"
	"context"
	"io"
	"time"
)

// Event is the JSON frame for the server (`ts` = epoch milliseconds of the occurrence).
type Event struct {
	T      string `json:"t"`
	TS     int64  `json:"ts"`
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
}

const (
	debounce  = 5 * time.Second
	maxDetail = 512
)

var now = time.Now

func truncate(s string) string {
	if len(s) > maxDetail {
		return s[:maxDetail]
	}
	return s
}

// Watch reads journal lines (journalctl -f -o cat) until EOF or ctx is done and emits one Event
// per classified line. The same kind is suppressed for 5 s after it fired (log storms).
func Watch(ctx context.Context, journal io.Reader, out chan<- Event) {
	sc := bufio.NewScanner(journal)
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	last := map[string]time.Time{}
	for sc.Scan() {
		if ctx.Err() != nil {
			return
		}
		line := sc.Text()
		kind, ok := ClassifyLogLine("", line)
		if !ok {
			continue
		}
		t := now()
		if prev, seen := last[kind]; seen && t.Sub(prev) < debounce {
			continue
		}
		last[kind] = t
		ev := Event{T: "event", TS: t.UnixMilli(), Kind: kind, Detail: truncate(line)}
		select {
		case out <- ev:
		case <-ctx.Done():
			return
		}
	}
}

// PollTransitions calls probe every interval and emits downKind / upKind on each state change
// (the first probe only sets the baseline). Used for the link and Tailscale monitors.
func PollTransitions(ctx context.Context, interval time.Duration, probe func(context.Context) bool, downKind, upKind string, out chan<- Event) {
	t := time.NewTicker(interval)
	defer t.Stop()
	var prev, have bool
	for {
		cur := probe(ctx)
		if have && cur != prev {
			kind := downKind
			if cur {
				kind = upKind
			}
			select {
			case out <- Event{T: "event", TS: now().UnixMilli(), Kind: kind, Detail: "state changed"}:
			case <-ctx.Done():
				return
			}
		}
		prev, have = cur, true
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
