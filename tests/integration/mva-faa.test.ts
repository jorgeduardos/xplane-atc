import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { destination, bearingTrueDeg, distanceNm, type LatLon } from '../../src/core/geo/geo';
import { parseMvaAixm } from '../../src/core/mva/aixm';
import { MvaIndex, type MvaChart } from '../../src/core/mva/MvaIndex';

// Opt-in: real FAA Houston TRACON MVA files the user downloaded (D-008).
//   MVA_DIR=~/Downloads/mva npm test
// Expected values were read from these files on 2026-12-03 (D-008). Positions
// come from the full-flight scenario, which cites installed navdata.
const dir = process.env['MVA_DIR'];
const has =
  !!dir && existsSync(join(dir, 'I90_MVA_FUS3.xml')) && existsSync(join(dir, 'I90_MVA_FUS5.xml'));

const chart = (c: string): MvaChart => {
  const p = parseMvaAixm(readFileSync(join(dir!, `I90_MVA_${c}.xml`), 'utf8'));
  expect(p.issues).toEqual([]);
  return {
    schema: 1,
    id: c === 'FUS3' ? '3'.repeat(16) : '5'.repeat(16),
    label: `I90 ${c}`,
    version: p.version,
    facility: p.facility,
    chart: p.chart,
    sourceFile: c,
    sha256: '0'.repeat(64),
    importedAtMs: 0,
    sectors: p.sectors,
  };
};

describe.skipIf(!has)('FAA I90 MVA charts (installed files)', () => {
  it('parse whole, with the FAA naming', () => {
    const f3 = chart('FUS3');
    const f5 = chart('FUS5');
    expect([f3.sectors.length, f5.sectors.length]).toEqual([29, 25]);
    expect([f3.version, f5.version]).toEqual(['I90_MVA_FUS3_2025_v1', 'I90_MVA_FUS5_2025_v1']);
  });

  it('FOMAH: 1700 (FUS3 C), 3000 (FUS5 S); combined uses the higher', () => {
    const sc = JSON.parse(
      readFileSync(join(__dirname, '../../fixtures/scenarios/mock-kdwh-kgls-rnav14.json'), 'utf8'),
    );
    const fomah = sc.segments.find((s: { label: string }) => /direct FOMAH/.test(s.label)).directTo;
    const p = { lat: fomah.latDeg, lon: fomah.lonDeg };
    expect(new MvaIndex([chart('FUS3')]).at(p)?.sources).toEqual([
      { chart: 'I90 FUS3', sector: 'C', floorFt: 1700 },
    ]);
    expect(new MvaIndex([chart('FUS3'), chart('FUS5')]).at(p)?.floorFt).toBe(3000);
  });

  it('every point of the KDWH → FOMAH → KGLS route is covered', () => {
    const sc = JSON.parse(
      readFileSync(join(__dirname, '../../fixtures/scenarios/mock-kdwh-kgls-rnav14.json'), 'utf8'),
    );
    const pts: LatLon[] = [
      { lat: sc.initial.latDeg, lon: sc.initial.lonDeg },
      ...sc.segments
        .filter((s: { directTo?: unknown }) => s.directTo)
        .map((s: { directTo: { latDeg: number; lonDeg: number } }) => ({
          lat: s.directTo.latDeg,
          lon: s.directTo.lonDeg,
        })),
    ];
    const samples: LatLon[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const d = distanceNm(a, b);
      for (let x = 0; x <= d; x += 1) samples.push(destination(a, bearingTrueDeg(a, b), x));
    }
    const r = new MvaIndex([chart('FUS3'), chart('FUS5')]).along(samples);
    expect(r.uncoveredAt).toBeNull();
    expect(r.floorFt).toBeGreaterThan(0);
  });
});
