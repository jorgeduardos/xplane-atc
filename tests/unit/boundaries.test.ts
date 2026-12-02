import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// CLAUDE.md rule 5: src/core is pure TypeScript with no Electron/DOM/UI imports.
const root = join(__dirname, '../..');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('module boundaries', () => {
  it('src/core imports neither electron, main, preload nor renderer', () => {
    const offenders: string[] = [];
    for (const f of [...files(join(root, 'src/core')), ...files(join(root, 'src/shared'))]) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1] ?? '';
        if (spec === 'electron' || /\/(main|preload|renderer)\//.test(spec))
          offenders.push(`${relative(root, f)} → ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('sandboxed preload', () => {
  it('imports only electron and the zod-free IPC contract (sandbox can only require electron)', () => {
    const src = readFileSync(join(root, 'src/preload/index.ts'), 'utf8');
    const specs = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specs.sort()).toEqual(['../shared/ipc-contract', 'electron']);
    const contract = readFileSync(join(root, 'src/shared/ipc-contract.ts'), 'utf8');
    for (const m of contract.matchAll(/^import\s+(type\s+)?/gm)) expect(m[1]).toBe('type ');
  });
});
