/**
 * Preset commands the agent knows how to run (the agent maps each name to a fixed command; no
 * command text lives on the server). Shared with the UI. `danger`: none | caution | high; a
 * `high` preset always needs the typed confirmation, also for a single target.
 */
export type PresetDanger = 'none' | 'caution' | 'high';
export type PresetCategory = 'EarnApp' | 'WiFi.id' | 'Wi-Fi backup' | 'Jaringan' | 'Sistem';
export interface PresetInfo { name: string; label: string; category: PresetCategory; danger: PresetDanger; description: string }

export const PRESETS: PresetInfo[] = [
  { name: 'restart_earnapp', label: 'Restart EarnApp', category: 'EarnApp', danger: 'caution', description: 'Memulai ulang layanan EarnApp.' },
  { name: 'earnapp_status', label: 'Status EarnApp', category: 'EarnApp', danger: 'none', description: 'Menjalankan "earnapp status".' },
  { name: 'earnapp_log', label: 'Lihat log EarnApp', category: 'EarnApp', danger: 'none', description: '200 baris terakhir log layanan EarnApp.' },

  { name: 'wifiid_status', label: 'Status WiFi.id', category: 'WiFi.id', danger: 'none', description: 'Status login WiFi.id dan mode Wi-Fi (wifiid-stb --status).' },
  { name: 'wifiid_login', label: 'Login WiFi.id', category: 'WiFi.id', danger: 'none', description: 'Login ke WiFi.id sekarang (wifiid-stb --login).' },
  { name: 'wifiid_resume', label: 'Lanjutkan auto-login', category: 'WiFi.id', danger: 'none', description: 'Melanjutkan auto-login yang dijeda (wifiid-stb --resume).' },
  { name: 'wifiid_renew_ip', label: 'Ganti IP publik', category: 'WiFi.id', danger: 'caution', description: 'Logout dan login ulang sampai IP publik berubah; makan waktu sekitar 1-4 menit (wifiid-stb --renew-ip 3).' },
  { name: 'wifiid_service_restart', label: 'Restart layanan WiFi.id', category: 'WiFi.id', danger: 'caution', description: 'Memulai ulang layanan wifiid-stb profil aktif.' },
  { name: 'wifiid_vouchers', label: 'Daftar voucher', category: 'WiFi.id', danger: 'none', description: 'Menampilkan daftar voucher tanpa password (wifiid-stb --voucher-list).' },
  { name: 'wifiid_check_vouchers', label: 'Cek voucher', category: 'WiFi.id', danger: 'none', description: 'Memeriksa status voucher (wifiid-stb --check-vouchers).' },

  { name: 'bk_diag', label: 'Diagnosa Wi-Fi backup', category: 'Wi-Fi backup', danger: 'none', description: 'Diagnosa jalur utama dan cadangan (wifiid-stb --bk-diag).' },
  { name: 'bk_primary', label: 'Kembali ke jalur utama', category: 'Wi-Fi backup', danger: 'caution', description: 'Meminta STB kembali ke Wi-Fi utama (wifiid-stb --bk-primary).' },
  { name: 'bk_switch', label: 'Pindah ke Wi-Fi backup (10 menit)', category: 'Wi-Fi backup', danger: 'high', description: 'Memindahkan STB ke Wi-Fi backup selama 10 menit; koneksi bisa putus sesaat.' },

  { name: 'net_check', label: 'Cek jaringan', category: 'Jaringan', danger: 'none', description: 'Pemeriksaan jaringan STB (stb-net-setup check).' },
  { name: 'wifi_qc', label: 'Uji kualitas Wi-Fi', category: 'Jaringan', danger: 'none', description: 'Uji Wi-Fi hanya-baca, sekitar 1 menit (wifi-qc).' },
  { name: 'tailscale_status', label: 'Status Tailscale', category: 'Jaringan', danger: 'none', description: 'Status koneksi Tailscale perangkat ini.' },

  { name: 'status', label: 'Cek status', category: 'Sistem', danger: 'none', description: 'Uptime, beban, suhu, disk, dan memori.' },
  { name: 'reboot', label: 'Reboot perangkat', category: 'Sistem', danger: 'high', description: 'Menghidupkan ulang STB; koneksi terputus beberapa menit.' },
  { name: 'restart_tailscale', label: 'Restart Tailscale', category: 'Sistem', danger: 'caution', description: 'Memulai ulang layanan Tailscale.' },
  { name: 'update_agent', label: 'Perbarui agent', category: 'Sistem', danger: 'caution', description: 'Memperbarui program agent di STB.' },
];

/** name -> label (kept exported for compatibility). */
export const PRESET_LABELS: Record<string, string> = Object.fromEntries(PRESETS.map((p) => [p.name, p.label]));

const BY_NAME = new Map(PRESETS.map((p) => [p.name, p]));

export const isPreset = (name: unknown): name is string => typeof name === 'string' && BY_NAME.has(name);

/** Danger level of a preset, or null for an unknown name. */
export const presetDanger = (name: unknown): PresetDanger | null =>
  typeof name === 'string' ? BY_NAME.get(name)?.danger ?? null : null;
