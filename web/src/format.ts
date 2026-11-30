import type { Cause, LinkMode, Status } from './types';

/** Indonesian duration: h = hari, j = jam, m = menit. */
export function fmtDuration(totalSeconds: number | null): string {
  if (totalSeconds === null || !Number.isFinite(totalSeconds)) return '—';
  const s = Math.max(0, Math.floor(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}h ${h}j`;
  if (h > 0) return `${h}j ${m}m`;
  return `${m}m`;
}

export const fmtMoney = (n: number, digits = 2): string => `$${n.toFixed(digits)}`;

export const CAUSE_LABEL: Record<Cause, string> = {
  reboot: 'reboot', link_down: 'jaringan putus', dns_fail: 'DNS gagal', tailscale_down: 'Tailscale mati',
  earnapp_stopped: 'service EarnApp mati', oom: 'kehabisan memori (OOM)', ip_changed: 'IP berubah',
  temp_high: 'suhu tinggi', unknown: 'tidak diketahui',
};

export const STATUS_LABEL: Record<Status, string> = {
  earning: 'Earning', idle: 'Idle', disconnected: 'Putus', offline: 'Offline',
};

/** "STBMANS-020" -> "20" (short grid label). */
export function tileLabel(name: string): string {
  const m = /(\d+)$/.exec(name);
  return m ? String(Number(m[1])).padStart(2, '0') : name.slice(-2);
}

export const fmtTime = (ts: number): string => new Date(ts).toLocaleString('id-ID', { hour12: false });

export const LINK_LABEL: Record<LinkMode, string> = {
  primary: 'Utama', backup_wifi: 'Backup Wi-Fi', failover: 'Failover', tether: 'Tethering USB', wired: 'Kabel', unknown: '-',
};

/** Local HH:MM (24 h) of an epoch-ms timestamp. */
export const fmtHHMM = (ts: number): string => { const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
