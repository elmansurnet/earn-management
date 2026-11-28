package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseEnv(t *testing.T) {
	m, err := parseEnv(strings.NewReader("# comment\n\nSERVER_URL=wss://x.example/agent\r\nTOKEN='a$b`c'\nSTATION=\"stb-01\"\nexport JUNK\n  EXTRA = v \n"))
	if err != nil {
		t.Fatal(err)
	}
	if m["SERVER_URL"] != "wss://x.example/agent" || m["TOKEN"] != "a$b`c" || m["STATION"] != "stb-01" || m["EXTRA"] != "v" {
		t.Fatalf("%q", m)
	}
}

func writeEnv(t *testing.T, s string) string {
	p := filepath.Join(t.TempDir(), "env")
	if err := os.WriteFile(p, []byte(s), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func noEnv(string) string { return "" }

func TestLoadConfigValid(t *testing.T) {
	c, err := loadConfig(writeEnv(t, "SERVER_URL=ws://100.64.0.1:3000/agent\nTOKEN=secret-token\nSTATION=stb_1.a\n"), noEnv)
	if err != nil {
		t.Fatal(err)
	}
	if c.URL != "ws://100.64.0.1:3000/agent" || c.Token != "secret-token" || c.Station != "stb_1.a" {
		t.Fatalf("%+v", c)
	}
	if s := c.String(); strings.Contains(s, "secret-token") || !strings.Contains(s, "***") {
		t.Fatalf("String() must redact the token: %s", s)
	}
}

func TestLoadConfigFallsBackToEnvironment(t *testing.T) {
	env := map[string]string{"SERVER_URL": "wss://h/agent", "TOKEN": "t1", "STATION": "s"}
	c, err := loadConfig(filepath.Join(t.TempDir(), "missing"), func(k string) string { return env[k] })
	if err != nil || c.Station != "s" {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestLoadConfigRejects(t *testing.T) {
	for name, body := range map[string]string{
		"bad scheme":     "SERVER_URL=http://h/agent\nTOKEN=t\nSTATION=s\n",
		"no url":         "TOKEN=t\nSTATION=s\n",
		"bad station":    "SERVER_URL=ws://h/agent\nTOKEN=t\nSTATION=bad name\n",
		"long station":   "SERVER_URL=ws://h/agent\nTOKEN=t\nSTATION=" + strings.Repeat("a", 65) + "\n",
		"empty token":    "SERVER_URL=ws://h/agent\nTOKEN=\nSTATION=s\n",
		"token w/ space": "SERVER_URL=ws://h/agent\nTOKEN=a b\nSTATION=s\n",
	} {
		_, err := loadConfig(writeEnv(t, body), noEnv)
		if err == nil {
			t.Errorf("%s: must be rejected", name)
		} else if strings.Contains(err.Error(), "a b") {
			t.Errorf("%s: error leaks the token: %v", name, err)
		}
	}
}

func TestParseShowID(t *testing.T) {
	for in, want := range map[string]string{
		"sdk-node-0123456789abcdef0123456789abcdef\n": "sdk-node-0123456789abcdef0123456789abcdef",
		"Your device id: sdk-node-abc123\n":           "sdk-node-abc123",
		"some-uuid-1234\n":                            "some-uuid-1234",
		"":                                            "",
		"error: earnapp is not running, please start it\n": "",
	} {
		got := parseShowID(in)
		if (got == nil) != (want == "") || (got != nil && *got != want) {
			t.Errorf("parseShowID(%q) = %v, want %q", in, got, want)
		}
	}
}
