package events

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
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
	maxLine   = 1 << 20
)

// restartStopWindow: an earnapp_stop within this window of an earnapp_restart (either order) is
// the same incident and is not reported separately. A var so tests can shrink it.
var restartStopWindow = 10 * time.Second

var now = time.Now

// JournalArgs returns the arguments for journalctl (the caller runs `journalctl <args>` and feeds
// its stdout to Watch): follow only new entries, JSON output, restricted to the sources the
// classifier understands.
func JournalArgs() []string {
	return []string{"-f", "-n0", "-o", "json", "--no-pager",
		"_TRANSPORT=kernel", "+",
		"_SYSTEMD_UNIT=NetworkManager.service", "+",
		"_SYSTEMD_UNIT=tailscaled.service", "+",
		"_SYSTEMD_UNIT=earnapp.service", "+",
		"UNIT=earnapp.service"}
}

func truncate(s string) string {
	if len(s) <= maxDetail {
		return s
	}
	n := maxDetail
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

type entry struct {
	Message     json.RawMessage `json:"MESSAGE"`
	SystemdUnit string          `json:"_SYSTEMD_UNIT"`
	Ident       string          `json:"SYSLOG_IDENTIFIER"`
	Transport   string          `json:"_TRANSPORT"`
	Realtime    string          `json:"__REALTIME_TIMESTAMP"`
}

// message decodes MESSAGE, which journald emits as a string or (for non-UTF-8) an array of bytes.
func (e *entry) message() string {
	var s string
	if json.Unmarshal(e.Message, &s) == nil {
		return s
	}
	var arr []int
	if json.Unmarshal(e.Message, &arr) == nil {
		b := make([]byte, 0, len(arr))
		for _, v := range arr {
			if v < 0 || v > 255 {
				return ""
			}
			b = append(b, byte(v))
		}
		return string(b)
	}
	return ""
}

// unitOf maps a journal entry to the unit name the classifier's rules use.
func (e *entry) unitOf() string {
	switch {
	case e.Transport == "kernel":
		return "kernel"
	case e.Ident == "systemd" || e.SystemdUnit == "init.scope":
		return "systemd"
	case e.SystemdUnit != "":
		return strings.TrimSuffix(e.SystemdUnit, ".service")
	}
	return ""
}

func (e *entry) ts(fallback time.Time) int64 {
	if us, err := strconv.ParseInt(e.Realtime, 10, 64); err == nil && us > 0 {
		return us / 1000
	}
	return fallback.UnixMilli()
}

type lineMsg struct {
	b   []byte
	err error
}

// readLines splits r into lines; lines longer than maxLine are skipped (not fatal).
func readLines(ctx context.Context, r io.Reader, out chan<- lineMsg) {
	defer close(out)
	br := bufio.NewReaderSize(r, 64*1024)
	var buf []byte
	skipping := false
	send := func(m lineMsg) bool {
		select {
		case out <- m:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for {
		chunk, isPrefix, err := br.ReadLine()
		if err != nil {
			send(lineMsg{err: err})
			return
		}
		if skipping {
			skipping = isPrefix
			continue
		}
		if len(buf)+len(chunk) > maxLine {
			buf = buf[:0]
			skipping = isPrefix
			continue
		}
		buf = append(buf, chunk...)
		if !isPrefix {
			if !send(lineMsg{b: append([]byte(nil), buf...)}) {
				return
			}
			buf = buf[:0]
		}
	}
}

// Watch reads `journalctl -o json` lines (see JournalArgs) until EOF or ctx is done and emits one
// Event per classified entry. The same kind is suppressed for 5 s after it fired (log storms) and
// an earnapp_stop next to an earnapp_restart is folded into the restart. It returns nil on EOF or
// cancellation and the read error otherwise, so the caller can restart the journal process.
func Watch(ctx context.Context, journal io.Reader, out chan<- Event) error {
	lines := make(chan lineMsg)
	go readLines(ctx, journal, lines)

	last := map[string]time.Time{}
	var lastRestart time.Time
	var pending *Event
	var pendingAt time.Time

	emit := func(ev Event) bool {
		select {
		case out <- ev:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for {
		var timerC <-chan time.Time
		var timer *time.Timer
		if pending != nil {
			timer = time.NewTimer(time.Until(pendingAt.Add(restartStopWindow)))
			timerC = timer.C
		}
		stopTimer := func() {
			if timer != nil {
				timer.Stop()
			}
		}
		select {
		case <-ctx.Done():
			stopTimer()
			return nil
		case <-timerC:
			ev := *pending
			pending = nil
			if !emit(ev) {
				return nil
			}
		case m, ok := <-lines:
			stopTimer()
			if !ok || m.err != nil {
				if pending != nil {
					emit(*pending)
				}
				if !ok || errors.Is(m.err, io.EOF) {
					return nil
				}
				return m.err
			}
			var e entry
			if json.Unmarshal(m.b, &e) != nil {
				continue
			}
			msg := e.message()
			kind, ok := ClassifyLogLine(e.unitOf(), msg)
			if !ok {
				continue
			}
			t := now()
			if prev, seen := last[kind]; seen && t.Sub(prev) < debounce {
				continue
			}
			ev := Event{T: "event", TS: e.ts(t), Kind: kind, Detail: truncate(msg)}
			switch kind {
			case "earnapp_restart":
				lastRestart = t
				pending = nil // a stop belonging to this restart
			case "earnapp_stop":
				if !lastRestart.IsZero() && t.Sub(lastRestart) < restartStopWindow {
					continue
				}
				last[kind] = t
				pending, pendingAt = &ev, t
				continue
			}
			last[kind] = t
			if !emit(ev) {
				return nil
			}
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
