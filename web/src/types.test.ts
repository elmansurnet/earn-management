import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** name -> sorted field names of every exported interface in a types file. */
function interfaces(path: string): Map<string, string[]> {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  const out = new Map<string, string[]>();
  const re = /export interface (\w+)[^{]*\{/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let i = re.lastIndex;
    const start = i;
    for (; i < text.length && depth > 0; i++) { if (text[i] === '{') depth++; else if (text[i] === '}') depth--; }
    const body = text.slice(start, i - 1).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    // only top-level keys (depth 0 inside the interface body)
    const keys: string[] = [];
    let d = 0;
    let buf = '';
    for (const ch of body) {
      if (ch === '{') d++;
      if (ch === '}') d--;
      if (d === 0 && ch !== '}') buf += ch; else if (d === 0) buf += ' ';
    }
    for (const mm of buf.matchAll(/(?:^|[;\n])\s*(\w+)\??\s*:/g)) keys.push(mm[1]!);
    out.set(m[1]!, keys.sort());
    re.lastIndex = i;
  }
  return out;
}

describe('web/src/types.ts mirrors server/src/api/types.ts', () => {
  const server = interfaces('../../server/src/api/types.ts');
  const web = interfaces('./types.ts');

  it('parses the interfaces', () => {
    expect(server.get('StationRow')).toContain('sharedIp');
    expect(web.get('StationRow')).toContain('sharedIp');
  });

  for (const n of ['Kpis', 'StationRow', 'AttentionItem', 'Overview', 'SamplePoint', 'StationDetail', 'SettingsView', 'SettingsPatch', 'AuditEntry', 'CommandSummary', 'CommandResultRow', 'CommandDetail', 'LinkWarning']) {
    it(`${n} has the same field names`, () => {
      expect(web.get(n)).toBeDefined();
      expect(web.get(n)).toEqual(server.get(n));
    });
  }

  it('CommandLine has the same field names', () => {
    expect(web.get('CommandLine')).toEqual(server.get('CommandLine'));
  });

  it('PresetInfo has the same field names as the server preset module', () => {
    const presets = interfaces('../../server/src/commands/presets.ts');
    expect(web.get('PresetInfo')).toEqual(presets.get('PresetInfo'));
  });

  /** Members of `export type <name> = 'a' | 'b'` in a file. */
  const union = (path: string, name: string): string[] => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const m = new RegExp(`export type ${name} =([^;]+);`).exec(text);
    return m ? [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort() : [];
  };

  it('LinkMode has the same members', () => {
    const server = union('../../server/src/analytics/linkMode.ts', 'LinkMode');
    expect(server).toContain('backup_wifi');
    expect(union('./types.ts', 'LinkMode')).toEqual(server);
  });

  it('preset danger and category unions match', () => {
    for (const n of ['PresetDanger', 'PresetCategory']) {
      const server = union('../../server/src/commands/presets.ts', n);
      expect(server.length).toBeGreaterThan(1);
      expect(union('./types.ts', n)).toEqual(server);
    }
  });

  /** Top-level keys of the inline element type after `<field>:` in an interface body. */
  const inlineKeys = (path: string, field: string): string[] => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const m = new RegExp(`${field}:\\s*\\{([^}]*)\\}\\[\\]`).exec(text);
    return m ? [...m[1]!.matchAll(/(\w+)\??\s*:/g)].map((x) => x[1]!).sort() : [];
  };

  it('StationDetail.linkHistory element fields match the server', () => {
    const server = inlineKeys('../../server/src/api/types.ts', 'linkHistory');
    expect(server).toContain('reason');
    expect(server.length).toBeGreaterThan(3);
    expect(inlineKeys('./types.ts', 'linkHistory')).toEqual(server);
  });

  it('LinkWarning.kind values match the server', () => {
    const kinds = (path: string): string[] => {
      const text = readFileSync(new URL(path, import.meta.url), 'utf8');
      const m = /interface LinkWarning \{[^}]*kind:([^;]+);/.exec(text);
      return m ? [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort() : [];
    };
    const server = kinds('../../server/src/api/types.ts');
    expect(server).toContain('backup_wifi');
    expect(kinds('./types.ts')).toEqual(server);
  });
});
