#!/usr/bin/env bash
# Installs the EarnApp Management agent on an STB (arm64, systemd).
set -euo pipefail

SERVER="" TOKEN="" TOKEN_FILE="" STATION="" BINARY="" DRY=0 SKIP=0 RESET=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE=/etc/earnapp-agent.env
STATE_DIR=/etc/earnapp-agent      # the agent saves its per-STB token here (state, mode 600)
QUEUE_DIR=/var/lib/earnapp-agent  # offline queue (samples/events buffered while disconnected)
BIN_DEST=/usr/local/bin/earnapp-agent
UNIT_DEST=/etc/systemd/system/earnapp-agent.service

usage() {
  cat <<'USAGE'
Usage: install.sh --server <ws[s]://host:port/agent> --token <enroll-token> --station <name> [options]

Required:
  --server URL     agent WebSocket URL, must start with ws:// or wss://
  --token TOKEN    the ENROLL token you set in Settings (first enrollment only: the agent receives
                   its own per-STB token from the server and uses that from then on);
                   visible in ps/shell history, prefer --token-file
  --token-file F   read the token from the first line of file F (must not be group/world readable)
  --station NAME   station name, [A-Za-z0-9._-], 1-64 chars

Options:
  --binary PATH    arm64 agent binary (default: ./earnapp-agent-linux-arm64 next to this script)
  --skip-if-installed  exit 0 without changing anything when the agent is already installed and active
  --reset-state    delete the saved per-STB token (/etc/earnapp-agent/state) so the agent enrolls again with the
                   enroll token (use for deliberate re-enrollment). Default: a reinstall KEEPS the state.
  --dry-run        print what would be done; change nothing (works as non-root)
  -h, --help       show this help
USAGE
}

die() { echo "install.sh: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --server) [ $# -ge 2 ] || die "--server needs a value"; SERVER="$2"; shift 2 ;;
    --token) [ $# -ge 2 ] || die "--token needs a value"; TOKEN="$2"; shift 2 ;;
    --token-file) [ $# -ge 2 ] || die "--token-file needs a value"; TOKEN_FILE="$2"; shift 2 ;;
    --station) [ $# -ge 2 ] || die "--station needs a value"; STATION="$2"; shift 2 ;;
    --binary) [ $# -ge 2 ] || die "--binary needs a value"; BINARY="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --skip-if-installed) SKIP=1; shift ;;
    --reset-state) RESET=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ -n "$TOKEN_FILE" ]; then
  [ -z "$TOKEN" ] || die "use either --token or --token-file, not both"
  [ -f "$TOKEN_FILE" ] || die "token file not found: $TOKEN_FILE"
  perm="$(stat -c '%a' "$TOKEN_FILE" 2>/dev/null || echo 777)"
  perm="${perm: -3}"
  if [ $(( 8#$perm & 8#044 )) -ne 0 ]; then
    die "token file $TOKEN_FILE is group/world readable (mode $perm); run: chmod 600 $TOKEN_FILE"
  fi
  if [ $(( 8#$perm & 8#022 )) -ne 0 ]; then
    die "token file $TOKEN_FILE is group/world writable (mode $perm); run: chmod 600 $TOKEN_FILE"
  fi
  owner="$(stat -c '%u' "$TOKEN_FILE" 2>/dev/null || echo -1)"
  if [ "$owner" != "$(id -u)" ] && [ "$owner" != "0" ]; then
    die "token file $TOKEN_FILE must be owned by the invoking user or root"
  fi
  IFS= read -r TOKEN < "$TOKEN_FILE" || true
  TOKEN="${TOKEN//[[:space:]]/}"
fi

missing=""
[ -n "$SERVER" ] || missing="$missing --server"
[ -n "$TOKEN" ] || missing="$missing --token(or --token-file)"
[ -n "$STATION" ] || missing="$missing --station"
if [ -n "$missing" ]; then usage >&2; die "missing required option(s):$missing"; fi

station_re='^[A-Za-z0-9._-]{1,64}$'
url_re='^wss?://[A-Za-z0-9._:/?=&%@~+-]+$'
token_re='^[A-Za-z0-9._~+/=:-]+$'
[[ "$STATION" =~ $station_re ]] || die "invalid --station: use 1-64 chars of A-Z a-z 0-9 . _ -"
[[ "$SERVER" =~ $url_re ]] || die "invalid --server: URL must start with ws:// or wss:// and contain no spaces/quotes"
[[ "$TOKEN" =~ $token_re ]] || die "invalid --token: only A-Z a-z 0-9 . _ ~ + / = : - allowed"

[ -n "$BINARY" ] || BINARY="$SCRIPT_DIR/earnapp-agent-linux-arm64"

if [ "$DRY" -eq 1 ]; then
  echo "[dry-run] real run requires root (id -u = 0); current uid: $(id -u)"
  echo "[dry-run] would install binary: $BINARY -> $BIN_DEST (mode 755)"
  echo "[dry-run] would write $ENV_FILE (mode 600) with:"
  echo "SERVER_URL=$SERVER"
  echo "TOKEN=***"
  echo "STATION=$STATION"
  if [ "$RESET" -eq 1 ]; then echo "[dry-run] state dihapus ($STATE_DIR/state removed: the agent enrolls again)"; else echo "[dry-run] state dipertahankan ($STATE_DIR/state kept if present: no re-enroll needed)"; fi
  [ "$SKIP" -eq 0 ] || echo "[dry-run] --skip-if-installed: would exit 0 if $BIN_DEST exists and earnapp-agent is active"
  [ -x /usr/local/bin/wifiid-stb ] || echo "[dry-run] warning: /usr/local/bin/wifiid-stb not found on this machine (install-wifiid-stb.sh not run yet?)"
  echo "[dry-run] would install $SCRIPT_DIR/earnapp-agent.service -> $UNIT_DEST"
  echo "[dry-run] would run: systemctl daemon-reload && systemctl enable --now earnapp-agent && systemctl restart earnapp-agent"
  echo "[dry-run] (restart: a running agent is replaced by the new binary/env right away, no reboot needed)"
  echo "[dry-run] would print the running version: $BIN_DEST -version"
  exit 0
fi

[ "$(id -u)" -eq 0 ] || die "must run as root (try: sudo bash install.sh ...)"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found (systemd required)"
if [ "$SKIP" -eq 1 ] && [ -x "$BIN_DEST" ] && systemctl is-active --quiet earnapp-agent 2>/dev/null; then
  echo "earnapp-agent sudah terpasang dan aktif; dilewati (already installed, skipping)."
  exit 0
fi
if [ ! -x /usr/local/bin/wifiid-stb ]; then
  echo "install.sh: WARNING: /usr/local/bin/wifiid-stb not found; presets wifiid_* and bk_* will fail until install-wifiid-stb.sh is run (continuing)." >&2
fi
[ -f "$BINARY" ] || die "agent binary not found: $BINARY (use --binary)"
[ -f "$SCRIPT_DIR/earnapp-agent.service" ] || die "earnapp-agent.service not found next to install.sh"

install -m 755 "$BINARY" "$BIN_DEST"
# A reinstall KEEPS the per-STB token (state) so no re-enroll is needed; --reset-state drops it on purpose.
install -d -m 700 "$STATE_DIR" "$QUEUE_DIR"
if [ "$RESET" -eq 1 ]; then
  rm -f "$STATE_DIR/state" "$QUEUE_DIR/token"
fi
(
  umask 077
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  printf 'SERVER_URL=%s\nTOKEN=%s\nSTATION=%s\n' "$SERVER" "$TOKEN" "$STATION" > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$ENV_FILE"
)
install -m 644 "$SCRIPT_DIR/earnapp-agent.service" "$UNIT_DEST"
systemctl daemon-reload
systemctl enable --now earnapp-agent
# enable --now does NOT restart a service that is already running: restart so a reinstall/update
# (new binary, new env, --reset-state) takes effect now instead of after the next reboot.
systemctl restart earnapp-agent
echo "earnapp-agent installed for station '$STATION' and restarted. Status: systemctl status earnapp-agent"
echo "earnapp-agent version now running: $("$BIN_DEST" -version 2>/dev/null || echo unknown)"
