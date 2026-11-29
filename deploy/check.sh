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


# ---- Task 21: beginner guide, Apache snippet, fleet installer ----
AP=deploy/apache-aapanel.conf
F=agent/install-fleet.sh
G=docs/PANDUAN-DEPLOYMENT.md
for f in $AP $F $G docs/PANDUAN-STB.md; do check "file exists: $f" test -f "$f"; done
# apache snippet
check "apache: ProxyPass" has $AP '^[[:space:]]*ProxyPass[[:space:]]'
check "apache: ProxyPassReverse" has $AP '^[[:space:]]*ProxyPassReverse[[:space:]]'
check "apache: RewriteRule .* ws://" has $AP '^[[:space:]]*RewriteRule \.\* ws://'
check "apache: websocket upgrade condition" has $AP 'RewriteCond %\{HTTP:Upgrade\} =websocket'
check "apache: proxy_wstunnel module comment" has $AP '^#.*proxy_wstunnel'
for m in proxy proxy_http rewrite headers; do check "apache: module comment $m" has $AP "^#.*[[:space:]]$m([[:space:]]|\$)"; done
for loc in live agent terminal breakglass; do check "apache: websocket path /$loc" has $AP "^[[:space:]]*RewriteCond %\{REQUEST_URI\}.*$loc"; done
APT=$(sed -n 's/^[[:space:]]*ProxyTimeout[[:space:]]*\([0-9]*\).*/\1/p' $AP 2>/dev/null | head -1)
if [ -n "${APT:-}" ] && [ "$APT" -ge 3600 ]; then pass "apache: ProxyTimeout >= 3600"; else fail "apache: ProxyTimeout >= 3600"; fi
check "apache: ProxyPreserveHost On" has $AP '^[[:space:]]*ProxyPreserveHost On'
check "apache: X-Forwarded-Proto" has $AP 'RequestHeader set X-Forwarded-Proto'
check "apache: /api/commands flushpackets=on" has $AP 'ProxyPass[[:space:]]+/api/commands[[:space:]].*flushpackets=on'
check "apache: no 0.0.0.0 upstream" bash -c "! grep -v '^[[:space:]]*#' $AP | grep -q '0\.0\.0\.0'"
# install.sh additions
check "install.sh --help shows --skip-if-installed" bash -c "bash $I --help | grep -q -- --skip-if-installed"
check "install.sh: wifiid-stb warning" has $I '/usr/local/bin/wifiid-stb'
# fleet installer
check "fleet: bash -n" bash -n $F
check "fleet: set -euo pipefail" has $F '^set -euo pipefail'
check "fleet: token via umask 077 remote file" has $F 'umask 077'
check "fleet: --tailscale transport" has $F '\-\-tailscale\)'
if command -v shellcheck >/dev/null 2>&1; then check "fleet: shellcheck" shellcheck $F; else skip "shellcheck agent/install-fleet.sh (shellcheck not installed)"; fi
FH=$(bash $F --help 2>&1); RC=$?
if [ $RC -eq 0 ]; then pass "fleet --help exits 0"; else fail "fleet --help exits 0 (rc=$RC)"; fi
for o in --hosts --server --token-file --dry-run --jobs --binary --user --tailscale; do
  if echo "$FH" | grep -q -- "$o"; then pass "fleet --help shows $o"; else fail "fleet --help shows $o"; fi
done
OUT=$(bash $F 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'missing'; then pass "fleet: missing options -> non-zero + message"; else fail "fleet: missing options -> non-zero + message"; fi
FT=$(mktemp -d); mkdir -p "$FT/bin"
for c in ssh scp tailscale; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/calls.log"\nexit 1\n' "$c" "$FT" > "$FT/bin/$c"; chmod +x "$FT/bin/$c"
done
printf '# daftar STB\n\nstb-01\nstb-02,Rumah-A   # komentar\r\n' > "$FT/hosts"
printf 'bad host!\n' > "$FT/hosts-bad"
printf 'fakebinary' > "$FT/bin-arm64"
FSECRET=FleetSecr3tTok
printf '%s\n' "$FSECRET" > "$FT/tok"; chmod 600 "$FT/tok"
FARGS=(--server ws://100.64.0.1:3000/agent --token-file "$FT/tok" --binary "$FT/bin-arm64")
if [ -x "$FT/bin/ssh" ] && [ "$(stat -c %a "$FT/tok")" = 600 ]; then
  OUT=$(PATH="$FT/bin:$PATH" bash $F --dry-run --hosts "$FT/hosts" "${FARGS[@]}" 2>&1); RC=$?
  if [ $RC -eq 0 ]; then pass "fleet --dry-run exits 0"; else fail "fleet --dry-run exits 0 (rc=$RC)"; fi
  if [ ! -s "$FT/calls.log" ]; then pass "fleet --dry-run runs no ssh/scp/tailscale"; else fail "fleet --dry-run runs no ssh/scp/tailscale: $(head -2 "$FT/calls.log")"; fi
  if echo "$OUT" | grep -q '\*\*\*' && ! echo "$OUT" | grep -q "$FSECRET"; then pass "fleet --dry-run masks token as ***"; else fail "fleet --dry-run masks token as ***"; fi
  if echo "$OUT" | grep -q 'stb-01' && echo "$OUT" | grep -q 'Rumah-A' && ! echo "$OUT" | grep -q 'komentar'; then pass "fleet --dry-run lists hosts, ignores comments"; else fail "fleet --dry-run lists hosts, ignores comments"; fi
  OUT=$(PATH="$FT/bin:$PATH" bash $F --hosts "$FT/hosts" --jobs 2 --timeout 20 "${FARGS[@]}" 2>&1); RC=$?
  if [ $RC -ne 0 ] && echo "$OUT" | grep -q 'GAGAL'; then pass "fleet: failing hosts -> GAGAL summary + non-zero"; else fail "fleet: failing hosts -> GAGAL summary + non-zero (rc=$RC)"; fi
  if [ -s "$FT/calls.log" ]; then pass "fleet: real run uses ssh/scp stubs"; else fail "fleet: real run uses ssh/scp stubs"; fi
  if ! echo "$OUT" | grep -q "$FSECRET" && ! grep -q "$FSECRET" "$FT/calls.log"; then pass "fleet: token never on output or ssh/scp command line"; else fail "fleet: token never on output or ssh/scp command line"; fi
  : > "$FT/calls.log"
  OUT=$(PATH="$FT/bin:$PATH" bash $F --dry-run --hosts "$FT/hosts-bad" "${FARGS[@]}" 2>&1); RC=$?
  if [ $RC -ne 0 ] && [ ! -s "$FT/calls.log" ]; then pass "fleet: invalid hostname rejected"; else fail "fleet: invalid hostname rejected"; fi
  OUT=$(bash $F --dry-run --hosts "$FT/hosts" "${FARGS[@]}" --jobs 11 2>&1); RC=$?
  if [ $RC -ne 0 ]; then pass "fleet: --jobs 11 rejected"; else fail "fleet: --jobs 11 rejected"; fi
  chmod 644 "$FT/tok"
  OUT=$(bash $F --dry-run --hosts "$FT/hosts" "${FARGS[@]}" 2>&1); RC=$?
  if [ $RC -ne 0 ] && echo "$OUT" | grep -qi 'readable'; then pass "fleet: rejects world-readable token file"; else fail "fleet: rejects world-readable token file"; fi
else
  skip "fleet behaviour tests (filesystem does not honour chmod, or stubs not executable)"
fi
rm -rf "$FT"
# fleet installer: root PASSWORD login (SSH_ASKPASS; the password never on a command line or in output)
for o in --password-file --ask-password; do
  if echo "$FH" | grep -q -- "$o"; then pass "fleet --help shows $o"; else fail "fleet --help shows $o"; fi
done
check "fleet: SSH_ASKPASS_REQUIRE=force" has $F 'SSH_ASKPASS_REQUIRE=force'
check "fleet: password mode refuses --tailscale" has $F 'do not work with --tailscale'
check "fleet: password mode only for root" has $F 'only for --user root'
check "fleet: password masked in logs" has $F 'masked//"\$PASSWORD"'
FP=$(mktemp -d); mkdir -p "$FP/bin"
cat > "$FP/bin/ssh" <<'FPEOF'
#!/bin/bash
[ "${1:-}" = "-V" ] && { echo "OpenSSH_9.6p1" >&2; exit 0; }
echo "$*" >> "$FP_DIR/argv.log"
echo "REQ=${SSH_ASKPASS_REQUIRE:-} PW=$("$SSH_ASKPASS")" >> "$FP_DIR/askpass.log"
cat > "$FP_DIR/stdin.$$"
case "$*" in *mktemp*) echo /tmp/earnapp-fleet.test123;; esac
exit 0
FPEOF
cp "$FP/bin/ssh" "$FP/bin/scp"; chmod +x "$FP/bin/ssh" "$FP/bin/scp"
printf 'stb-01\nstb-02\n' > "$FP/hosts"; printf 'FleetTok3n9\n' > "$FP/tok"; printf 'Pa55 w0rd!x\n' > "$FP/pw"; printf 'bin' > "$FP/agent.bin"
FPARGS=(--hosts "$FP/hosts" --server ws://100.64.0.1:3000/agent --token-file "$FP/tok" --password-file "$FP/pw" --binary "$FP/agent.bin")
OUT=$(FP_DIR="$FP" EARNAPP_FLEET_SKIP_PERM_CHECK=1 PATH="$FP/bin:$PATH" bash $F "${FPARGS[@]}" --dry-run 2>&1); RC=$?
if [ $RC -eq 0 ] && echo "$OUT" | grep -q 'PASSWORD (\*\*\*)' && ! echo "$OUT" | grep -q 'Pa55'; then pass "fleet password: dry-run masks the password"; else fail "fleet password: dry-run masks the password"; fi
OUT=$(FP_DIR="$FP" EARNAPP_FLEET_SKIP_PERM_CHECK=1 PATH="$FP/bin:$PATH" bash $F "${FPARGS[@]}" --jobs 2 2>&1); RC=$?
if [ $RC -eq 0 ] && echo "$OUT" | grep -q '2 OK'; then pass "fleet password: real run with stub ssh succeeds"; else fail "fleet password: real run with stub ssh succeeds (rc=$RC)"; fi
if grep -q 'REQ=force PW=Pa55 w0rd!x' "$FP/askpass.log" 2>/dev/null; then pass "fleet password: ssh gets the password only via the askpass helper (REQUIRE=force)"; else fail "fleet password: ssh gets the password only via the askpass helper"; fi
if ! grep -q 'Pa55' "$FP/argv.log" 2>/dev/null && ! echo "$OUT" | grep -q 'Pa55' && ! grep -l 'Pa55' "$FP"/stdin.* >/dev/null 2>&1; then pass "fleet password: never on an ssh/scp command line, stdin or output"; else fail "fleet password: never on an ssh/scp command line, stdin or output"; fi
if grep -q 'BatchMode=no' "$FP/argv.log" 2>/dev/null; then pass "fleet password: BatchMode=no (so ssh may ask for the password)"; else fail "fleet password: BatchMode=no"; fi
OUT=$(EARNAPP_FLEET_SKIP_PERM_CHECK=1 PATH="$FP/bin:$PATH" bash $F "${FPARGS[@]}" --tailscale --dry-run 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -q 'tailscale'; then pass "fleet password: --tailscale rejected"; else fail "fleet password: --tailscale rejected"; fi
OUT=$(EARNAPP_FLEET_SKIP_PERM_CHECK=1 bash $F "${FPARGS[@]}" --user bob --dry-run 2>&1); RC=$?
if [ $RC -ne 0 ] && echo "$OUT" | grep -q 'only for --user root'; then pass "fleet password: non-root user rejected"; else fail "fleet password: non-root user rejected"; fi
rm -rf "$FP"
# guide
check "guide: heading Nginx" has $G '^#+ .*Nginx'
check "guide: heading Apache" has $G '^#+ .*Apache'
check "guide: heading Docker" has $G '^#+ .*Docker'
check "guide: heading STB" has $G '^#+ .*STB'
check "guide: heading Cloudflare" has $G '^#+ .*Cloudflare'
check "guide: heading Pemecahan masalah" has $G '^#+ .*(Pemecahan masalah|Troubleshooting)'
check "guide: heading Glosarium" has $G '^#+ .*Glosarium'
check "guide: heading daftar nilai" has $G '^#+ .*[Dd]aftar nilai'
for k in 'docker compose up -d' 'install-fleet.sh' 'proxy_wstunnel' 'a2enmod' 'gen-auth' 'earnapp showid' 'bash agent/build.sh' 'systemctl enable --now earnapp-mgmt' 'Jika gagal' 'hasil yang benar'; do
  check "guide mentions: $k" grep -qiF -- "$k" $G
done
check "guide: no HOST=0.0.0.0" bash -c "! grep -q 'HOST=0\.0\.0\.0' $G docs/PANDUAN-STB.md"
check "guide: no ufw allow 80/443 without from" bash -c "! grep -E 'ufw allow' $G | grep -E '(^|[^0-9])(80|443)([^0-9]|\$)' | grep -v ' from '"
check "guide: ufw allow ports 3000/6080 only on tailscale0" bash -c "! grep -E 'ufw allow' $G | grep -E '(3000|6080)' | grep -v 'in on tailscale0'"
check "guide: HOST=<TAILSCALE_IP>" has $G 'HOST=<TAILSCALE_IP>'
check "guide: CDP only 127.0.0.1:9222" has $G '127\.0\.0\.1:9222'
check "guide: noVNC port 6080" has $G ':6080'
check "guide: /etc/earnapp-agent/state" has $G '/etc/earnapp-agent/state'
# every env var in the guide's server-env block exists in config.ts
ENVV=$(sed -n '/<!-- env-server:start -->/,/<!-- env-server:end -->/p' $G 2>/dev/null | grep -Eo '^#?[[:space:]]*[A-Z][A-Z0-9_]+=' | tr -d '# =' | sort -u)
if [ -z "$ENVV" ]; then fail "guide: env-server block has variables"; else
  BADV=""; for v in $ENVV; do grep -q "env\.$v\b" server/src/config.ts || BADV="$BADV $v"; done
  if [ -z "$BADV" ]; then pass "guide: all server env vars exist in config.ts ($(echo $ENVV | wc -w))"; else fail "guide: env vars missing from config.ts:$BADV"; fi
fi
# preset table <-> PRESETS (both directions)
PT=server/src/commands/presets.ts
GP=$(sed -n '/<!-- presets:start -->/,/<!-- presets:end -->/p' $G 2>/dev/null | grep -Eo '^\|[[:space:]]*`[a-z_]+`' | tr -d '|` ')
if [ -z "$GP" ]; then fail "guide: preset table has rows"; else
  BADP=""; for p in $GP; do grep -q "name: '$p'" $PT || BADP="$BADP $p"; done
  if [ -z "$BADP" ]; then pass "guide: every preset in table exists in PRESETS ($(echo $GP | wc -w))"; else fail "guide: unknown presets:$BADP"; fi
  MISS=""; for p in $(grep -Eo "name: '[a-z_]+'" $PT | sed "s/name: '//; s/'//"); do echo "$GP" | grep -qx "$p" || MISS="$MISS $p"; done
  if [ -z "$MISS" ]; then pass "guide: table lists every PRESETS entry"; else fail "guide: presets missing from table:$MISS"; fi
fi
if grep -Eq 'scrypt[$][0-9]+[$][0-9]+[$][0-9]+[$][0-9a-f]{16,}' $G 2>/dev/null; then fail "guide: contains a real-looking scrypt hash"; else pass "guide: no real-looking scrypt hash"; fi
check "deploy/README points to guide" has deploy/README.md 'docs/PANDUAN-DEPLOYMENT\.md'

# ---- Task 21 fix round 1 ----
# install.sh: state kept by default, wiped only with --reset-state
check "install.sh --help shows --reset-state" bash -c "bash $I --help | grep -q -- --reset-state"
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token TOK --station stb-01 2>&1)
if echo "$OUT" | grep -q 'state dipertahankan'; then pass "install.sh dry-run: state dipertahankan (default)"; else fail "install.sh dry-run: state dipertahankan (default)"; fi
OUT=$(bash $I --dry-run --reset-state --server ws://100.64.0.1:3000/agent --token TOK --station stb-01 2>&1)
if echo "$OUT" | grep -q 'state dihapus'; then pass "install.sh dry-run --reset-state: state dihapus"; else fail "install.sh dry-run --reset-state: state dihapus"; fi
check "install.sh: rm state only under RESET" bash -c "grep -B2 'rm -f .*STATE_DIR/state' $I | grep -q 'RESET'"
check "fleet --help shows --reset-state" bash -c "bash $F --help | grep -q -- --reset-state"
check "fleet: documents tailscale ssh check policy / ACL accept" bash -c "bash $F --help | grep -qi 'accept'"
check "fleet: test-only perm bypass env documented" has $F 'EARNAPP_FLEET_SKIP_PERM_CHECK'
# fleet: non-vacuous token handling + diagnosability (runs on Windows too via the test-only bypass)
FT=$(mktemp -d); mkdir -p "$FT/bin"
cat > "$FT/bin/ssh" <<STUB
#!/bin/sh
echo "\$*" >> "$FT/argv.log"
if [ -n "\${STUB_FAIL:-}" ]; then echo "Permission denied (publickey)." >&2; exit 255; fi
case "\$*" in *mktemp*) echo /tmp/earnapp-fleet.test; exit 0;; esac
cat >> "$FT/stdin.log"
exit 0
STUB
printf '#!/bin/sh\necho "scp $*" >> "%s/argv.log"\nexit 0\n' "$FT" > "$FT/bin/scp"
cp "$FT/bin/scp" "$FT/bin/tailscale"; chmod +x "$FT/bin/ssh" "$FT/bin/scp" "$FT/bin/tailscale"
printf 'stb-01\nstb-02,Rumah-A\n' > "$FT/hosts"
printf 'stb-01\nstb-02,stb-01\n' > "$FT/hosts-dup"
printf 'fakebinary' > "$FT/b"
FS2=FleetSecr3tTok2; printf '%s\n' "$FS2" > "$FT/tok"
FA=(--server ws://100.64.0.1:3000/agent --token-file "$FT/tok" --binary "$FT/b")
if [ -x "$FT/bin/ssh" ]; then
  OUT=$(PATH="$FT/bin:$PATH" EARNAPP_FLEET_SKIP_PERM_CHECK=1 bash $F --hosts "$FT/hosts" --jobs 2 --timeout 30 "${FA[@]}" 2>&1 < /dev/null); RC=$?
  if [ $RC -eq 0 ] && echo "$OUT" | grep -q 'OK'; then pass "fleet (succeeding stubs): exit 0 and OK rows"; else fail "fleet (succeeding stubs): exit 0 and OK rows (rc=$RC)"; fi
  if [ -s "$FT/stdin.log" ] && grep -q "$FS2" "$FT/stdin.log"; then pass "fleet: token travels over ssh stdin"; else fail "fleet: token travels over ssh stdin"; fi
  if [ -s "$FT/argv.log" ] && ! grep -q "$FS2" "$FT/argv.log" && ! echo "$OUT" | grep -q "$FS2"; then pass "fleet: token in NO argv and not in output (non-vacuous)"; else fail "fleet: token in NO argv and not in output"; fi
  if grep -q 'umask 077' "$FT/stdin.log" && grep -q -- '--skip-if-installed' "$FT/stdin.log"; then pass "fleet: remote script uses umask 077 and --skip-if-installed"; else fail "fleet: remote script uses umask 077 and --skip-if-installed"; fi
  : > "$FT/stdin.log"
  OUT=$(PATH="$FT/bin:$PATH" EARNAPP_FLEET_SKIP_PERM_CHECK=1 bash $F --hosts "$FT/hosts" --reset-state "${FA[@]}" 2>&1 < /dev/null)
  if grep -q -- '--reset-state' "$FT/stdin.log"; then pass "fleet: --reset-state passed to install.sh"; else fail "fleet: --reset-state passed to install.sh"; fi
  OUT=$(PATH="$FT/bin:$PATH" EARNAPP_FLEET_SKIP_PERM_CHECK=1 STUB_FAIL=1 bash $F --hosts "$FT/hosts" --timeout 30 "${FA[@]}" 2>&1 < /dev/null); RC=$?
  if [ $RC -ne 0 ] && echo "$OUT" | grep -q 'Permission denied (publickey)'; then pass "fleet: failure shows the host's real error lines"; else fail "fleet: failure shows the host's real error lines"; fi
  LD=$(echo "$OUT" | sed -n 's/^Log per host disimpan di: \([^ ]*\).*/\1/p' | head -1)
  if [ -n "$LD" ] && [ -d "$LD" ] && ! grep -rq "$FS2" "$LD"; then pass "fleet: failure keeps masked per-host logs dir"; else fail "fleet: failure keeps masked per-host logs dir"; fi
  [ -z "$LD" ] || rm -rf "$LD"
  OUT=$(PATH="$FT/bin:$PATH" EARNAPP_FLEET_SKIP_PERM_CHECK=1 bash $F --dry-run --hosts "$FT/hosts-dup" "${FA[@]}" 2>&1 < /dev/null); RC=$?
  if [ $RC -eq 2 ] && echo "$OUT" | grep -qi 'duplicate'; then pass "fleet: duplicate station names rejected (exit 2)"; else fail "fleet: duplicate station names rejected (exit 2) (rc=$RC)"; fi
else
  skip "fleet stub tests (stubs not executable)"
fi
rm -rf "$FT"
# guide: fixes
check "guide: aaPanel static regex locations warning" has $G 'location ~'
check "guide: halaman putih / 404 .js .css box" has $G 'halaman putih'
check "guide: identity order tailscale up --hostname" has $G 'tailscale up --hostname'
check "guide: ssh-keygen -R" has $G 'ssh-keygen -R'
check "guide: accept-new explained" has $G 'accept-new'
check "guide: --reset-state" has $G '\-\-reset-state'
check "guide: /etc/earnapp-agent/update.sh" has $G '/etc/earnapp-agent/update\.sh'
check "guide: ip_forward for exit node" has $G 'net\.ipv4\.ip_forward'
check "guide: tailscale set --advertise-exit-node" has $G 'tailscale set --advertise-exit-node'
check "guide: 11.3.1 uses agent/build.sh, not a raw go build" bash -c "! grep -Eq '^[^#>]*GOOS=linux GOARCH=arm64 go build' $G && grep -q 'agent/build.sh' $G"
check "guide: 11.3.1 compares sha256 with RELEASE-CHECKSUMS.txt" bash -c "grep -q 'RELEASE-CHECKSUMS.txt' $G && grep -q 'uname -m' $G && grep -q 'armv7l' $G"
check "guide: ufw enable y prompt" has $G 'ketik .y.'
check "guide: no stale 'jalankan 4.1 dulu'" bash -c "! grep -q 'jalankan 4.1 dulu' $G"
check "PANDUAN-STB: identity before tailscale up" bash -c "awk '/identity/ && !a {a=NR} /tailscale up --hostname/ && !b {b=NR} END {exit !(a && b && a<=b)}' docs/PANDUAN-STB.md"
check "guide: identity before tailscale up (chapter 11)" bash -c "awk '/stb-net-setup identity/ && !a {a=NR} /tailscale up --hostname/ && !b {b=NR} END {exit !(a && b && a<b)}' $G"
# preset labels must match PRESETS
BADL=""
for p in $GP; do
  LBL=$(grep -E "^\|[[:space:]]*\`$p\`" $G | head -1 | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $3); print $3}')
  grep -qF "name: '$p', label: '$LBL'" $PT 2>/dev/null && [ -n "$LBL" ] || BADL="$BADL $p"
done
if [ -z "$BADL" ]; then pass "guide: preset labels match PRESETS"; else fail "guide: preset label mismatch:$BADL"; fi

# ---- final fix wave 2 ----
# I1: install.sh restarts the agent so a reinstall/update/--reset-state takes effect without a reboot
check "install.sh: systemctl restart earnapp-agent after enable --now" bash -c "awk '/^systemctl enable --now earnapp-agent/ {e=NR} /^systemctl restart earnapp-agent/ {r=NR} END {exit !(e && r && e<r)}' $I"
check "install.sh: prints the running version (-version)" bash -c "grep -Eq 'version now running: .*BIN_DEST\"? -version' $I"
OUT=$(bash $I --dry-run --server ws://100.64.0.1:3000/agent --token TOK --station stb-01 2>&1)
if echo "$OUT" | grep -q 'systemctl restart earnapp-agent'; then pass "install.sh dry-run mentions the restart"; else fail "install.sh dry-run mentions the restart"; fi
check "fleet --help: reinstall no longer says it needs a re-enroll" bash -c "! bash $F --help | grep -qi 'reinstall needs a re-enroll' && bash $F --help | grep -qi 'KEPT'"
check "guide: agent restarted automatically + version printed (11.3 / 12.3)" bash -c "grep -q 'restart agen otomatis\|di-restart otomatis\|otomatis me-restart' $G && [ \$(grep -c 'version now running' $G) -ge 3 ]"
check "PANDUAN-STB: reinstall restarts agent + prints version" bash -c "grep -q 'me-restart agen otomatis' docs/PANDUAN-STB.md && grep -q 'version now running' docs/PANDUAN-STB.md"
check "e2e-checklist 14.5: restart + version string" bash -c "grep -E '^5\. .--reinstall' docs/superpowers/notes/e2e-checklist.md | grep -q 'version now running'"
# I2: Chrome container survives a reboot (bind to the Tailscale IP before tailscaled has it)
check "sysctl file sets net.ipv4.ip_nonlocal_bind = 1" has deploy/99-earnapp-nonlocal-bind.conf '^net\.ipv4\.ip_nonlocal_bind[[:space:]]*=[[:space:]]*1[[:space:]]*$'
check "guide Docker chapter: ip_nonlocal_bind step + install to /etc/sysctl.d + sysctl --system" bash -c "sed -n '/^## 9\./,/^## 10\./p' $G | grep -q 'ip_nonlocal_bind' && sed -n '/^## 9\./,/^## 10\./p' $G | grep -q '99-earnapp-nonlocal-bind.conf /etc/sysctl.d/' && sed -n '/^## 9\./,/^## 10\./p' $G | grep -q 'sysctl --system'"
check "guide Docker chapter: docker.service drop-in After/Wants tailscaled" bash -c "sed -n '/^## 9\./,/^## 10\./p' $G | grep -q 'After=tailscaled.service' && sed -n '/^## 9\./,/^## 10\./p' $G | grep -q 'Wants=tailscaled.service'"
check "guide 12.1: post-reboot check mentions ip_nonlocal_bind" bash -c "sed -n '/^### 12\.1/,/^### 12\.2/p' $G | grep -i 'reboot' | grep -q 'ip_nonlocal_bind'"
check "README: ip_nonlocal_bind required + Exited -> docker compose up -d" bash -c "grep -q '99-earnapp-nonlocal-bind.conf' deploy/README.md && grep -q 'ip_nonlocal_bind=1. WAJIB' deploy/README.md && grep -q 'Exited' deploy/README.md"
# minors
check "e2e-checklist: no http://chrome:9222 (CDP is 127.0.0.1:9222)" bash -c "! grep -rq 'chrome:9222' docs deploy/README.md"
check "guide: root convention (sudo npm ci, sudo cp .env.example)" bash -c "grep -q 'sudo npm ci' $G && grep -q 'sudo cp .env.example .env && sudo chmod 600 .env' $G && ! grep -Eq '^\(cd (server|web) && npm ci' $G"
# preset danger column of the guide matches PRESETS
BADD=""
for p in $GP; do
  DG=$(grep -E "^\|[[:space:]]*\`$p\`" $G | head -1 | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $5); print $5}')
  grep -E "name: '$p'," $PT | grep -qF "danger: '$DG'" && [ -n "$DG" ] || BADD="$BADD $p"
done
if [ -z "$BADD" ]; then pass "guide: preset danger levels match PRESETS"; else fail "guide: preset danger mismatch:$BADD"; fi
check "PRESETS: wifiid_check_vouchers is caution" bash -c "grep \"name: 'wifiid_check_vouchers'\" $PT | grep -q \"danger: 'caution'\""
check "PRESETS + agent: bk_switch timeout 150" bash -c "grep \"name: 'bk_switch'\" $PT | grep -q 'timeoutS: 150' && grep '\"bk_switch\"' agent/internal/exec/presets.go | grep -q 'TimeoutS: 150'"
echo
if [ "$FAILS" -gt 0 ]; then echo "RESULT: $FAILS FAIL"; exit 1; fi
echo "RESULT: all checks passed"
