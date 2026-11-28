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
)

const hdr = 8

type item struct {
	seq  uint64
	data []byte
}

// Queue is safe for concurrent use.
type Queue struct {
	path     string
	maxBytes int64

	mu    sync.Mutex
	f     *os.File
	items []item
	size  int64
	seq   uint64

	drainMu sync.Mutex // one Drain at a time; Push is never blocked by a slow send
}

// Open loads (or creates) the queue file, dropping a partial trailing record.
func Open(path string, maxBytes int64) (*Queue, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	q := &Queue{path: path, maxBytes: maxBytes}
	if err := q.load(); err != nil {
		return nil, err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.size > q.maxBytes {
		if err := q.compactLocked(); err != nil {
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
	r := bufio.NewReader(f)
	var good int64
	for {
		var h [hdr]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			break
		}
		n := binary.BigEndian.Uint32(h[:4])
		if int64(n) > 1<<30 {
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
		good += hdr + int64(n)
	}
	if st, err := f.Stat(); err == nil && st.Size() != good {
		if err := f.Truncate(good); err != nil {
			f.Close()
			return err
		}
	}
	if _, err := f.Seek(good, io.SeekStart); err != nil {
		f.Close()
		return err
	}
	q.f, q.size = f, good
	return nil
}

func record(msg []byte) []byte {
	b := make([]byte, hdr+len(msg))
	binary.BigEndian.PutUint32(b[:4], uint32(len(msg)))
	binary.BigEndian.PutUint32(b[4:8], crc32.ChecksumIEEE(msg))
	copy(b[hdr:], msg)
	return b
}

// Push appends msg; when the file would exceed maxBytes the oldest messages are dropped
// (the newest message is always kept).
func (q *Queue) Push(msg []byte) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.f == nil {
		return errors.New("queue closed")
	}
	rec := record(msg)
	if _, err := q.f.Write(rec); err != nil {
		return err
	}
	q.seq++
	q.items = append(q.items, item{q.seq, append([]byte(nil), msg...)})
	q.size += int64(len(rec))
	if q.size > q.maxBytes && len(q.items) > 1 {
		return q.compactLocked()
	}
	return nil
}

// compactLocked drops oldest items until size <= maxBytes (keeping at least one) and rewrites the file.
func (q *Queue) compactLocked() error {
	for q.size > q.maxBytes && len(q.items) > 1 {
		q.size -= hdr + int64(len(q.items[0].data))
		q.items = q.items[1:]
	}
	return q.rewriteLocked()
}

func (q *Queue) rewriteLocked() error {
	tmp := q.path + ".tmp"
	t, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(t)
	var size int64
	for _, it := range q.items {
		rec := record(it.data)
		if _, err := w.Write(rec); err != nil {
			t.Close()
			return err
		}
		size += int64(len(rec))
	}
	if err := w.Flush(); err != nil {
		t.Close()
		return err
	}
	if err := t.Sync(); err != nil {
		t.Close()
		return err
	}
	t.Close()
	if q.f != nil {
		q.f.Close()
		q.f = nil
	}
	if err := os.Rename(tmp, q.path); err != nil {
		return err
	}
	f, err := os.OpenFile(q.path, os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		f.Close()
		return err
	}
	q.f, q.size = f, size
	return nil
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
		q.size -= hdr + int64(len(q.items[i].data))
		i++
	}
	q.items = q.items[i:]
	if q.f == nil {
		return errors.New("queue closed")
	}
	if err := q.rewriteLocked(); err != nil {
		return err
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
	err := q.f.Close()
	q.f = nil
	return err
}
