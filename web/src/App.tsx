import { useEffect } from 'react';
import { LOGOUT_EVENT, logout } from './api';
import { Link } from './components/Link';
import { Commands } from './pages/Commands';
import { IpEarning } from './pages/IpEarning';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { Settings } from './pages/Settings';
import { StationDetail } from './pages/StationDetail';
import { matchPath, navigate, useRoute } from './router';

function NotFound() {
  return <div className="ea"><div className="sec"><h3>Halaman tidak ditemukan</h3><Link to="/">Kembali ke Overview</Link></div></div>;
}

const NAV: [string, string][] = [['/', 'Overview'], ['/ip', 'IP & Earning'], ['/commands', 'Perintah'], ['/settings', 'Pengaturan']];

function NavBar({ path }: { path: string }) {
  return (
    <nav className="nav" aria-label="Navigasi utama">
      <span className="brand">EarnApp</span>
      {NAV.map(([to, label]) => <Link key={to} to={to} className={path === to ? 'on' : undefined}>{label}</Link>)}
      <span className="spacer" />
      <button className="btn" onClick={() => { void logout().catch(() => {}).finally(() => navigate('/login')); }}>Keluar</button>
    </nav>
  );
}

export function App() {
  const { path } = useRoute();
  // Any 401 (REST or WebSocket close 4401) lands here.
  useEffect(() => {
    const h = () => navigate('/login', true);
    window.addEventListener(LOGOUT_EVENT, h);
    return () => window.removeEventListener(LOGOUT_EVENT, h);
  }, []);

  if (path === '/login') return <Login />;
  const station = matchPath('/stations/:name', path);
  let page;
  if (path === '/') page = <Overview />;
  else if (station) page = <StationDetail key={station.name} name={station.name} />;
  else if (path === '/ip') page = <IpEarning />;
  else if (path === '/commands') page = <Commands />;
  else if (path === '/settings') page = <Settings />;
  else page = <NotFound />;
  return <><NavBar path={path} />{page}</>;
}
