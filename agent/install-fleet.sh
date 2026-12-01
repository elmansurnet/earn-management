#!/usr/bin/env bash
# Installs the EarnApp Management agent on MANY STBs from one machine (your PC or the VPS),
# over SSH (scp + ssh) or `tailscale ssh`. Runs agent/install.sh on every host.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOSTS_FILE="" SERVER="" TOKEN_FILE="" BINARY="$SCRIPT_DIR/../dist/earnapp-agent-linux-arm64"
RUSER=root JOBS=3 TIMEOUT=180 DRY=0 TS=0 REINSTALL=0 RESET=0 KEEP=0 UNINSTALL=0
PASS_FILE="" ASK_PASS=0 PASSWORD="" AUTH_MODE=key
# EARNAPP_FLEET_SKIP_PERM_CHECK=1 skips ONLY the token-file permission check. It exists for check.sh
# (Windows filesystems ignore chmod); never set it in real use.
TOKEN=""

usage() {
  cat <<'USAGE'
Usage: install-fleet.sh --hosts FILE --server URL --token-file FILE [options]
       install-fleet.sh --hosts FILE --uninstall [--dry-run] [SSH options]

Required:
  --hosts FILE       one STB per line: hostname[,station]   ('#' comments and blank lines ignored)
                     hostname = Tailscale name or IP; station defaults to the hostname
  --server URL       agent WebSocket URL, ws:// or wss:// (e.g. ws://100.x.y.z:3000/agent)
  --token-file FILE  first line = the ENROLL token (file must not be group/world readable).
                     The token is never printed (shown as ***) and never put on a command line:
                     it travels over the SSH connection (stdin) into a 0600 temp file that is deleted afterwards.

Options:
  --binary PATH      arm64 agent binary (default: agent/../dist/earnapp-agent-linux-arm64)
  --user NAME        SSH user on the STBs (default: root; other users need passwordless sudo and SSH keys)
  --password-file FILE  log in with a PASSWORD instead of an SSH key (all STBs share the same root password).
                     First line = the password (file must not be group/world readable, chmod 600).
                     The password is never put on a command line or printed (shown as ***): ssh asks a tiny
                     helper script (SSH_ASKPASS, kept in a private 0700 temp dir that is deleted afterwards).
                     Only for --user root. Needs OpenSSH 8.4+ on the machine that runs this script. The STBs must
                     allow it: in /etc/ssh/sshd_config  PermitRootLogin yes  and  PasswordAuthentication yes.
  --ask-password     same as --password-file but type the password now (hidden prompt); nothing is saved
  --jobs N           how many STBs in parallel, 1-10 (default 3)
  --timeout SEC      time limit per ssh/scp step, 10-3600 (default 180)
  --tailscale        use `tailscale ssh` instead of ssh/scp. If your Tailscale ACL has an SSH rule with action
                     "check", every connection waits for a browser re-authentication and runs into --timeout;
                     for the STB tag use action "accept" (users: owner, dst: tag:stb) in the ACL.
  --reinstall        also reinstall STBs where the agent is already active (default: skip them).
                     The saved per-STB token is KEPT (no re-enroll needed) and install.sh restarts the
                     agent so the new version runs right away (it prints the running version)
  --reset-state      pass --reset-state to install.sh: delete the STB's saved per-STB token so it must be
                     enrolled again (needs the owner's "Izinkan enroll ulang" in the dashboard first)
  --uninstall        REMOVE the agent instead: runs agent/uninstall.sh --yes on every host (stops + disables
                     earnapp-agent, deletes its binary, env, state, queue and unit; EarnApp is NOT touched).
                     --server/--token-file/--binary are not needed (ignored). Delete the STBs in the dashboard too.
  --dry-run          print the plan (token masked) and run NO ssh/scp/tailscale
  -h, --help         show this help

Notes: the token-file permission check needs GNU or BSD stat (Linux/VPS/macOS). Duplicate station names in
the hosts file are refused. When a host fails, its masked log is kept and the path is printed.

Exit code: 0 when every host is OK (or skipped), 1 when at least one host failed, 2 for bad input.
USAGE
}

die() { echo "install-fleet.sh: $*" >&2; exit 2; }
need_val() { [ "$2" -ge 2 ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --hosts) need_val "$1" $#; HOSTS_FILE="$2"; shift 2 ;;
    --server) need_val "$1" $#; SERVER="$2"; shift 2 ;;
    --token-file) need_val "$1" $#; TOKEN_FILE="$2"; shift 2 ;;
    --binary) need_val "$1" $#; BINARY="$2"; shift 2 ;;
    --user) need_val "$1" $#; RUSER="$2"; shift 2 ;;
    --password-file) need_val "$1" $#; PASS_FILE="$2"; shift 2 ;;
    --ask-password) ASK_PASS=1; shift ;;
    --jobs) need_val "$1" $#; JOBS="$2"; shift 2 ;;
    --timeout) need_val "$1" $#; TIMEOUT="$2"; shift 2 ;;
    --tailscale) TS=1; shift ;;
    --reinstall) REINSTALL=1; shift ;;
    --reset-state) RESET=1; REINSTALL=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

missing=""
[ -n "$HOSTS_FILE" ] || missing="$missing --hosts"
if [ "$UNINSTALL" -eq 0 ]; then
[ -n "$SERVER" ] || missing="$missing --server"
[ -n "$TOKEN_FILE" ] || missing="$missing --token-file"
fi
if [ -n "$missing" ]; then usage >&2; die "missing required option(s):$missing"; fi
if [ "$UNINSTALL" -eq 1 ] && { [ "$REINSTALL" -eq 1 ] || [ "$RESET" -eq 1 ]; }; then die "--uninstall cannot be combined with --reinstall/--reset-state"; fi

host_re='^[A-Za-z0-9]([A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$'
station_re='^[A-Za-z0-9._-]{1,64}$'
url_re='^wss?://[A-Za-z0-9._:/?=&%@~+-]+$'
token_re='^[A-Za-z0-9._~+/=:-]+$'
user_re='^[a-z_][a-z0-9_-]{0,31}$'

[ "$UNINSTALL" -eq 1 ] || [[ "$SERVER" =~ $url_re ]] || die "invalid --server: URL must start with ws:// or wss:// and contain no spaces/quotes"
[[ "$RUSER" =~ $user_re ]] || die "invalid --user: $RUSER"
[[ "$JOBS" =~ ^[0-9]+$ ]] && [ "$JOBS" -ge 1 ] && [ "$JOBS" -le 10 ] || die "--jobs must be 1-10"
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] && [ "$TIMEOUT" -ge 10 ] && [ "$TIMEOUT" -le 3600 ] || die "--timeout must be 10-3600 seconds"
[ -f "$HOSTS_FILE" ] || die "hosts file not found: $HOSTS_FILE"

# ---- token file (same rules as install.sh; not used by --uninstall) ----
if [ "$UNINSTALL" -eq 0 ]; then
[ -f "$TOKEN_FILE" ] || die "token file not found: $TOKEN_FILE"
perm="$(stat -c '%a' "$TOKEN_FILE" 2>/dev/null || stat -f '%Lp' "$TOKEN_FILE" 2>/dev/null || echo 777)"
perm="${perm: -3}"
if [ "${EARNAPP_FLEET_SKIP_PERM_CHECK:-0}" = 1 ]; then
  :
elif [ $(( 8#$perm & 8#044 )) -ne 0 ]; then
  die "token file $TOKEN_FILE is group/world readable (mode $perm); run: chmod 600 $TOKEN_FILE"
fi
if [ "${EARNAPP_FLEET_SKIP_PERM_CHECK:-0}" != 1 ] && [ $(( 8#$perm & 8#022 )) -ne 0 ]; then
  die "token file $TOKEN_FILE is group/world writable (mode $perm); run: chmod 600 $TOKEN_FILE"
fi
IFS= read -r TOKEN < "$TOKEN_FILE" || true
TOKEN="${TOKEN//[[:space:]]/}"
[ -n "$TOKEN" ] || die "token file is empty: $TOKEN_FILE"
[[ "$TOKEN" =~ $token_re ]] || die "invalid token: only A-Z a-z 0-9 . _ ~ + / = : - allowed"
fi

# ---- SSH password (optional; for STBs that only accept a root password) ----
if [ -n "$PASS_FILE" ] && [ "$ASK_PASS" -eq 1 ]; then die "use either --password-file or --ask-password, not both"; fi
if [ -n "$PASS_FILE" ] || [ "$ASK_PASS" -eq 1 ]; then
  [ "$TS" -eq 0 ] || die "--password-file/--ask-password do not work with --tailscale (tailscale ssh does not use passwords)"
  [ "$RUSER" = root ] || die "password login is supported only for --user root (other users need SSH keys + passwordless sudo)"
  if [ -n "$PASS_FILE" ]; then
    [ -f "$PASS_FILE" ] || die "password file not found: $PASS_FILE"
    pperm="$(stat -c '%a' "$PASS_FILE" 2>/dev/null || stat -f '%Lp' "$PASS_FILE" 2>/dev/null || echo 777)"
    pperm="${pperm: -3}"
    if [ "${EARNAPP_FLEET_SKIP_PERM_CHECK:-0}" != 1 ] && [ $(( 8#$pperm & 8#077 )) -ne 0 ]; then
      die "password file $PASS_FILE is readable/writable by others (mode $pperm); run: chmod 600 $PASS_FILE"
    fi
    IFS= read -r PASSWORD < "$PASS_FILE" || true
    PASSWORD="${PASSWORD%$'\r'}"
  else
    [ -t 0 ] || die "--ask-password needs an interactive terminal; use --password-file instead"
    IFS= read -rs -p "Password root STB (tidak ditampilkan): " PASSWORD; echo
  fi
  [ -n "$PASSWORD" ] || die "the password is empty"
  case "$PASSWORD" in *$'\n'*|*$'\r'*) die "the password must be a single line" ;; esac
  AUTH_MODE=password
fi

# ---- parse the hosts file (validate everything BEFORE touching any STB) ----
HOST_LIST=() STATION_LIST=()
bad=0 lineno=0
while IFS= read -r line || [ -n "$line" ]; do
  lineno=$((lineno + 1))
  line="${line%%#*}"
  line="${line//$'\r'/}"
  line="${line#"${line%%[![:space:]]*}"}"; line="${line%"${line##*[![:space:]]}"}"
  [ -n "$line" ] || continue
  h="${line%%,*}" s=""
  if [[ "$line" == *,* ]]; then s="${line#*,}"; fi
  h="${h//[[:space:]]/}"; s="${s//[[:space:]]/}"
  [ -n "$s" ] || s="$h"
  if ! [[ "$h" =~ $host_re ]]; then echo "install-fleet.sh: $HOSTS_FILE line $lineno: invalid hostname" >&2; bad=1; continue; fi
  if ! [[ "$s" =~ $station_re ]]; then echo "install-fleet.sh: $HOSTS_FILE line $lineno: invalid station name (use A-Z a-z 0-9 . _ -, max 64)" >&2; bad=1; continue; fi
  for prev in "${STATION_LIST[@]:-}"; do
    if [ "$prev" = "$s" ]; then echo "install-fleet.sh: $HOSTS_FILE line $lineno: duplicate station name '$s'" >&2; bad=1; fi
  done
  HOST_LIST+=("$h"); STATION_LIST+=("$s")
done < "$HOSTS_FILE"
[ "$bad" -eq 0 ] || die "fix the hosts file and run again (nothing was done)"
[ "${#HOST_LIST[@]}" -gt 0 ] || die "no hosts found in $HOSTS_FILE"

INSTALL_SH="$SCRIPT_DIR/install.sh"
UNIT_FILE="$SCRIPT_DIR/earnapp-agent.service"
UNINSTALL_SH="$SCRIPT_DIR/uninstall.sh"
SKIP_FLAG="--skip-if-installed"
[ "$REINSTALL" -eq 0 ] || SKIP_FLAG=""
[ "$RESET" -eq 0 ] || SKIP_FLAG="--reset-state"

# ---- dry run ----
if [ "$DRY" -eq 1 ] && [ "$UNINSTALL" -eq 1 ]; then
  echo "[dry-run] UNINSTALL from ${#HOST_LIST[@]} host(s); transport: $([ "$TS" -eq 1 ] && echo 'tailscale ssh' || echo 'ssh/scp'); user: $RUSER; jobs: $JOBS; timeout: ${TIMEOUT}s"
  if [ "$AUTH_MODE" = password ]; then
    echo "[dry-run] login: root PASSWORD (***) via SSH_ASKPASS helper; never on a command line"
  else
    echo "[dry-run] login: SSH key / agent (BatchMode)"
  fi
  for i in "${!HOST_LIST[@]}"; do
    echo "[dry-run] ${HOST_LIST[$i]} (station ${STATION_LIST[$i]}):"
    echo "            1. create a private temp dir on the STB"
    echo "            2. copy uninstall.sh into it"
    echo "            3. run uninstall.sh --yes (stop + disable earnapp-agent, remove binary/env/state/queue/unit; EarnApp NOT touched)"
    echo "            4. delete the temp dir"
  done
  echo "[dry-run] then delete the STBs in the dashboard (Detail STB > Hapus STB)."
  echo "[dry-run] nothing was executed."
  exit 0
fi
if [ "$DRY" -eq 1 ]; then
  echo "[dry-run] ${#HOST_LIST[@]} host(s); transport: $([ "$TS" -eq 1 ] && echo 'tailscale ssh' || echo 'ssh/scp'); user: $RUSER; jobs: $JOBS; timeout: ${TIMEOUT}s"
  echo "[dry-run] server: $SERVER"
  echo "[dry-run] token: *** (from $TOKEN_FILE; never printed)"
  if [ "$AUTH_MODE" = password ]; then
    echo "[dry-run] login: root PASSWORD (***) via SSH_ASKPASS helper; never on a command line"
  else
    echo "[dry-run] login: SSH key / agent (BatchMode)"
  fi
  [ -f "$BINARY" ] && echo "[dry-run] binary: $BINARY" || echo "[dry-run] binary: $BINARY (BELUM ADA - build it first, see the guide)"
  for i in "${!HOST_LIST[@]}"; do
    echo "[dry-run] ${HOST_LIST[$i]} (station ${STATION_LIST[$i]}):"
    echo "            1. create a private temp dir on the STB"
    echo "            2. copy earnapp-agent-linux-arm64, install.sh, earnapp-agent.service into it"
    echo "            3. run install.sh --server $SERVER --token-file <temp>/token --station ${STATION_LIST[$i]} ${SKIP_FLAG} ($([ "$RESET" -eq 1 ] && echo 'state dihapus' || echo 'state dipertahankan')) (TOKEN=*** sent over stdin into a 0600 file)"
    echo "            4. delete the temp dir"
  done
  echo "[dry-run] nothing was executed."
  exit 0
fi

if [ "$UNINSTALL" -eq 1 ]; then
  [ -f "$UNINSTALL_SH" ] || die "uninstall.sh not found next to install-fleet.sh"
else
[ -f "$BINARY" ] || die "agent binary not found: $BINARY (build it, or pass --binary)"
[ -f "$INSTALL_SH" ] || die "install.sh not found next to install-fleet.sh"
[ -f "$UNIT_FILE" ] || die "earnapp-agent.service not found next to install-fleet.sh"
fi
if [ "$TS" -eq 1 ]; then command -v tailscale >/dev/null 2>&1 || die "tailscale not found"; else
  command -v ssh >/dev/null 2>&1 && command -v scp >/dev/null 2>&1 || die "ssh/scp not found"
fi

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap '[ "$KEEP" -eq 1 ] || rm -rf "$WORK"' EXIT

if command -v timeout >/dev/null 2>&1; then
  tmo() { timeout "$TIMEOUT" "$@"; }
else
  echo "install-fleet.sh: warning: 'timeout' not found; no per-host time limit" >&2
  tmo() { "$@"; }
fi

if [ "$AUTH_MODE" = password ]; then
  # ssh cannot take a password on its command line. Instead it runs SSH_ASKPASS, a helper that prints the
  # password from a private file. SSH_ASKPASS_REQUIRE=force makes ssh use it even without a terminal (OpenSSH 8.4+).
  sshv="$(ssh -V 2>&1 | sed -n 's/^OpenSSH_\([0-9]*\)\.\([0-9]*\).*/\1 \2/p' | head -n1)"
  if [ -n "$sshv" ]; then
    set -- $sshv
    if [ "$1" -lt 8 ] || { [ "$1" -eq 8 ] && [ "$2" -lt 4 ]; }; then
      die "OpenSSH $1.$2 is too old for --password-file/--ask-password (need 8.4+). Run this script from the VPS (Debian 11+/Ubuntu 22.04+) or install sshpass."
    fi
  fi
  ( umask 077; printf '%s' "$PASSWORD" > "$WORK/pw" )
  printf '#!/bin/sh\ncat "%s/pw"\n' "$WORK" > "$WORK/askpass"
  chmod 700 "$WORK/askpass"
  export SSH_ASKPASS="$WORK/askpass" SSH_ASKPASS_REQUIRE=force
  export DISPLAY="${DISPLAY:-none:0}"
  SSH_OPTS=(-o BatchMode=no -o NumberOfPasswordPrompts=1 -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
else
  SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
fi
# rsh HOST CMD  (stdin is passed through to the remote command)
rsh() {
  if [ "$TS" -eq 1 ]; then tmo tailscale ssh "$RUSER@$1" "$2"; else tmo ssh "${SSH_OPTS[@]}" "$RUSER@$1" "$2"; fi
}
# rput HOST LOCAL REMOTE_PATH
rput() {
  if [ "$TS" -eq 1 ]; then rsh "$1" "cat > '$3'" < "$2"; else tmo scp -q "${SSH_OPTS[@]}" "$2" "$RUSER@$1:$3"; fi
}

# deploy_host HOST STATION  -> prints nothing; progress goes to the per-host log
deploy_host() {
  local host="$1" station="$2" rd sudo_cmd="" script
  [ "$RUSER" = root ] || sudo_cmd="sudo -n "
  rd="$(rsh "$host" 'umask 077; mktemp -d /tmp/earnapp-fleet.XXXXXX')" || {
    if [ "$AUTH_MODE" = password ]; then
      echo "tidak bisa tersambung (SSH): periksa password root, dan di STB: PermitRootLogin yes + PasswordAuthentication yes di /etc/ssh/sshd_config"
    else
      echo "tidak bisa tersambung (SSH/Tailscale)"
    fi
    return 1; }
  rd="${rd//$'\r'/}"
  [[ "$rd" =~ ^/tmp/earnapp-fleet\.[A-Za-z0-9]+$ ]] || { echo "jawaban STB tidak dikenal saat membuat folder sementara"; return 1; }
  rput "$host" "$BINARY" "$rd/earnapp-agent-linux-arm64" || { echo "gagal menyalin biner"; return 1; }
  rput "$host" "$INSTALL_SH" "$rd/install.sh" || { echo "gagal menyalin install.sh"; return 1; }
  rput "$host" "$UNIT_FILE" "$rd/earnapp-agent.service" || { echo "gagal menyalin earnapp-agent.service"; return 1; }
  # The token is inside this script, which goes over stdin (never on a command line / in ps).
  script="set -eu
RD='$rd'
trap 'rm -rf \"\$RD\"' EXIT
cd \"\$RD\"
umask 077
cat > token <<'FLEET_TOKEN_EOF'
$TOKEN
FLEET_TOKEN_EOF
bash install.sh --server '$SERVER' --token-file token --station '$station' --binary ./earnapp-agent-linux-arm64 $SKIP_FLAG"
  if ! printf '%s\n' "$script" | rsh "$host" "${sudo_cmd}bash -s"; then
    rsh "$host" "rm -rf '$rd'" >/dev/null 2>&1 || true
    echo "install.sh gagal di STB"; return 1
  fi
}

# uninstall_host HOST  -> same transport as deploy_host; runs uninstall.sh --yes (EarnApp is not touched)
uninstall_host() {
  local host="$1" rd sudo_cmd="" script
  [ "$RUSER" = root ] || sudo_cmd="sudo -n "
  rd="$(rsh "$host" 'umask 077; mktemp -d /tmp/earnapp-fleet.XXXXXX')" || { echo "tidak bisa tersambung (SSH/Tailscale)"; return 1; }
  rd="${rd//$'\r'/}"
  [[ "$rd" =~ ^/tmp/earnapp-fleet\.[A-Za-z0-9]+$ ]] || { echo "jawaban STB tidak dikenal saat membuat folder sementara"; return 1; }
  rput "$host" "$UNINSTALL_SH" "$rd/uninstall.sh" || { echo "gagal menyalin uninstall.sh"; return 1; }
  script="set -eu
RD='$rd'
trap 'rm -rf \"\$RD\"' EXIT
cd \"\$RD\"
bash uninstall.sh --yes"
  if ! printf '%s\n' "$script" | rsh "$host" "${sudo_cmd}bash -s"; then
    rsh "$host" "rm -rf '$rd'" >/dev/null 2>&1 || true
    echo "uninstall.sh gagal di STB"; return 1
  fi
}

run_host() { # run_host INDEX
  local masked i="$1" host="${HOST_LIST[$1]}" station="${STATION_LIST[$1]}" log="$WORK/log.$1" rc=0 msg
  if [ "$UNINSTALL" -eq 1 ]; then uninstall_host "$host" >"$log" 2>&1 || rc=$?; else
  deploy_host "$host" "$station" >"$log" 2>&1 || rc=$?
  fi
  masked="$(cat "$log" 2>/dev/null || true)"
  if [ -n "$TOKEN" ]; then masked="${masked//$TOKEN/***}"; fi
  if [ -n "$PASSWORD" ]; then masked="${masked//"$PASSWORD"/***}"; fi
  printf '%s
' "$masked" > "$log"
  msg="$(tail -n 1 "$log" 2>/dev/null || true)"
  if [ "$rc" -eq 0 ] && [ "$UNINSTALL" -eq 1 ]; then
    printf 'OK\t%s\t%s\t%s\n' "$host" "$station" "agen dicabut" > "$WORK/res.$i"
  elif [ "$rc" -eq 0 ]; then
    if grep -q 'sudah terpasang' "$log" 2>/dev/null || grep -q 'already installed' "$log" 2>/dev/null; then
      printf 'OK\t%s\t%s\t%s\n' "$host" "$station" "dilewati (agen sudah terpasang)" > "$WORK/res.$i"
    else
      printf 'OK\t%s\t%s\t%s\n' "$host" "$station" "terpasang" > "$WORK/res.$i"
    fi
  else
    printf 'GAGAL\t%s\t%s\t%s\n' "$host" "$station" "${msg:-gagal}" > "$WORK/res.$i"
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then echo "Mencabut agen dari ${#HOST_LIST[@]} STB (paralel: $JOBS)..."; else
echo "Memasang agen di ${#HOST_LIST[@]} STB (paralel: $JOBS)..."
fi
for i in "${!HOST_LIST[@]}"; do
  while [ "$(jobs -rp | wc -l)" -ge "$JOBS" ]; do wait -n 2>/dev/null || sleep 0.2; done
  echo "  mulai: ${HOST_LIST[$i]} (station ${STATION_LIST[$i]})"
  run_host "$i" &
done
wait || true

echo
printf '%-6s %-32s %-20s %s\n' STATUS HOST STATION KETERANGAN
ok=0 fail=0
for i in "${!HOST_LIST[@]}"; do
  if [ -f "$WORK/res.$i" ]; then
    IFS=$'\t' read -r st h s m < "$WORK/res.$i"
  else
    st=GAGAL h="${HOST_LIST[$i]}" s="${STATION_LIST[$i]}" m="tidak ada hasil"
  fi
  printf '%-6s %-32s %-20s %s\n' "$st" "$h" "$s" "$m"
  if [ "$st" = OK ]; then ok=$((ok + 1)); else
    fail=$((fail + 1))
    echo "       --- 8 baris terakhir log $h (token disamarkan) ---"
    tail -n 8 "$WORK/log.$i" 2>/dev/null | sed 's/^/       | /' || true
  fi
done
echo
echo "Ringkasan: $ok OK, $fail GAGAL dari ${#HOST_LIST[@]} STB."
if [ "$fail" -gt 0 ]; then
  KEEP=1
  echo "Log per host disimpan di: $WORK   (log.N sesuai urutan di hosts file; hapus bila sudah selesai)"
fi
[ "$fail" -eq 0 ]
