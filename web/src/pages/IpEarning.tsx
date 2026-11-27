import { IpCards } from '../components/IpCards';
import { useOverview } from '../store';

export function IpEarning() {
  const { overview } = useOverview();
  if (!overview) return <div className="ea"><div className="mut">Memuat data…</div></div>;
  return (
    <div className="ea">
      <div className="top"><div className="brand">IP & Earning <small>{overview.sharedIps.length} IP kembar</small></div></div>
      <IpCards ipRanking={overview.ipRanking} sharedIps={overview.sharedIps} />
    </div>
  );
}
