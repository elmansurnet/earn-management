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
  if echo "$PORTS" | grep -Eq '^\$\{TAILSCALE_IP:\?[^}]+\}:6080:3000$'; then pass 'compose: noVNC host port 6080 bound via guarded ${TAILSCALE_IP:?}'; else fail 'compose: noVNC host port 6080 bound via guarded ${TAILSCALE_IP:?}'; fi
else
  fail "compose: no published ports found"
fi
check "compose: no 0.0.0.0 binding (outside comments)" bash -c "! grep -v '^[[:space:]]*#' $C | grep -q '0\.0\.0\.0'"
if command -v docker >/dev/null 2>&1; then
  TAILSCALE_IP=100.64.0.1 NOVNC_PASSWORD=x CHROME_IMAGE_TAG=pinned SOCAT_IMAGE_TAG=pinned check "docker compose config" docker compose -f $C config
  if TAILSCALE_IP=100.64.0.1 NOVNC_PASSWORD= docker compose -f $C config >/dev/null 2>&1; then fail "compose fails closed without NOVNC_PASSWORD"; else pass "compose fails closed without NOVNC_PASSWORD"; fi
else
  skip "docker compose config (docker not installed)"
  skip "compose fails closed without NOVNC_PASSWORD (docker not installed)"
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

# ---- round 1 additions ----
check "compose: noVNC password required (NOVNC_PASSWORD :? guard)" has $C 'PASSWORD:[[:space:]]*"\$\{NOVNC_PASSWORD:\?[^}]+\}"'
check "compose: CUSTOM_USER set" has $C 'CUSTOM_USER:'
check "compose: no literal PASSWORD default" bash -c "! grep -E '^[[:space:]]*PASSWORD:' $C | grep -v 'NOVNC_PASSWORD:?'"
check ".env.example documents NOVNC_PASSWORD placeholder" has deploy/.env.example '^NOVNC_PASSWORD='
R=deploy/README.md
check "README: Cloudflare IP ranges (ips-v4 and ips-v6)" bash -c "grep -q 'cloudflare.com/ips-v4' $R && grep -q 'cloudflare.com/ips-v6' $R && grep -q 'ufw allow from' $R"
check "README: no bare ufw allow 80/443" bash -c "! grep -Eq 'ufw allow (80|443|[0-9]+/tcp[^ ]*80)' $R"
check "README: Authenticated Origin Pulls directives" bash -c "grep -q 'ssl_client_certificate' $R && grep -q 'ssl_verify_client on' $R"
check "README/env example never sets HOST=0.0.0.0" bash -c "! grep -q 'HOST=0\.0\.0\.0' $R deploy/.env.example"
check "README: HOST=<TAILSCALE_IP>" has $R 'HOST=<TAILSCALE_IP>'
check "README: no ufw allow 3000 outside tailscale0" bash -c "! grep -E 'ufw allow' $R | grep -E '(3000|6080)' | grep -v 'in on tailscale0'"
check "README: no blanket allow in on tailscale0" bash -c "! grep -E 'allow in on tailscale0[[:space:]]*(#.*)?\$' $R"
check "README: tailscale0 port rules 3000 and 6080" bash -c "grep -q 'allow in on tailscale0 to any port 3000 proto tcp' $R && grep -q 'allow in on tailscale0 to any port 6080 proto tcp' $R"
check "README: --token-file recommended" has $R '\-\-token-file'
check "README: noVNC on :6080 (no :3000 noVNC)" bash -c "grep -q ':6080' $R && ! grep -q 'noVNC.*:3000' $R"
check "README: sqlite3 install" has $R 'apt install[^`]* sqlite3'
check "nginx: exact location = /live and = /agent" bash -c "grep -q 'location = /live' $N && grep -q 'location = /agent' $N"
CMDB=$(awk '$1=="location" && $2=="=" && $3=="/api/commands" {p=1} p {print} p && /^[[:space:]]*}/ {p=0}' $N 2>/dev/null)
if echo "$CMDB" | grep -q 'proxy_buffering off'; then pass "nginx = /api/commands: proxy_buffering off"; else fail "nginx = /api/commands: proxy_buffering off"; fi
CSEC=$(echo "$CMDB" | sed -n 's/.*proxy_read_timeout[[:space:]]*\([0-9]*\)s.*/\1/p' | head -1)
if [ -n "${CSEC:-}" ] && [ "$CSEC" -ge 3700 ]; then pass "nginx = /api/commands: proxy_read_timeout >= 3700s"; else fail "nginx = /api/commands: proxy_read_timeout >= 3700s"; fi
check "compose: no :latest image tags" bash -c "! grep -E '^[[:space:]]*image:.*:latest' $C"
check "compose: chrome image tag guarded" has $C 'image: lscr\.io/linuxserver/chromium:\$\{CHROME_IMAGE_TAG:\?'
check "compose: socat image tag guarded" has $C 'image: alpine/socat:\$\{SOCAT_IMAGE_TAG:\?'
check "README: CDP owner-match iptables rule" has deploy/README.md 'iptables -A OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT'
check "README: CDP residual risk accepted" has deploy/README.md 'Risiko yang diterima'
check "nginx: no stray 127.0.0.1:3000 proxy_pass" bash -c "! grep -E 'proxy_pass[[:space:]]+http://127\.0\.0\.1' $N"
for d in ProtectSystem=strict PrivateDevices=true ProtectKernelTunables=true ProtectKernelModules=true 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX' LockPersonality=true; do
  check "server unit: $d" has $S "^$d[[:space:]]*\$"
done
WR_RE='writable|readable'
# --token-file
TD=$(mktemp -d); printf 'FileTok3nValue\n' > "$TD/tok"; chmod 600 "$TD/tok"
if [ "$(stat -c %a "$TD/tok")" = 600 ]; then
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token-file "$TD/tok" --station stb-02 2>&1); RC=$?
if [ $RC -eq 0 ] && echo "$OUT" | grep -Eq '^TOKEN=\*\*\*$' && ! echo "$OUT" | grep -q FileTok3nValue; then pass "install.sh: --token-file works, token masked"; else fail "install.sh: --token-file works, token masked (rc=$RC)"; fi
chmod 644 "$TD/tok"
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token-file "$TD/tok" --station stb-02 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'readable'; then pass "install.sh: rejects world-readable token file"; else fail "install.sh: rejects world-readable token file"; fi
else
  skip "install.sh --token-file mode tests (filesystem does not honour chmod)"
fi
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token-file "$TD/nope" --station stb-02 2>&1); RC=$?
if [ $RC -ne 0 ]; then pass "install.sh: missing token file fails"; else fail "install.sh: missing token file fails"; fi
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token A --token-file "$TD/tok" --station stb-02 2>&1); RC=$?
if [ $RC -ne 0 ]; then pass "install.sh: --token and --token-file together rejected"; else fail "install.sh: --token and --token-file together rejected"; fi
rm -rf "$TD"
check "install.sh --help shows --token-file" bash -c "bash $I --help | grep -q -- --token-file"
check "install.sh: token-file mode check" has $I 'stat -c .%a. "\$TOKEN_FILE"'
check "install.sh: token-file first-line read" has $I 'read -r TOKEN < "\$TOKEN_FILE"'

# ---- round 2 ----
check "server unit: After tailscaled.service" has $S '^After=.*network-online.target.*tailscaled.service|^After=.*tailscaled.service.*network-online.target'
check "server unit: Wants tailscaled.service" has $S '^Wants=.*tailscaled.service'
check "README: tailscale set --operator=earnapp-mgmt" has $R 'tailscale set --operator=earnapp-mgmt'
check "README: ufw IPV6=yes" has $R 'IPV6=yes'
check "README: origin-pull CA doc URL + file" bash -c "grep -q 'developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/' $R && grep -q 'origin-pull-ca.pem' $R && grep -q '/etc/nginx/cloudflare-origin-pull-ca.pem' $R"
check "install.sh: token-file rejects world-writable (mask 022)" has $I '8#022'
check "install.sh: token-file owner check" has $I 'stat -c .%u. "\$TOKEN_FILE"'
TD=$(mktemp -d); printf 'FileTok3nValue
' > "$TD/tok"; chmod 600 "$TD/tok"
if [ "$(stat -c %a "$TD/tok")" = 600 ]; then
  chmod 620 "$TD/tok"
  OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token-file "$TD/tok" --station stb-02 2>&1); RC=$?
  if [ $RC -ne 0 ] && echo "$OUT" | grep -Eqi "$WR_RE"; then pass "install.sh: rejects group-writable token file"; else fail "install.sh: rejects group-writable token file"; fi
else
  skip "install.sh token-file writable test (filesystem does not honour chmod)"
fi
rm -rf "$TD"

# the chmod-dependent tests match install.sh's error text with this regex; verify it against the literal messages
MSG_W=$(grep -o 'is group/world writable[^"]*' $I | head -1)
MSG_R=$(grep -o 'is group/world readable[^"]*' $I | head -1)
if [ -n "$MSG_W" ] && echo "$MSG_W" | grep -Eqi "$WR_RE"; then pass "token-file writable error text matches test regex"; else fail "token-file writable error text matches test regex"; fi
if [ -n "$MSG_R" ] && echo "$MSG_R" | grep -Eqi "$WR_RE"; then pass "token-file readable error text matches test regex"; else fail "token-file readable error text matches test regex"; fi
# ---- docs / env / helper ----
check "README: swap, tailscale, TRUST_PROXY_HOPS, sqlite3 .backup" bash -c "grep -qi swap deploy/README.md && grep -qi tailscale deploy/README.md && grep -q TRUST_PROXY_HOPS deploy/README.md && grep -q '\.backup' deploy/README.md"
check ".env.example has no long secret-looking values" bash -c "test -f deploy/.env.example && ! grep -Eq '=[A-Za-z0-9+/]{32,}' deploy/.env.example"
check "gen-auth CLI source exists" test -f server/src/cli/gen-auth.ts

echo
if [ "$FAILS" -gt 0 ]; then echo "RESULT: $FAILS FAIL"; exit 1; fi
echo "RESULT: all checks passed"
