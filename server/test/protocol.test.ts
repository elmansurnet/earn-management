import { describe, it, expect } from 'vitest';
import { parseAgentMessage } from '../src/protocol.js';

describe('parseAgentMessage', () => {
  it('accepts a valid sample', () => {
    const m = parseAgentMessage(JSON.stringify({
      t: 'sample', ts: 1, cpu_pct: 12, temp_c: 48, uptime_s: 100,
      local_ip: '10.0.0.2', public_ip: null, earnapp_active: true, earnapp_since_s: 5,
    }));
    expect(m.t).toBe('sample');
    if (m.t === 'sample') expect(m.cpu_pct).toBe(12);
  });
  it('throws when cpu_pct missing', () => {
    expect(() => parseAgentMessage('{"t":"sample"}')).toThrow();
  });
  it('rejects bogus event kind', () => {
    expect(() => parseAgentMessage(JSON.stringify({ t: 'event', ts: 1, kind: 'bogus', detail: '' }))).toThrow();
  });
});
