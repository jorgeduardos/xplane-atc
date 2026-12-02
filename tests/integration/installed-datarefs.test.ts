import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DATAREFS, type DataRefValueType } from '../../src/core/sim/datarefs';

// Opt-in: XPLANE_ROOT=/path/to/X-Plane\ 12 npm test
const root = process.env['XPLANE_ROOT'];
const file = root ? join(root, 'Resources/plugins/DataRefs.txt') : '';

// DataRefs.txt type → Web API value_type
function expectedApiType(txtType: string): DataRefValueType | null {
  if (txtType === 'double') return 'double';
  if (txtType === 'float') return 'float';
  if (txtType === 'int') return 'int';
  if (/^float\[/.test(txtType)) return 'float_array';
  if (/^int\[/.test(txtType)) return 'int_array';
  if (/^byte\[/.test(txtType)) return 'data';
  return null;
}

describe.skipIf(!root || !existsSync(file))('DataRef catalogue vs installed DataRefs.txt', () => {
  it('every catalogue entry exists with the expected type', () => {
    const lines = readFileSync(file, 'utf8').split('\n');
    const byName = new Map(
      lines
        .map((l) => l.split('\t'))
        .filter((c) => c.length > 1)
        .map((c) => [c[0], c[1] ?? '']),
    );
    const problems: string[] = [];
    for (const s of DEFAULT_DATAREFS) {
      const t = byName.get(s.name);
      if (t === undefined) problems.push(`missing: ${s.name}`);
      else if (expectedApiType(t) !== s.valueType)
        problems.push(`type: ${s.name} txt=${t} spec=${s.valueType}`);
    }
    expect(problems).toEqual([]);
  });
});
