import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb } from '../src/db/index.js';
import { setStationUuid, stationUuids } from '../src/earnapp/uuidHistory.js';

let db: ReturnType<typeof openDb>;
beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (1,'stb-01','sdk-node-old','h')").run();
  db.prepare("INSERT INTO station_uuid_history(station_id, uuid, from_ts) VALUES (1,'sdk-node-old',1000)").run();
});
afterEach(() => db.close());

const hist = () => db.prepare('SELECT uuid, from_ts f, to_ts t FROM station_uuid_history WHERE station_id=1 ORDER BY from_ts').all();
const cur = () => (db.prepare('SELECT earnapp_uuid u FROM stations WHERE id=1').get() as { u: string }).u;

describe('uuid history', () => {
  it('has the maintenance_until column (migration 009)', () => {
    const cols = (db.prepare('PRAGMA table_info(stations)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('maintenance_until');
  });

  it('new uuid closes the old row, opens a new one, updates the mapping, audits and logs an event', () => {
    expect(setStationUuid(db, 1, 'sdk-node-new', 5000)).toBe(true);
    expect(hist()).toEqual([{ uuid: 'sdk-node-old', f: 1000, t: 5000 }, { uuid: 'sdk-node-new', f: 5000, t: null }]);
    expect(cur()).toBe('sdk-node-new');
    const a = db.prepare("SELECT detail_json d FROM audit WHERE action='station_uuid_changed'").all() as { d: string }[];
    expect(a).toHaveLength(1);
    expect(JSON.parse(a[0]!.d)).toMatchObject({ from: 'sdk-node-old', to: 'sdk-node-new' });
    expect(db.prepare("SELECT ts FROM events WHERE kind='uuid_changed' AND station_id=1").all()).toHaveLength(1);
    expect(stationUuids(db, 1)).toEqual(['sdk-node-new', 'sdk-node-old']);
  });

  it('same uuid -> false, no new row; null never erases the mapping', () => {
    expect(setStationUuid(db, 1, 'sdk-node-old', 5000)).toBe(false);
    expect(setStationUuid(db, 1, null, 5000)).toBe(false);
    expect(hist()).toHaveLength(1);
    expect(cur()).toBe('sdk-node-old');
    expect(db.prepare("SELECT 1 FROM audit WHERE action='station_uuid_changed'").all()).toHaveLength(0);
  });

  it('station without any history row still lists its current uuid, and same uuid opens the row silently', () => {
    db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (2,'stb-02','sdk-node-x','h')").run();
    expect(stationUuids(db, 2)).toEqual(['sdk-node-x']);
    expect(setStationUuid(db, 2, 'sdk-node-x', 7000)).toBe(false);
    expect(db.prepare('SELECT uuid FROM station_uuid_history WHERE station_id=2').all()).toHaveLength(1);
  });

  it('a previous mapping with no history row is recorded when it is replaced', () => {
    db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (4,'stb-04','sdk-node-legacy','h')").run();
    expect(setStationUuid(db, 4, 'sdk-node-next', 9000)).toBe(true);
    expect(stationUuids(db, 4)).toEqual(['sdk-node-next', 'sdk-node-legacy']);
  });

  it('a uuid already mapped to another station is rejected: nothing changes, audit written once per hour', () => {
    db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (5,'stb-05','sdk-node-b','h')").run();
    expect(setStationUuid(db, 5, 'sdk-node-old', 5000)).toBe(false); // sdk-node-old belongs to station 1
    expect(setStationUuid(db, 5, 'sdk-node-old', 6000)).toBe(false);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations WHERE id=5').get() as { u: string }).u).toBe('sdk-node-b');
    expect(cur()).toBe('sdk-node-old');
    expect(db.prepare('SELECT 1 FROM station_uuid_history WHERE station_id=5').all()).toHaveLength(0);
    expect(hist()).toHaveLength(1);
    expect(db.prepare("SELECT 1 FROM events WHERE kind='uuid_changed'").all()).toHaveLength(0);
    const a = db.prepare("SELECT detail_json d FROM audit WHERE action='station_uuid_conflict'").all() as { d: string }[];
    expect(a).toHaveLength(1);
    expect(JSON.parse(a[0]!.d)).toMatchObject({ stationId: 5, station: 'stb-05', uuid: 'sdk-node-old' });
    // a different conflicting uuid is audited separately; a free uuid still changes normally
    db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (6,'stb-06','sdk-node-c','h')").run();
    expect(setStationUuid(db, 5, 'sdk-node-c', 7000)).toBe(false);
    expect(db.prepare("SELECT 1 FROM audit WHERE action='station_uuid_conflict'").all()).toHaveLength(2);
    expect(setStationUuid(db, 5, 'sdk-node-free', 8000)).toBe(true);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations WHERE id=5').get() as { u: string }).u).toBe('sdk-node-free');
  });

  it('first mapping of a station with a null uuid is recorded', () => {
    db.prepare("INSERT INTO stations(id, name, earnapp_uuid, token_hash) VALUES (3,'stb-03',NULL,'h')").run();
    expect(stationUuids(db, 3)).toEqual([]);
    expect(setStationUuid(db, 3, 'sdk-node-first', 9000)).toBe(true);
    expect(stationUuids(db, 3)).toEqual(['sdk-node-first']);
  });
});
