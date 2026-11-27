import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { Bus } from '../src/bus.js';
import { TerminalBridge } from '../src/commands/terminal.js';
import { openBreakGlass } from '../src/commands/breakglass.js';
import { createSender } from '../src/commands/sender.js';
import { attachIngest, sendToStation } from '../src/ingest/ws.js';
import { openDb } from '../src/db/index.js';
import type { Cmd } from '../src/protocol.js';

describe('TerminalBridge', () => {
  it('open sends pty_open; write sends base64 pty_data; bus data forwarded; close sends pty_close', () => {
    const bus = new Bus();
    const send = vi.fn(() => true);
    const bridge = new TerminalBridge(bus, send);
    const t = bridge.open('STB-1', 80, 24);
    expect(send).toHaveBeenCalledWith('STB-1', { t: 'pty_open', sid: t.sid, cols: 80, rows: 24 });

    t.write(Buffer.from('ls\n'));
    expect(send).toHaveBeenLastCalledWith('STB-1', { t: 'pty_data', sid: t.sid, data: Buffer.from('ls\n').toString('base64') });

    t.resize(100, 30);
    expect(send).toHaveBeenLastCalledWith('STB-1', { t: 'pty_resize', sid: t.sid, cols: 100, rows: 30 });

    const got: string[] = [];
    t.onData((b) => got.push(b.toString()));
    bus.emit('pty_data', 1, { t: 'pty_data', sid: t.sid, data: Buffer.from('hello').toString('base64') });
    bus.emit('pty_data', 1, { t: 'pty_data', sid: 'other', data: Buffer.from('nope').toString('base64') });
    expect(got).toEqual(['hello']);

    t.close();
    expect(send).toHaveBeenLastCalledWith('STB-1', { t: 'pty_close', sid: t.sid });
    expect(bus.listenerCount('pty_data')).toBe(0);
    bus.emit('pty_data', 1, { t: 'pty_data', sid: t.sid, data: Buffer.from('late').toString('base64') });
    expect(got).toEqual(['hello']);
  });

  it('open throws when station is offline and leaves no listeners', () => {
    const bus = new Bus();
    const bridge = new TerminalBridge(bus, () => false);
    expect(() => bridge.open('STB-1', 80, 24)).toThrow('station offline');
    expect(bus.listenerCount('pty_data')).toBe(0);
  });
});

describe('openBreakGlass', () => {
  const fakeSpawn = () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = vi.fn();
    const spawn: any = vi.fn((..._a: any[]) => child);
    return { child, spawn };
  };

  it('spawns tailscale ssh root@station', () => {
    const { spawn } = fakeSpawn();
    openBreakGlass('STBMANS-014', spawn as any);
    expect(spawn.mock.calls[0][0]).toBe('tailscale');
    expect(spawn.mock.calls[0][1]).toEqual(['ssh', 'root@STBMANS-014']);
  });

  it('rejects bad station names without spawning', () => {
    const { spawn } = fakeSpawn();
    for (const bad of ['', 'a b', 'x;rm -rf /', '$(id)', 'a'.repeat(65), 'a\nb']) {
      expect(() => openBreakGlass(bad, spawn as any), bad).toThrow(/invalid station/);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it('streams output, writes input, and closes', async () => {
    const { child, spawn } = fakeSpawn();
    const s = openBreakGlass('STB-1', spawn as any);
    const got: string[] = [];
    s.onData((b) => got.push(b.toString()));
    child.stdout.write('out');
    child.stderr.write('err');
    let input = '';
    child.stdin.on('data', (d: Buffer) => { input += d; });
    s.write(Buffer.from('id\n'));
    const exit = vi.fn();
    s.onExit(exit);
    child.emit('exit', 0);
    expect(exit).toHaveBeenCalledWith(0);
    s.close();
    expect(child.kill).toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(input).toBe('id\n');
    expect(got.join('')).toBe('outerr');
  });
});

describe('sender + registry', () => {
  let server: http.Server; let db: ReturnType<typeof openDb>; let bus: Bus; let url: string;
  const sockets: WebSocket[] = [];
  beforeEach(async () => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO settings(key,value) VALUES('enroll_token','good')").run();
    bus = new Bus(); server = http.createServer(); attachIngest(server, db, bus);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent`;
  });
  afterEach(async () => {
    sockets.forEach((s) => s.terminate()); sockets.length = 0;
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    db.close();
  });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function agent(station: string): Promise<{ ws: WebSocket; msgs: any[] }> {
    const ws = new WebSocket(url); sockets.push(ws);
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'hello', station, token: 'good', earnapp_uuid: null, agent_version: '1' }));
    await wait(100);
    return { ws, msgs };
  }
  const cmd = (id: string): Cmd => ({ t: 'cmd', id, kind: 'shell', script: 'x', timeout_s: 1 });

  it('sendToStation delivers to the connected station, false when offline or after disconnect', async () => {
    const { ws, msgs } = await agent('stb-r1');
    expect(sendToStation('stb-r1', { t: 'ping' })).toBe(true);
    await wait(50);
    expect(msgs).toEqual([{ t: 'ping' }]);
    expect(sendToStation('nobody', { t: 'ping' })).toBe(false);
    ws.close(); await wait(100);
    expect(sendToStation('stb-r1', { t: 'ping' })).toBe(false);
  });

  it('createSender correlates cmd_result by id over the real socket', async () => {
    const { ws, msgs } = await agent('stb-r2');
    const send = createSender(bus, sendToStation);
    const p = send('stb-r2', cmd('c1'));
    await wait(50);
    expect(msgs[0]).toMatchObject({ t: 'cmd', id: 'c1' });
    ws.send(JSON.stringify({ t: 'cmd_result', id: 'c1', exit_code: 0, stdout: 'hi', stderr: '', timed_out: false }));
    expect((await p).stdout).toBe('hi');
    expect(bus.listenerCount('cmd_result')).toBe(0);
  });

  it('createSender rejects offline immediately and on timeout cleans listeners', async () => {
    const send = createSender(bus, () => false);
    await expect(send('x', cmd('c2'))).rejects.toThrow('station offline');
    expect(bus.listenerCount('cmd_result')).toBe(0);
    const slow = createSender(bus, () => true, { graceMs: 0 });
    await expect(slow('x', cmd('c3'))).rejects.toThrow('timeout');
    expect(bus.listenerCount('cmd_result')).toBe(0);
  });
});
