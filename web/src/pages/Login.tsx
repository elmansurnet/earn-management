import { useState, type FormEvent } from 'react';
import { ApiError, login } from '../api';
import { navigate } from '../router';

export function Login() {
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await login(password, totp);
      navigate('/');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(status === 429 ? 'Terlalu banyak percobaan, coba lagi nanti'
        : status === 401 ? 'Password atau kode TOTP salah'
          : 'Gagal masuk, coba lagi');
    } finally { setBusy(false); }
  };

  return (
    <form className="login" onSubmit={(e) => void submit(e)}>
      <h2>EarnApp Management</h2>
      <input type="password" aria-label="Password" placeholder="Password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <input type="text" inputMode="numeric" aria-label="Kode TOTP" placeholder="Kode TOTP (6 digit)" autoComplete="one-time-code" maxLength={8} value={totp} onChange={(e) => setTotp(e.target.value)} />
      {error && <div className="err-msg" role="alert">{error}</div>}
      <button className="btn pri" type="submit" disabled={busy || !password || !totp}>Masuk</button>
    </form>
  );
}
