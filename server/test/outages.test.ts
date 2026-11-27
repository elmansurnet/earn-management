import { describe, it, expect, beforeEach } from 'vitest';
import { openDb } from '../src/db/index.js';
import { recordTransition } from '../src/analytics/outages.js';

let db: ReturnType<typeof openDb>;
const rows = () => db.prepare('SELECT * FROM outages ORDER BY id').all() as any[];
beforeEach(() => {
  db = openDb(':memory:');
  db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,?)').run('s', 'u', 'h');
});

describe('recordTransition', () => {
  it('opens one outage with cause and evidence, no duplicates', () => {
    db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (1,?,?,?)').run(990_000, 'dns_fail', '');
    recordTransition(db, 1, 'disconnected', 1_000_000);
    recordTransition(db, 1, 'offline', 1_060_000);
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ station_id: 1, from_ts: 1_000_000, to_ts: null, cause: 'dns_fail' });
    expect(JSON.parse(r[0].evidence_json)).toEqual([{ ts: 990_000, kind: 'dns_fail' }]);
  });
  it('closes on recovery and reopens on next outage', () => {
    recordTransition(db, 1, 'offline', 1000);
    recordTransition(db, 1, 'earning', 5000);
    expect(rows()[0]).toMatchObject({ to_ts: 5000, cause: 'unknown' });
    recordTransition(db, 1, 'idle', 6000);
    expect(rows()).toHaveLength(1);
    recordTransition(db, 1, 'disconnected', 7000);
    expect(rows()).toHaveLength(2);
    expect(rows()[1].to_ts).toBeNull();
  });
  it('no outage for earning/idle', () => {
    recordTransition(db, 1, 'earning', 1000);
    recordTransition(db, 1, 'idle', 2000);
    expect(rows()).toHaveLength(0);
  });
  it('uptimeResets gives reboot cause', () => {
    recordTransition(db, 1, 'offline', 1000, true);
    expect(rows()[0].cause).toBe('reboot');
  });
});
