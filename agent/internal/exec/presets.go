// Package exec runs the server's commands on the STB: fixed presets, free shell scripts (the
// server's explicit terminal feature) and interactive PTY sessions. The agent runs as root, so
// preset scripts are CONSTANTS: the server only ever selects one by name, nothing it sends is
// interpolated into a preset.
package exec

// PresetDef is one preset: a constant bash script and its own maximum run time (seconds).
// Reboot presets print their message first; the actual `systemctl reboot` is issued by the
// Executor after the result has been queued (see Executor.Handle).
type PresetDef struct {
	Script   string
	TimeoutS int
	Reboot   bool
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

const updateAgentScript = `if [ -x /etc/earnapp-agent/update.sh ]; then
  exec /etc/earnapp-agent/update.sh
fi
echo "Tidak ada /etc/earnapp-agent/update.sh yang dapat dijalankan."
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
	"wifiid_login":           {Script: "wifiid-stb --login", TimeoutS: DefaultTimeoutS},
	"wifiid_resume":          {Script: "wifiid-stb --resume", TimeoutS: DefaultTimeoutS},
	"wifiid_renew_ip":        {Script: "wifiid-stb --renew-ip 3", TimeoutS: 300},
	"wifiid_service_restart": {Script: `systemctl restart "wifiid-stb@$(cat /etc/wifiid-stb/active_profile 2>/dev/null || echo default).service"`, TimeoutS: DefaultTimeoutS},
	"wifiid_vouchers":        {Script: "wifiid-stb --voucher-list", TimeoutS: DefaultTimeoutS},
	"wifiid_check_vouchers":  {Script: "wifiid-stb --check-vouchers", TimeoutS: DefaultTimeoutS},
	// Wi-Fi backup
	"bk_diag":    {Script: "wifiid-stb --bk-diag", TimeoutS: DefaultTimeoutS},
	"bk_primary": {Script: "wifiid-stb --bk-primary", TimeoutS: DefaultTimeoutS},
	"bk_switch":  {Script: "wifiid-stb --bk-switch 10", TimeoutS: DefaultTimeoutS},
	// Jaringan
	"net_check":        {Script: "stb-net-setup check", TimeoutS: DefaultTimeoutS},
	"wifi_qc":          {Script: "wifi-qc", TimeoutS: 120},
	"tailscale_status": {Script: "tailscale status --self=true --peers=false", TimeoutS: DefaultTimeoutS},
	// Sistem
	"status":            {Script: statusScript, TimeoutS: DefaultTimeoutS},
	"reboot":            {Script: `echo "Reboot dalam 3 detik (setelah hasil ini terkirim)."`, TimeoutS: DefaultTimeoutS, Reboot: true},
	"restart_tailscale": {Script: "systemctl restart tailscaled && sleep 2 && systemctl is-active tailscaled", TimeoutS: DefaultTimeoutS},
	"update_agent":      {Script: updateAgentScript, TimeoutS: 120},
}

// effectiveTimeout: the request's timeout capped by the preset's own maximum; <= 0 means the max.
func effectiveTimeout(req, max int) int {
	if req <= 0 || req > max {
		return max
	}
	return req
}
