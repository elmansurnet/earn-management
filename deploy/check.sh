#!/usr/bin/env bash
# Static + behavioural checks for the deploy artifacts (Task 17). Exit non-zero on any FAIL.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1
FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS + 1)); }
skip() { echo "SKIPPED $1"; }
# check <name> <command...>
check() { local n="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$n"; else fail "$n"; fi; }
has() { grep -Eq -- "$2" "$1" 2>/dev/null; }

C=deploy/docker-compose.yml
S=deploy/earnapp-mgmt.service
A=agent/earnapp-agent.service
N=deploy/nginx-aapanel.conf
I=agent/install.sh

for f in $C $S $A $N $I deploy/README.md deploy/.env.example; do
  check "file exists: $f" test -f "$f"
done

# ---- docker-compose ----
check "compose: service chrome" has $C '^  chrome:'
check "compose: chrome mem_limit 1g" has $C '^    mem_limit: 1g[[:space:]]*$'
check "compose: restart unless-stopped" has $C 'restart: unless-stopped'
check "compose: persistent profile volume" has $C '^[[:space:]]*-[[:space:]]*chrome-profile:/config'
check "compose: shm_size set" has $C 'shm_size:[[:space:]]*"?[0-9]+(g|gb|m|mb)'
PORT_RE='^[[:space:]]*-[[:space:]]*"?[^ #"]*[0-9]+:[0-9]+"?[[:space:]]*(#.*)?$'
PORTS=$(grep -E "$PORT_RE" $C 2>/dev/null | sed -E 's/^[[:space:]]*-[[:space:]]*"?//; s/"?[[:space:]]*(#.*)?$//')
if [ -n "$PORTS" ]; then
  BAD=$(echo "$PORTS" | grep -Ev '^(127\.0\.0\.1|\$\{TAILSCALE_IP[^}]*\}):' || true)
  if [ -z "$BAD" ]; then pass "compose: every published port is 127.0.0.1/TAILSCALE_IP prefixed (none bare)"; else fail "compose: bare published port: $BAD"; fi
  CDP=$(echo "$PORTS" | grep -E '(^|:)9222(:|$)' || true)
  if [ -n "$CDP" ] && ! echo "$CDP" | grep -Ev '^127\.0\.0\.1:9222:' | grep -q .; then pass "compose: CDP 9222 published only as 127.0.0.1:9222"; else fail "compose: CDP 9222 must be exactly 127.0.0.1:9222:<port>"; fi
  echo "$PORTS" | grep -Eq '^\$\{TAILSCALE_IP[^}]*\}:3000:3000$' && pass "compose: noVNC 3000 bound via \${TAILSCALE_IP}" || fail "compose: noVNC 3000 bound via \${TAILSCALE_IP}"
else
  fail "compose: no published ports found"
fi
check "compose: no 0.0.0.0 binding (outside comments)" bash -c "! grep -v '^[[:space:]]*#' $C | grep -q '0\.0\.0\.0'"
if command -v docker >/dev/null 2>&1; then
  TAILSCALE_IP=100.64.0.1 check "docker compose config" docker compose -f $C config
else
  skip "docker compose config (docker not installed)"
fi

# ---- systemd ----
check "server unit: has [Service]" has $S '^\[Service\]'
check "server unit: User=earnapp-mgmt (non-root)" has $S '^User=earnapp-mgmt[[:space:]]*$'
check "server unit: NoNewPrivileges=true" has $S '^NoNewPrivileges=true'
check "server unit: Restart=on-failure" has $S '^Restart=on-failure'
check "server unit: EnvironmentFile=/etc/earnapp-mgmt.env" has $S '^EnvironmentFile=/etc/earnapp-mgmt\.env'
check "agent unit: no User= (runs as root)" bash -c "test -f $A && ! grep -Eq '^User=' $A"
check "agent unit: Restart=always" has $A '^Restart=always'
check "agent unit: EnvironmentFile=/etc/earnapp-agent.env" has $A '^EnvironmentFile=/etc/earnapp-agent\.env'
check "agent unit: ExecStart=/usr/local/bin/earnapp-agent" has $A '^ExecStart=/usr/local/bin/earnapp-agent([[:space:]]|$)'

# ---- install.sh ----
check "install.sh: bash -n" bash -n $I
if command -v shellcheck >/dev/null 2>&1; then
  check "install.sh: shellcheck" shellcheck $I
else
  skip "shellcheck agent/install.sh (shellcheck not installed)"
fi
HELP=$(bash $I --help 2>&1); RC=$?
if [ $RC -eq 0 ]; then pass "install.sh --help exits 0"; else fail "install.sh --help exits 0 (rc=$RC)"; fi
for o in --server --token --station; do
  if echo "$HELP" | grep -q -- "$o"; then pass "install.sh --help shows $o"; else fail "install.sh --help shows $o"; fi
done
OUT=$(bash $I 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'missing'; then pass "install.sh: missing options -> non-zero + message"; else fail "install.sh: missing options -> non-zero + message"; fi
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token TOK --station 'bad name!' 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'station'; then pass "install.sh: rejects invalid station"; else fail "install.sh: rejects invalid station"; fi
OUT=$(bash $I --dry-run --server http://x/agent --token TOK --station stb1 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'ws://'; then pass "install.sh: rejects non-ws URL"; else fail "install.sh: rejects non-ws URL"; fi
if [ "$(id -u)" != "0" ]; then
  OUT=$(bash $I --server ws://100.64.0.1:3000/agent --token TOK --station stb1 2>&1); RC=$?
  if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'root'; then pass "install.sh: refuses non-root"; else fail "install.sh: refuses non-root"; fi
else
  skip "install.sh refuses non-root (check running as root)"
fi
SECRET=SuperSecretTok3n
OUT=$(bash $I --dry-run --server wss://example.com/agent --token "$SECRET" --station stb-01 2>&1); RC=$?
if [ $RC -eq 0 ]; then pass "install.sh --dry-run succeeds as normal user"; else fail "install.sh --dry-run succeeds (rc=$RC)"; fi
for k in SERVER_URL TOKEN STATION; do
  if echo "$OUT" | grep -Eq "^[[:space:]]*$k="; then pass "dry-run env content has $k"; else fail "dry-run env content has $k"; fi
done
if echo "$OUT" | grep -Eq '^[[:space:]]*TOKEN=\*\*\*[[:space:]]*$'; then pass "dry-run masks token as ***"; else fail "dry-run masks token as ***"; fi
if echo "$OUT" | grep -q "$SECRET"; then fail "dry-run never echoes token"; else pass "dry-run never echoes token"; fi
if echo "$OUT" | grep -q '/etc/earnapp-agent.env'; then pass "dry-run mentions /etc/earnapp-agent.env"; else fail "dry-run mentions /etc/earnapp-agent.env"; fi
check "install.sh: env file mode 600" has $I 'install -m 600|chmod 600'
check "install.sh: station regex" has $I '\^\[A-Za-z0-9\._-\]\{1,64\}\$'
check "install.sh: systemctl enable" has $I 'systemctl enable'
check "install.sh: root check (id -u)" has $I 'id -u'

# ---- nginx snippet ----
for loc in agent live terminal breakglass; do
  BLK=$(awk -v loc="/$loc" '$1=="location" && index($0, loc) {p=1} p {print} p && /^[[:space:]]*}/ {p=0}' $N 2>/dev/null)
  if echo "$BLK" | grep -q 'proxy_set_header Upgrade'; then pass "nginx /$loc: Upgrade header"; else fail "nginx /$loc: Upgrade header"; fi
  if echo "$BLK" | grep -q 'proxy_set_header Connection'; then pass "nginx /$loc: Connection header"; else fail "nginx /$loc: Connection header"; fi
  SEC=$(echo "$BLK" | grep -Eo 'proxy_read_timeout[[:space:]]+[0-9]+' | grep -Eo '[0-9]+$' | head -1)
  if [ -n "${SEC:-}" ] && [ "$SEC" -ge 3600 ]; then pass "nginx /$loc: proxy_read_timeout >= 3600s"; else fail "nginx /$loc: proxy_read_timeout >= 3600s"; fi
done
check "nginx: X-Forwarded-For" has $N 'proxy_set_header X-Forwarded-For'
check "nginx: X-Forwarded-Proto" has $N 'proxy_set_header X-Forwarded-Proto'
check "nginx: Host forwarded" has $N 'proxy_set_header Host'
NGX=""
for c in nginx /c/laragon/bin/nginx/nginx-1.22.0/nginx; do
  if command -v "$c" >/dev/null 2>&1; then NGX="$c"; break; fi
done
if [ -n "$NGX" ] && [ -f $N ]; then
  T=$(mktemp -d)
  mkdir -p "$T/logs" "$T/temp"
  cp $N "$T/snippet.conf"
  cat > "$T/wrap.conf" <<'WRAP'
pid logs/nginx.pid;
error_log logs/error.log;
events {}
http {
  access_log off;
  client_body_temp_path temp/cb;
  proxy_temp_path temp/p;
  fastcgi_temp_path temp/f;
  uwsgi_temp_path temp/u;
  scgi_temp_path temp/s;
  upstream earnapp_mgmt { server 127.0.0.1:3000; }
  server {
    listen 127.0.0.1:18080;
    server_name test.local;
    include snippet.conf;
  }
}
WRAP
  TP=$(cd "$T" && { pwd -W 2>/dev/null || pwd; })
  if "$NGX" -t -p "$TP/" -c "$TP/wrap.conf" >"$T/out.txt" 2>&1; then
    pass "nginx -t on snippet wrapper"
  elif grep -q '\[emerg\]' "$T/out.txt" && ! grep -Eq 'CreateFile|Permission denied|Operation not permitted|bind\(\)' "$T/out.txt"; then
    fail "nginx -t on snippet wrapper: $(head -3 "$T/out.txt" | tr '\n' ' ')"
  else
    skip "nginx -t (not runnable here: $(head -1 "$T/out.txt"))"
  fi
  rm -rf "$T"
else
  skip "nginx -t (nginx not installed or snippet missing)"
fi

# ---- docs / env / helper ----
check "README: swap, tailscale, TRUST_PROXY_HOPS, sqlite3 .backup" bash -c "grep -qi swap deploy/README.md && grep -qi tailscale deploy/README.md && grep -q TRUST_PROXY_HOPS deploy/README.md && grep -q '\.backup' deploy/README.md"
check ".env.example has no long secret-looking values" bash -c "test -f deploy/.env.example && ! grep -Eq '=[A-Za-z0-9+/]{32,}' deploy/.env.example"
check "gen-auth CLI source exists" test -f server/src/cli/gen-auth.ts

echo
if [ "$FAILS" -gt 0 ]; then echo "RESULT: $FAILS FAIL"; exit 1; fi
echo "RESULT: all checks passed"
