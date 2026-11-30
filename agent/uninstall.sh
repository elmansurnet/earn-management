#!/usr/bin/env bash
# Removes the EarnApp Management agent from an STB (run as root on the STB).
# Same steps as the agent_uninstall preset (agent/internal/exec/presets.go UninstallScript) and the
# paths of install.sh. EarnApp itself is NEVER touched.
set -euo pipefail

YES=0 DRY=0
ENV_FILE=/etc/earnapp-agent.env
STATE_DIR=/etc/earnapp-agent      # per-STB token (state) and optional update.sh
QUEUE_DIR=/var/lib/earnapp-agent  # offline queue
BIN_DEST=/usr/local/bin/earnapp-agent
UNIT_DEST=/etc/systemd/system/earnapp-agent.service

usage() {
  cat <<'USAGE'
Usage: uninstall.sh [--yes] [--dry-run]

Stops and disables the earnapp-agent service and removes:
  /usr/local/bin/earnapp-agent                 (binary)
  /etc/earnapp-agent.env                       (env file with the token)
  /etc/earnapp-agent                           (state: per-STB token)
  /var/lib/earnapp-agent                       (offline queue)
  /etc/systemd/system/earnapp-agent.service    (systemd unit), then systemctl daemon-reload
EarnApp is NOT touched. Delete the STB in the dashboard too (Detail STB > Hapus STB).

Options:
  --yes        do not ask for confirmation
  --dry-run    print what would be done; change nothing (works as non-root)
  -h, --help   show this help
USAGE
}

die() { echo "uninstall.sh: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) YES=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ "$DRY" -eq 1 ]; then
  echo "[dry-run] real run requires root (id -u = 0); current uid: $(id -u)"
  echo "[dry-run] would run: systemctl disable --now earnapp-agent.service"
  echo "[dry-run] would remove: $BIN_DEST $ENV_FILE $UNIT_DEST"
  echo "[dry-run] would remove directories: $STATE_DIR $QUEUE_DIR"
  echo "[dry-run] would run: systemctl daemon-reload && systemctl reset-failed earnapp-agent.service"
  echo "[dry-run] EarnApp is not touched. Nothing was changed."
  exit 0
fi

[ "$(id -u)" -eq 0 ] || die "must run as root (try: sudo bash uninstall.sh)"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found (systemd required)"

if [ "$YES" -ne 1 ]; then
  [ -t 0 ] || die "no terminal to confirm on; pass --yes to uninstall without a prompt"
  printf 'Hapus earnapp-agent dari STB ini? EarnApp tidak disentuh. Ketik "ya" untuk lanjut: '
  IFS= read -r answer || answer=""
  [ "$answer" = ya ] || { echo "Dibatalkan; tidak ada yang diubah."; exit 1; }
fi

systemctl disable --now earnapp-agent.service || true
rm -f -- "$BIN_DEST" "$ENV_FILE" "$UNIT_DEST"
rm -rf -- "$STATE_DIR" "$QUEUE_DIR"
systemctl daemon-reload
systemctl reset-failed earnapp-agent.service 2>/dev/null || true
echo "earnapp-agent dicabut dari STB ini (EarnApp tidak disentuh). Hapus juga STB-nya di dashboard bila belum."
