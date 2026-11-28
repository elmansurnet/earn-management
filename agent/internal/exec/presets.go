// Package exec runs the server's commands on the STB: fixed presets, free shell scripts (the
// server's explicit terminal feature) and interactive PTY sessions. The agent runs as root, so
// preset scripts are CONSTANTS: the server only ever selects one by name, nothing it sends is
// interpolated into a preset.
package exec

// PresetDef is one preset: a constant bash script and its own maximum run time (seconds).
// TimeoutS is authoritative for presets (the request's timeout_s is ignored: killing e.g.
// `wifiid-stb --renew-ip` mid-run would skip its cleanup). Reboot presets print their message first; the actual `systemctl reboot` is issued by the
// Executor after the result has been queued (see Executor.Handle).
type PresetDef struct {
	Script   string
	TimeoutS int
	Reboot   bool
	// Update: run UpdateScriptPath when checkUpdateScript allows it, else Script (instructions).
	Update bool
}

const (
	// DefaultTimeoutS applies to presets without their own value and to shell scripts without one.
	DefaultTimeoutS = 60
	// MaxShellTimeoutS caps the timeout of free shell scripts.
	MaxShellTimeoutS = 3600
	// MaxOutput is the per-stream cap of a command result (the server truncates at 64 KB too).
	MaxOutput = 64 * 1024
)

const statusScript = `echo "== uptime"; uptime
echo "== load"; cat /proc/loadavg
echo "== suhu"
for z in /sys/class/thermal/thermal_zone*/temp; do
  [ -r "$z" ] || continue
  t=$(cat "$z" 2>/dev/null) || continue
  echo "$(basename "$(dirname "$z")"): $((t / 1000)).$(( (t % 1000) / 100 )) C"
done
echo "== disk"; df -h /
echo "== memori"; free -m`

// updateAgentScript only prints instructions; the Executor runs UpdateScriptPath itself after
// checking its ownership and permissions.
const updateAgentScript = `echo "/etc/earnapp-agent/update.sh tidak dijalankan."
echo "Agent tidak mengunduh apa pun sendiri. Untuk memperbarui: salin biner baru ke STB lalu jalankan"
echo "  sudo bash install.sh --server <URL> --token-file <file> --station <nama>"
echo "atau buat /etc/earnapp-agent/update.sh (milik root, mode 700) yang melakukan pembaruan."`

// Presets is the one authoritative preset table (addendum "Daftar preset baru" plus the original
// six). Every wifiid-stb call has an explicit non-interactive option; only `stb-net-setup check`
// is used (migrate/identity/rollback change the network and are never presets).
var Presets = map[string]PresetDef{
	// EarnApp
	"restart_earnapp": {Script: "systemctl restart earnapp && sleep 2 && systemctl is-active earnapp", TimeoutS: DefaultTimeoutS},
	"earnapp_status":  {Script: "earnapp status", TimeoutS: DefaultTimeoutS},
	"earnapp_log":     {Script: "journalctl -u earnapp -n 200 --no-pager", TimeoutS: DefaultTimeoutS},
	// WiFi.id
	"wifiid_status":          {Script: "wifiid-stb --status", TimeoutS: DefaultTimeoutS},
	// --login: up to ~80 s of curl --max-time budget when already associated, plus one nmcli
	// connection up (default wait 90 s) + 20 s when the Wi-Fi must reconnect first.
	"wifiid_login":           {Script: "wifiid-stb --login", TimeoutS: 200},
	"wifiid_resume":          {Script: "wifiid-stb --resume", TimeoutS: DefaultTimeoutS},
	"wifiid_renew_ip":        {Script: "wifiid-stb --renew-ip 3", TimeoutS: 300},
	"wifiid_service_restart": {Script: `systemctl restart "wifiid-stb@$(cat /etc/wifiid-stb/active_profile 2>/dev/null || echo default).service"`, TimeoutS: DefaultTimeoutS},
	"wifiid_vouchers":        {Script: "wifiid-stb --voucher-list", TimeoutS: DefaultTimeoutS},
	"wifiid_check_vouchers":  {Script: "wifiid-stb --check-vouchers", TimeoutS: DefaultTimeoutS},
	// Wi-Fi backup
	"bk_diag":    {Script: "wifiid-stb --bk-diag", TimeoutS: DefaultTimeoutS},
	"bk_primary": {Script: "wifiid-stb --bk-primary", TimeoutS: DefaultTimeoutS},
	// --bk-switch: nmcli connection up (default wait 90 s) + bk_wait_ssid 25 s + up to 15 s for
	// internet. Killing it earlier leaves backup.hold/backup.reason without the script's own cleanup.
	"bk_switch":  {Script: "wifiid-stb --bk-switch 10", TimeoutS: 150},
	// Jaringan
	"net_check":        {Script: "stb-net-setup check", TimeoutS: DefaultTimeoutS},
	"wifi_qc":          {Script: "wifi-qc", TimeoutS: 120},
	"tailscale_status": {Script: "tailscale status --self=true --peers=false", TimeoutS: DefaultTimeoutS},
	// Sistem
	"status":            {Script: statusScript, TimeoutS: DefaultTimeoutS},
	"reboot":            {Script: `echo "Reboot dalam 3 detik (setelah hasil ini terkirim)."`, TimeoutS: DefaultTimeoutS, Reboot: true},
	"restart_tailscale": {Script: "systemctl restart tailscaled && sleep 2 && systemctl is-active tailscaled", TimeoutS: DefaultTimeoutS},
	"update_agent":      {Script: updateAgentScript, TimeoutS: 120, Update: true},
}

// shellTimeout: a shell request's timeout clamped to 1..MaxShellTimeoutS (<= 0 means the default).
func shellTimeout(req int) int {
	switch {
	case req <= 0:
		return DefaultTimeoutS
	case req > MaxShellTimeoutS:
		return MaxShellTimeoutS
	}
	return req
}
