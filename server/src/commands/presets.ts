/** Preset commands the agent knows how to run. Shared with the UI. */
export const PRESET_LABELS: Record<string, string> = {
  restart_earnapp: 'Restart EarnApp',
  reboot: 'Reboot perangkat',
  status: 'Cek status',
  earnapp_log: 'Lihat log EarnApp',
  update_agent: 'Perbarui agent',
  restart_tailscale: 'Restart Tailscale',
};

export const isPreset = (name: unknown): name is string =>
  typeof name === 'string' && Object.hasOwn(PRESET_LABELS, name);
