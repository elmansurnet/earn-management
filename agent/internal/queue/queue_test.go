package queue

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func open(t *testing.T, max int64) (*Queue, string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "q.bin")
	q, err := Open(p, max)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { q.Close() })
	return q, p
}

func collect(q *Queue) []string {
	var got []string
	q.Drain(func(m []byte) error { got = append(got, string(m)); return nil })
	return got
}

func TestDrainOrder(t *testing.T) {
	q, _ := open(t, 1<<20)
	for _, m := range []string{"a", "b", "c"} {
		if err := q.Push([]byte(m)); err != nil {
			t.Fatal(err)
		}
	}
	if q.Len() != 3 {
		t.Fatalf("len %d", q.Len())
	}
	got := collect(q)
	if fmt.Sprint(got) != "[a b c]" || q.Len() != 0 {
		t.Fatalf("%v len %d", got, q.Len())
	}
}

func TestDrainFailureKeepsRest(t *testing.T) {
	q, _ := open(t, 1<<20)
	for _, m := range []string{"a", "b", "c"} {
		q.Push([]byte(m))
	}
	n := 0
	err := q.Drain(func(m []byte) error {
		n++
		if n == 2 {
			return errors.New("net down")
		}
		return nil
	})
	if err == nil {
		t.Fatal("expected error")
	}
	if q.Len() != 2 {
		t.Fatalf("len %d", q.Len())
	}
	if got := collect(q); fmt.Sprint(got) != "[b c]" {
		t.Fatalf("%v", got)
	}
}

func TestMaxBytesDropsOldest(t *testing.T) {
	q, _ := open(t, 100)
	for i := 0; i < 10; i++ {
		msg := fmt.Sprintf("%02d", i) + string(make([]byte, 28))
		if err := q.Push([]byte(msg)); err != nil {
			t.Fatal(err)
		}
	}
	got := collect(q)
	if len(got) == 0 || len(got) >= 10 {
		t.Fatalf("len %d", len(got))
	}
	if got[0][:2] == "00" {
		t.Fatal("oldest message must be dropped")
	}
	if got[len(got)-1][:2] != "09" {
		t.Fatalf("newest must be kept: %q", got[len(got)-1][:2])
	}
}

func TestPersistsAcrossReopen(t *testing.T) {
	q, p := open(t, 1<<20)
	q.Push([]byte("one"))
	q.Push([]byte("two"))
	q.Close()
	q2, err := Open(p, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer q2.Close()
	if got := collect(q2); fmt.Sprint(got) != "[one two]" {
		t.Fatalf("%v", got)
	}
	q2.Close()
	q3, _ := Open(p, 1<<20)
	defer q3.Close()
	if q3.Len() != 0 {
		t.Fatalf("drained messages must not come back, len %d", q3.Len())
	}
}

func TestPartialTrailingRecordIgnored(t *testing.T) {
	q, p := open(t, 1<<20)
	q.Push([]byte("good1"))
	q.Push([]byte("good2"))
	q.Close()
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o600)
	f.Write([]byte{0, 0, 0, 50, 1, 2, 3}) // header claims 50 bytes, truncated
	f.Close()
	q2, err := Open(p, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer q2.Close()
	if q2.Len() != 2 {
		t.Fatalf("len %d", q2.Len())
	}
	q2.Push([]byte("good3"))
	q2.Close()
	q3, _ := Open(p, 1<<20)
	defer q3.Close()
	if got := collect(q3); fmt.Sprint(got) != "[good1 good2 good3]" {
		t.Fatalf("%v", got)
	}
}

func TestCorruptRecordStopsReplay(t *testing.T) {
	q, p := open(t, 1<<20)
	q.Push([]byte("good1"))
	q.Close()
	b, _ := os.ReadFile(p)
	b[len(b)-1] ^= 0xff // flip last payload byte => checksum mismatch
	os.WriteFile(p, b, 0o600)
	q2, err := Open(p, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer q2.Close()
	if q2.Len() != 0 {
		t.Fatalf("len %d", q2.Len())
	}
}

func TestPushDuringDrainIsKept(t *testing.T) {
	q, _ := open(t, 1<<20)
	q.Push([]byte("a"))
	err := q.Drain(func(m []byte) error {
		q.Push([]byte("late"))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := collect(q); fmt.Sprint(got) != "[late]" {
		t.Fatalf("%v", got)
	}
}

func TestConcurrentPushDrain(t *testing.T) {
	q, _ := open(t, 1<<20)
	var wg sync.WaitGroup
	var mu sync.Mutex
	seen := map[string]int{}
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				q.Push([]byte(fmt.Sprintf("%d-%d", w, i)))
			}
		}(w)
	}
	stop := make(chan struct{})
	var dw sync.WaitGroup
	dw.Add(1)
	go func() {
		defer dw.Done()
		for {
			q.Drain(func(m []byte) error { mu.Lock(); seen[string(m)]++; mu.Unlock(); return nil })
			select {
			case <-stop:
				return
			default:
			}
		}
	}()
	wg.Wait()
	close(stop)
	dw.Wait()
	q.Drain(func(m []byte) error { seen[string(m)]++; return nil })
	if len(seen) != 200 {
		t.Fatalf("saw %d distinct", len(seen))
	}
	for k, v := range seen {
		if v != 1 {
			t.Fatalf("%s delivered %d times", k, v)
		}
	}
}
