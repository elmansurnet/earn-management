// Package queue is a crash-safe, disk-backed FIFO of opaque messages.
//
// File format: repeated records [len uint32 BE][crc32(IEEE) of payload uint32 BE][payload].
// A truncated or corrupt trailing record is discarded on Open.
package queue

import (
	"bufio"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const hdr = 8

type item struct {
	seq  uint64
	data []byte
}

// Durability policy: appended records are written immediately and fsynced in batches (at most
// once per second while pushes continue), on Close, after every compaction/Drain rewrite (temp file
// fsynced, renamed, parent directory fsynced best effort). A power cut can therefore lose at most
// roughly the last second of pushes; it can never corrupt earlier records (a torn tail is dropped
// on the next Open).

const maxRecord = 1 << 20

// Queue is safe for concurrent use.
type Queue struct {
	path     string
	maxBytes int64

	mu       sync.Mutex
	f        *os.File
	items    []item
	size     int64
	seq      uint64
	dirty    bool
	lastSync time.Time

	// injectable for tests
	renameFn func(oldpath, newpath string) error
	writeFn  func(f *os.File, b []byte) (int, error)
	syncFn   func(f *os.File) error
	now      func() time.Time

	drainMu sync.Mutex // one Drain at a time; Push is never blocked by a slow send
}

func (q *Queue) recordCap() int64 {
	if q.maxBytes > 0 && q.maxBytes < maxRecord {
		return q.maxBytes
	}
	return maxRecord
}

// Open loads (or creates) the queue file, dropping a partial or corrupt trailing record.
func Open(path string, maxBytes int64) (*Queue, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	q := &Queue{path: path, maxBytes: maxBytes, renameFn: os.Rename, now: time.Now,
		writeFn: func(f *os.File, b []byte) (int, error) { return f.Write(b) },
		syncFn:  func(f *os.File) error { return f.Sync() }}
	q.lastSync = q.now()
	if err := q.load(); err != nil {
		return nil, err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.size > q.maxBytes && len(q.items) > 1 {
		if err := q.compactLocked(); err != nil {
			q.f.Close()
			return nil, err
		}
	}
	return q, nil
}

func (q *Queue) load() error {
	f, err := os.OpenFile(q.path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	fileSize := st.Size()
	r := bufio.NewReader(f)
	limit := q.recordCap()
	var good int64
	for {
		var h [hdr]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			break
		}
		n := int64(binary.BigEndian.Uint32(h[:4]))
		// never allocate on the word of a possibly corrupt length prefix
		if n > limit || good+hdr+n > fileSize {
			break
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(r, buf); err != nil {
			break
		}
		if crc32.ChecksumIEEE(buf) != binary.BigEndian.Uint32(h[4:]) {
			break
		}
		q.seq++
		q.items = append(q.items, item{q.seq, buf})
		good += hdr + n
	}
	q.f, q.size = f, good
	return q.repairLocked()
}

// repairLocked (re)opens the file if needed and cuts it back to q.size, discarding any torn tail.
func (q *Queue) repairLocked() error {
	if q.f == nil {
		f, err := os.OpenFile(q.path, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return err
		}
		q.f = f
	}
	if err := q.f.Truncate(q.size); err != nil {
		q.f.Close()
		q.f = nil
		return err
	}
	if _, err := q.f.Seek(q.size, io.SeekStart); err != nil {
		q.f.Close()
		q.f = nil
		return err
	}
	return nil
}

func record(msg []byte) []byte {
	b := make([]byte, hdr+len(msg))
	binary.BigEndian.PutUint32(b[:4], uint32(len(msg)))
	binary.BigEndian.PutUint32(b[4:8], crc32.ChecksumIEEE(msg))
	copy(b[hdr:], msg)
	return b
}

func (q *Queue) syncLocked() error {
	if q.f == nil || !q.dirty {
		return nil
	}
	if err := q.syncFn(q.f); err != nil {
		return err
	}
	q.dirty = false
	q.lastSync = q.now()
	return nil
}

// Push appends msg; when the file would exceed maxBytes the oldest messages are dropped
// (the newest message is always kept). Messages larger than min(1 MiB, maxBytes) are rejected.
func (q *Queue) Push(msg []byte) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if int64(len(msg)) > q.recordCap() {
		return errors.New("queue: message too large")
	}
	if q.f == nil {
		if err := q.repairLocked(); err != nil {
			return err
		}
	}
	rec := record(msg)
	n, err := q.writeFn(q.f, rec)
	if err == nil && n != len(rec) {
		err = io.ErrShortWrite
	}
	if err != nil {
		_ = q.repairLocked() // cut the partial record away; on failure the next Push retries
		return err
	}
	q.dirty = true
	q.seq++
	q.items = append(q.items, item{q.seq, append([]byte(nil), msg...)})
	q.size += int64(len(rec))
	if q.size > q.maxBytes && len(q.items) > 1 {
		return q.compactLocked()
	}
	if q.now().Sub(q.lastSync) >= time.Second {
		return q.syncLocked()
	}
	return nil
}

// compactLocked drops oldest items until size <= maxBytes (keeping at least one) and rewrites the
// file. On failure nothing is dropped from memory (it still matches the file).
func (q *Queue) compactLocked() error {
	keep, size := q.items, q.size
	for size > q.maxBytes && len(keep) > 1 {
		size -= hdr + int64(len(keep[0].data))
		keep = keep[1:]
	}
	return q.rewriteLocked(keep)
}

// rewriteLocked atomically replaces the file with items. State (q.items/q.size) changes only once
// the rename has succeeded; if it fails the old file stays open and authoritative.
func (q *Queue) rewriteLocked(items []item) error {
	tmp := q.path + ".tmp"
	t, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(t)
	var size int64
	for _, it := range items {
		rec := record(it.data)
		if _, err := w.Write(rec); err != nil {
			t.Close()
			os.Remove(tmp)
			return err
		}
		size += int64(len(rec))
	}
	if err := w.Flush(); err != nil {
		t.Close()
		os.Remove(tmp)
		return err
	}
	if err := q.syncFn(t); err != nil {
		t.Close()
		os.Remove(tmp)
		return err
	}
	t.Close()
	if q.f != nil { // Windows cannot rename over an open file
		q.f.Close()
		q.f = nil
	}
	if err := q.renameFn(tmp, q.path); err != nil {
		os.Remove(tmp)
		_ = q.repairLocked() // keep using the old file
		return err
	}
	syncDir(filepath.Dir(q.path))
	q.items, q.size, q.dirty, q.lastSync = items, size, false, q.now()
	return q.repairLocked()
}

// syncDir fsyncs a directory so a rename survives power loss (best effort; unsupported on Windows).
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		d.Sync()
		d.Close()
	}
}

// Len returns the number of queued messages.
func (q *Queue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.items)
}

// Drain sends queued messages oldest first and removes only those send accepted. It stops at the
// first error (returned). Messages pushed during a Drain stay queued.
func (q *Queue) Drain(send func(msg []byte) error) error {
	q.drainMu.Lock()
	defer q.drainMu.Unlock()

	q.mu.Lock()
	snap := append([]item(nil), q.items...)
	q.mu.Unlock()

	var lastSent uint64
	var sendErr error
	for _, it := range snap {
		if err := send(it.data); err != nil {
			sendErr = err
			break
		}
		lastSent = it.seq
	}
	if lastSent == 0 {
		return sendErr
	}

	q.mu.Lock()
	defer q.mu.Unlock()
	i := 0
	for i < len(q.items) && q.items[i].seq <= lastSent {
		i++
	}
	if err := q.rewriteLocked(q.items[i:]); err != nil {
		return err // memory still matches disk; the messages will be sent again
	}
	return sendErr
}

// Close releases the file.
func (q *Queue) Close() error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.f == nil {
		return nil
	}
	serr := q.syncLocked()
	err := q.f.Close()
	q.f = nil
	if serr != nil {
		return serr
	}
	return err
}
