import { LINK_LABEL } from '../format';
import type { LinkMode } from '../types';

/** Network-mode badge: always text (never color-only). Primary shows nothing, unknown a dash. */
export function LinkBadge({ mode, ssid }: { mode: LinkMode; ssid: string | null }) {
  if (mode === 'primary') return null;
  if (mode === 'unknown' || !mode) return <span className="mut">-</span>;
  return (
    <span className="lnk">
      <span className={`lbadge ${mode}`}>{LINK_LABEL[mode] ?? mode}</span>
      {ssid && <span className="mut"> {ssid}</span>}
    </span>
  );
}
