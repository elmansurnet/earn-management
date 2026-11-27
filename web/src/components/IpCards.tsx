import { fmtMoney } from '../format';
import type { Overview } from '../types';

export function IpCards({ ipRanking, sharedIps }: Pick<Overview, 'ipRanking' | 'sharedIps'>) {
  const max = Math.max(0, ...ipRanking.map((r) => r.earned7d));
  return (
    <div className="two">
      <div className="sec">
        <h3>IP publik paling menghasilkan <span className="mut" style={{ fontWeight: 400 }}>7 hari terakhir</span></h3>
        {ipRanking.length === 0 && <div className="mut">Belum ada data.</div>}
        {ipRanking.map((r) => (
          <div className="ip" key={r.ip}><code>{r.ip}</code>
            <div className="bar"><i style={{ width: `${max > 0 ? (r.earned7d / max) * 100 : 0}%` }} /></div>
            <b>{fmtMoney(r.earned7d)}</b></div>
        ))}
      </div>
      <div className="sec">
        <h3>IP yang sama antar STB <span className="mut" style={{ fontWeight: 400 }}>saat ini</span></h3>
        {sharedIps.length === 0 && <div className="mut">Tidak ada IP kembar.</div>}
        {sharedIps.map((s) => (
          <div className="ip" key={s.ip}><code>{s.ip}</code>
            <span>{s.stations.map((n, k) => <span className="tag" style={k === 0 ? { marginLeft: 0 } : undefined} key={n}>{n}</span>)}</span></div>
        ))}
        <div className="mut" style={{ marginTop: 8, fontSize: 11 }}>Berbagi IP bisa menurunkan earning. Pertimbangkan reconnect salah satu STB untuk dapat IP baru.</div>
      </div>
    </div>
  );
}
