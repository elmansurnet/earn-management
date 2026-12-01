import { fmtDuration, fmtMoney } from '../format';
import type { Kpis, StationRow } from '../types';

export function KpiRow({ kpis, stations, dayStartLabel }: { kpis: Kpis; stations?: StationRow[]; dayStartLabel?: string }) {
  const putus = stations?.filter((s) => s.status === 'disconnected').length;
  const offline = Math.max(0, kpis.total - kpis.online);
  return (
    <div className="kpis">
      <div className="kpi"><div className="l">Online</div>
        <div className="v ok" data-testid="kpi-online">{kpis.online}<span className="mut" style={{ fontSize: 13 }}> / {kpis.total}</span></div>
        <div className="s">{offline} offline{putus === undefined ? '' : ` · ${putus} putus EarnApp`}</div></div>
      <div className="kpi"><div className="l">Earning hari ini</div>
        <div className="v" data-testid="kpi-earned">{fmtMoney(kpis.earnedToday)}</div><div className="s">{dayStartLabel ? `sejak ${dayStartLabel}` : 'sejak batas hari'}</div></div>
      <div className="kpi"><div className="l">Rata-rata uptime EarnApp</div>
        <div className="v" data-testid="kpi-uptime">{fmtDuration(kpis.avgEarnappUptimeMs / 1000)}</div>
        <div className="s">vs uptime STB {fmtDuration(kpis.avgStbUptimeS)}</div></div>
      <div className="kpi"><div className="l">Idle (tidak earning)</div>
        <div className="v idle" data-testid="kpi-idle">{kpis.idle}</div><div className="s">tanpa tambahan earning</div></div>
      <div className="kpi"><div className="l">IP kembar</div>
        <div className="v dup" data-testid="kpi-shared">{kpis.sharedIpCount}</div><div className="s">IP publik dipakai &gt; 1 STB</div></div>
      <div className="kpi"><div className="l">Pakai backup</div>
        <div className="v bk" data-testid="kpi-backup">{kpis.backupCount}</div><div className="s">online lewat Wi-Fi backup</div></div>
    </div>
  );
}
