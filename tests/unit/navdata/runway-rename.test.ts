import { describe, expect, it } from 'vitest';
import { renameRunways } from '../../../src/core/navdata/repository';
import type { CifpRunway } from '../../../src/core/navdata/parsers/cifp';
import type { Runway, RunwayEnd } from '../../../src/core/navdata/types';
import { destination } from '../../../src/core/geo/geo';

// Invented geometry in the open-ocean test area (not aviation data): a
// runway pair whose scenery names lag the CIFP renumbering (D-027).
const A = { lat: -30, lon: -20 };
const B = destination(A, 170, 1.2);
const end = (ident: string, p: { lat: number; lon: number }, hdg: number): RunwayEnd => ({
  ident,
  lat: p.lat,
  lon: p.lon,
  displacedThresholdM: 0,
  headingTrueDeg: hdg,
});
const rwy = (a: RunwayEnd, b: RunwayEnd): Runway => ({
  airport: 'ZZAA',
  widthM: 30,
  surface: 1,
  lengthM: 2200,
  ends: [a, b],
});
const cifp = (ident: string, p: { lat: number; lon: number }): CifpRunway => ({
  ident,
  thresholdElevationFt: null,
  localizer: null,
  lat: p.lat,
  lon: p.lon,
  displacedThresholdFt: null,
});
const names = (rs: Runway[]) => rs.map((r) => r.ends.map((e) => e.ident).join('/'));

describe('runway names from CIFP (scenery lags a renumbering)', () => {
  const base = [rwy(end('16', A, 170), end('34', B, 350))];

  it('renames both ends when CIFP has both thresholds', () => {
    const out = renameRunways(base, [cifp('RW17', A), cifp('RW35', B)]);
    expect(names(out)).toEqual(['17/35']);
    expect(out[0]!.ends[0]!.sceneryIdent).toBe('16');
  });

  it('one CIFP end: the other end takes the reciprocal', () => {
    expect(names(renameRunways(base, [cifp('RW17', A)]))).toEqual(['17/35']);
  });

  it('keeps the scenery name when the threshold is elsewhere or the number moved 3+', () => {
    expect(names(renameRunways(base, [cifp('RW17', destination(A, 90, 0.5))]))).toEqual(['16/34']);
    expect(names(renameRunways(base, [cifp('RW19', A)]))).toEqual(['16/34']);
  });

  it('formatting alone is not a rename; L/R must match and swap on the reciprocal', () => {
    const pad = [rwy(end('1', A, 10), end('19', B, 190))];
    expect(renameRunways(pad, [cifp('RW01', A)])[0]!.ends[0]!.sceneryIdent).toBeUndefined();
    const lr = [rwy(end('16L', A, 170), end('34R', B, 350))];
    expect(names(renameRunways(lr, [cifp('RW17L', A)]))).toEqual(['17L/35R']);
    expect(names(renameRunways(lr, [cifp('RW17R', A)]))).toEqual(['16L/34R']);
  });

  it('never takes a name another runway already has, never duplicates', () => {
    const C = destination(A, 80, 0.05);
    const D = destination(C, 70, 1.2);
    const two = [
      rwy(end('05', A, 50), end('23', destination(A, 50, 1.2), 230)),
      rwy(end('07', C, 70), end('25', D, 250)),
    ];
    // CIFP RW07 lies within 0.1 nm of the 05 threshold too: it stays with runway 07.
    expect(names(renameRunways(two, [cifp('RW07', A), cifp('RW07', C)]))).toEqual([
      '05/23',
      '07/25',
    ]);
  });
});
