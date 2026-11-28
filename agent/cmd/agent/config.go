package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

var (
	stationRE = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	tokenRE   = regexp.MustCompile(`^[A-Za-z0-9._~+/=:-]{1,512}$`)
	showIDRE  = regexp.MustCompile(`sdk-node-[0-9A-Za-z]+`)
	safeIDRE  = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
)

type agentConfig struct {
	URL, Token, Station string
}

// String never shows the token.
func (c agentConfig) String() string {
	return fmt.Sprintf("SERVER_URL=%s STATION=%s TOKEN=***", c.URL, c.Station)
}

// parseEnv reads KEY=VALUE lines (no shell: nothing is expanded). Blank lines and # comments are
// skipped; one pair of surrounding single or double quotes is removed.
func parseEnv(r io.Reader) (map[string]string, error) {
	m := map[string]string{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 4096), 64*1024)
	for sc.Scan() {
		line := strings.TrimSpace(strings.TrimRight(sc.Text(), "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		m[k] = v
	}
	return m, sc.Err()
}

// loadConfig reads the env file; keys missing there fall back to the process environment
// (systemd's EnvironmentFile= exports the same file). Errors never contain the token.
func loadConfig(path string, getenv func(string) string) (agentConfig, error) {
	m := map[string]string{}
	if f, err := os.Open(path); err == nil {
		m, err = parseEnv(f)
		f.Close()
		if err != nil {
			return agentConfig{}, fmt.Errorf("reading %s: %v", path, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return agentConfig{}, fmt.Errorf("reading %s: %v", path, err)
	}
	get := func(k string) string {
		if v, ok := m[k]; ok {
			return v
		}
		return getenv(k)
	}
	c := agentConfig{URL: get("SERVER_URL"), Token: get("TOKEN"), Station: get("STATION")}
	if !strings.HasPrefix(c.URL, "ws://") && !strings.HasPrefix(c.URL, "wss://") {
		return c, errors.New("SERVER_URL must start with ws:// or wss://")
	}
	if strings.ContainsAny(c.URL, " \t\"'") {
		return c, errors.New("SERVER_URL contains spaces or quotes")
	}
	if !stationRE.MatchString(c.Station) {
		return c, errors.New("STATION must be 1-64 chars of A-Z a-z 0-9 . _ -")
	}
	if !tokenRE.MatchString(c.Token) {
		return c, errors.New("TOKEN is missing or contains invalid characters")
	}
	return c, nil
}

// parseShowID extracts the EarnApp device id from `earnapp showid` output (nil if none).
func parseShowID(out string) *string {
	if id := showIDRE.FindString(out); id != "" {
		return &id
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	last := strings.TrimSpace(lines[len(lines)-1])
	if safeIDRE.MatchString(last) {
		return &last
	}
	return nil
}
