import { fmtMoney } from '../format';
import type { Overview } from '../types';
import { Link } from './Link';

/**
 * `limit`: Overview mode, only the top N of each list plus a "Lihat semua" link to the IP & Earning
 * tab (which shows the full lists). Shared IPs are ranked by how many STBs use them.
 */
export function IpCards({ ipRanking, sharedIps, limit }: Pick<Overview, 'ipRanking' | 'sharedIps'> & { limit?: number }) {
  const shared = limit === undefined ? sharedIps : [...sharedIps].sort((a, b) => b.stations.length - a.stations.length || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  const topRanking = limit === undefined ? ipRanking : ipRanking.slice(0, limit);
  const topShared = limit === undefined ? shared : shared.slice(0, limit);
  const max = Math.max(0, ...ipRanking.map((r) => r.earned7d));
  const seeAll = (total: number) => limit !== undefined && total > limit && (
    <div style={{ marginTop: 8 }}><Link to="/ip" className="btn">{`Lihat semua (${total})`}</Link></div>
  );
  return (
    <div className="two">
      <div className="sec">
        <h3>IP publik paling menghasilkan <span className="mut" style={{ fontWeight: 400 }}>7 hari terakhir</span></h3>
        {ipRanking.length === 0 && <div className="mut">Belum ada data.</div>}
        {topRanking.map((r) => (
          <div className="ip" key={r.ip}><code>{r.ip}</code>
            <div className="bar"><i style={{ width: `${max > 0 ? (r.earned7d / max) * 100 : 0}%` }} /></div>
            <b>{fmtMoney(r.earned7d)}</b></div>
        ))}
        {seeAll(ipRanking.length)}
      </div>
      <div className="sec">
        <h3>IP yang sama antar STB <span className="mut" style={{ fontWeight: 400 }}>saat ini</span></h3>
        {sharedIps.length === 0 && <div className="mut">Tidak ada IP kembar.</div>}
        {topShared.map((s) => (
          <div className="ip" key={s.ip}><code>{s.ip}</code>
            <span>{s.stations.map((n, k) => <span className="tag" style={k === 0 ? { marginLeft: 0 } : undefined} key={n}>{n}</span>)}</span></div>
        ))}
        {seeAll(sharedIps.length)}
        <div className="mut" style={{ marginTop: 8, fontSize: 11 }}>Berbagi IP bisa menurunkan earning. Pertimbangkan reconnect salah satu STB untuk dapat IP baru.</div>
      </div>
    </div>
  );
}
