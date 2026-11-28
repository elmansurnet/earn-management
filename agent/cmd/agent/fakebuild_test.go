package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The release build must not contain any fake code path or test switch: every file of this
// package that mentions FAKE_ must be excluded from it by the fakecollect build tag.
// (agent/build.sh additionally greps the release binaries for "FAKE_".)
func TestFakeCodeOnlyInTaggedFiles(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	tagged := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		s := strings.ReplaceAll(string(b), "\r\n", "\n") // a CRLF checkout (core.autocrlf) is fine too
		isFake := strings.HasPrefix(s, "//go:build fakecollect\n")
		if isFake {
			tagged++
		}
		if strings.Contains(s, "FAKE_") && !isFake {
			t.Errorf("%s mentions FAKE_ but is not limited to the fakecollect build", f)
		}
	}
	if tagged == 0 {
		t.Error("no fakecollect file found (host_fake.go missing?)")
	}
	real, err := os.ReadFile("host_real.go")
	if err != nil || !strings.HasPrefix(strings.ReplaceAll(string(real), "\r\n", "\n"),"//go:build !fakecollect\n") {
		t.Errorf("host_real.go must start with //go:build !fakecollect (err %v)", err)
	}
}
