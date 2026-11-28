import { useState } from 'react';

/** Bulk actions must be confirmed by typing the number of targets exactly. */
export function ConfirmBulk({ count, warning, onConfirm, onCancel }: { count: number; warning?: string | null; onConfirm: () => void; onCancel?: () => void }) {
  const [v, setV] = useState('');
  const ok = v === String(count);
  return (
    <div className="modal-back">
      <div className="modal" role="dialog" aria-label="Konfirmasi aksi massal">
        <h3>Konfirmasi aksi untuk {count} STB</h3>
        {warning && <div className="confirm-warn" role="alert">{warning}</div>}
        <div className="mut">Ketik <b>{count}</b> untuk melanjutkan.</div>
        <input type="text" inputMode="numeric" autoComplete="off" aria-label="Jumlah STB" value={v} onChange={(e) => setV(e.target.value)} />
        <div className="acts">
          <button className="btn" onClick={onCancel}>Batal</button>
          <button className="btn pri" disabled={!ok} onClick={() => { if (ok) onConfirm(); }}>Konfirmasi</button>
        </div>
      </div>
    </div>
  );
}
