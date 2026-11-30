/**
 * Preset commands the agent knows how to run (the agent maps each name to a fixed command; no
 * command text lives on the server). Shared with the UI. `danger`: none | caution | high; a
 * `high` preset always needs the typed confirmation, also for a single target.
 */
export type PresetDanger = 'none' | 'caution' | 'high';
export type PresetCategory = 'EarnApp' | 'WiFi.id' | 'Wi-Fi backup' | 'Jaringan' | 'Sistem';
/** `timeoutS`: the preset's own maximum run time in seconds, authoritative on the agent (must equal
 * agent/internal/exec/presets.go TimeoutS; drift-tested). A request's timeout applies to shell only. */
export interface PresetInfo { name: string; label: string; category: PresetCategory; danger: PresetDanger; description: string; timeoutS: number }

export const PRESETS: PresetInfo[] = [
  { name: 'restart_earnapp', label: 'Restart EarnApp', category: 'EarnApp', danger: 'caution', description: 'Memulai ulang layanan EarnApp.', timeoutS: 60 },
  { name: 'earnapp_status', label: 'Status EarnApp', category: 'EarnApp', danger: 'none', description: 'Menjalankan "earnapp status".', timeoutS: 60 },
  { name: 'earnapp_log', label: 'Lihat log EarnApp', category: 'EarnApp', danger: 'none', description: '200 baris terakhir log layanan EarnApp.', timeoutS: 60 },

  { name: 'wifiid_status', label: 'Status WiFi.id', category: 'WiFi.id', danger: 'none', description: 'Status login WiFi.id dan mode Wi-Fi (wifiid-stb --status).', timeoutS: 60 },
  { name: 'wifiid_login', label: 'Login WiFi.id', category: 'WiFi.id', danger: 'none', description: 'Login ke WiFi.id sekarang (wifiid-stb --login).', timeoutS: 200 },
  { name: 'wifiid_resume', label: 'Lanjutkan auto-login', category: 'WiFi.id', danger: 'none', description: 'Melanjutkan auto-login yang dijeda (wifiid-stb --resume).', timeoutS: 60 },
  { name: 'wifiid_renew_ip', label: 'Ganti IP publik', category: 'WiFi.id', danger: 'caution', description: 'Logout dan login ulang sampai IP publik berubah; makan waktu sekitar 1-4 menit (wifiid-stb --renew-ip 3).', timeoutS: 300 },
  { name: 'wifiid_service_restart', label: 'Restart layanan WiFi.id', category: 'WiFi.id', danger: 'caution', description: 'Memulai ulang layanan wifiid-stb profil aktif.', timeoutS: 60 },
  { name: 'wifiid_vouchers', label: 'Daftar voucher', category: 'WiFi.id', danger: 'none', description: 'Menampilkan daftar voucher tanpa password (wifiid-stb --voucher-list).', timeoutS: 60 },
  { name: 'wifiid_check_vouchers', label: 'Cek voucher', category: 'WiFi.id', danger: 'caution', description: 'Cek harian voucher (wifiid-stb --check-vouchers): tidak mencetak apa pun bila sudah dicek hari ini; mode rotasi otomatis bisa mengaktifkan voucher berikutnya dan mengirim pesan Telegram.', timeoutS: 60 },

  { name: 'bk_diag', label: 'Diagnosa Wi-Fi backup', category: 'Wi-Fi backup', danger: 'none', description: 'Diagnosa jalur utama dan cadangan (wifiid-stb --bk-diag).', timeoutS: 60 },
  { name: 'bk_primary', label: 'Kembali ke jalur utama', category: 'Wi-Fi backup', danger: 'caution', description: 'Meminta STB kembali ke Wi-Fi utama (wifiid-stb --bk-primary).', timeoutS: 60 },
  { name: 'bk_switch', label: 'Pindah ke Wi-Fi backup (10 menit)', category: 'Wi-Fi backup', danger: 'high', description: 'Memindahkan STB ke Wi-Fi backup selama 10 menit; koneksi bisa putus sesaat.', timeoutS: 150 },

  { name: 'net_check', label: 'Cek jaringan', category: 'Jaringan', danger: 'none', description: 'Pemeriksaan jaringan STB (stb-net-setup check).', timeoutS: 60 },
  { name: 'wifi_qc', label: 'Uji kualitas Wi-Fi', category: 'Jaringan', danger: 'none', description: 'Uji Wi-Fi hanya-baca, sekitar 1 menit (wifi-qc).', timeoutS: 120 },
  { name: 'tailscale_status', label: 'Status Tailscale', category: 'Jaringan', danger: 'none', description: 'Status koneksi Tailscale perangkat ini.', timeoutS: 60 },

  { name: 'status', label: 'Cek status', category: 'Sistem', danger: 'none', description: 'Uptime, beban, suhu, disk, dan memori.', timeoutS: 60 },
  { name: 'reboot', label: 'Reboot perangkat', category: 'Sistem', danger: 'high', description: 'Menghidupkan ulang STB; koneksi terputus beberapa menit.', timeoutS: 60 },
  { name: 'restart_tailscale', label: 'Restart Tailscale', category: 'Sistem', danger: 'caution', description: 'Memulai ulang layanan Tailscale.', timeoutS: 60 },
  { name: 'update_agent', label: 'Perbarui agent', category: 'Sistem', danger: 'caution', description: 'Memperbarui program agent di STB.', timeoutS: 120 },
  { name: 'agent_uninstall', label: 'Cabut agen dari STB', category: 'Sistem', danger: 'high', description: 'Menghentikan dan menghapus agent earnapp-agent dari STB (biner, env, state, antrean, unit systemd) 3 detik setelah hasil terkirim; EarnApp tidak disentuh. STB tidak terpantau lagi sampai agent dipasang ulang. Untuk menghapus STB gunakan Hapus STB di Detail STB.', timeoutS: 30 },
];

/** name -> label (kept exported for compatibility). */
export const PRESET_LABELS: Record<string, string> = Object.fromEntries(PRESETS.map((p) => [p.name, p.label]));

const BY_NAME = new Map(PRESETS.map((p) => [p.name, p]));

export const isPreset = (name: unknown): name is string => typeof name === 'string' && BY_NAME.has(name);

/** Danger level of a preset, or null for an unknown name. */
export const presetDanger = (name: unknown): PresetDanger | null =>
  typeof name === 'string' ? BY_NAME.get(name)?.danger ?? null : null;

/** The preset's own timeout in seconds, or null for an unknown name. */
export const presetTimeoutS = (name: unknown): number | null =>
  typeof name === 'string' ? BY_NAME.get(name)?.timeoutS ?? null : null;
