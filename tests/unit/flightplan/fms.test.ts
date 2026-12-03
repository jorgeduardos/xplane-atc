import { describe, expect, it } from 'vitest';
import { fmsToPlan, parseFms, writeFms } from '../../../src/core/flightplan/fms';
import { parseRoute } from '../../../src/core/flightplan/routeParser';
import { fakeNav } from './fake-nav';

// Synthetic data only (see fake-nav.ts).
const SAMPLE = `I
1100 Version
CYCLE 9999
ADEP ZZAA
DEPRWY RW09
ADES ZZBB
DESRWY RW27
APP R27
APPTRANS QQTRE
NUMENR 5
1 ZZAA ADEP 100.000000 -30.000000 -20.000000
3 ZZA DRCT 0.000000 -30.000000 -20.500000
11 QQONE Q1 0.000000 -30.000000 -21.000000
11 QQTWO Q1 0.000000 -30.000000 -21.500000
1 ZZBB ADES 0.000000 -30.000000 -22.500000
`;

describe('.fms v1100', () => {
  it('parses a valid file', () => {
    const r = parseFms(SAMPLE.replace(/\n/g, '\r\n'));
    expect(r.errors).toEqual([]);
    expect(r.file).toMatchObject({
      cycle: '9999',
      adep: 'ZZAA',
      depRwy: 'RW09',
      ades: 'ZZBB',
      app: 'R27',
      appTrans: 'QQTRE',
    });
    expect(r.file!.waypoints).toHaveLength(5);
    expect(r.file!.waypoints[2]).toEqual({
      type: 11,
      ident: 'QQONE',
      via: 'Q1',
      altFt: 0,
      lat: -30,
      lon: -21,
    });
  });

  it('converts to a plan, checks positions against navdata, rebuilds the route text', () => {
    const { plan, warnings } = fmsToPlan(parseFms(SAMPLE).file!, fakeNav);
    expect(warnings).toEqual([]);
    expect(plan).toMatchObject({
      departure: 'ZZAA',
      departureRunway: '09',
      destination: 'ZZBB',
      arrivalRunway: '27',
      approach: { ident: 'R27', transition: 'QQTRE' },
      routeText: 'DCT ZZA Q1 QQTWO',
    });
    expect(plan.waypoints[0]!.altFt).toBe(100);
    expect(plan.waypoints[2]!.region).toBe('ZZ');
  });

  it('warns when the file disagrees with navdata', () => {
    const moved = SAMPLE.replace(
      '11 QQONE Q1 0.000000 -30.000000 -21.000000',
      '11 QQONE Q1 0.000000 -30.100000 -21.000000',
    );
    const { warnings } = fmsToPlan(parseFms(moved).file!, fakeNav);
    expect(warnings).toEqual(['QQONE: file position differs from navdata by 6.0 nm']);
    const unknown = SAMPLE.replace(' QQTWO ', ' QQNOP ');
    expect(fmsToPlan(parseFms(unknown).file!, fakeNav).warnings[0]).toMatch(/QQNOP: not found/);
  });

  it('rejects malformed files', () => {
    expect(parseFms('hello').errors.length).toBeGreaterThan(0);
    expect(parseFms(SAMPLE.replace('1100 Version', '3 Version')).errors[0]).toMatch(/unsupported/);
    expect(
      parseFms(SAMPLE.replace('-30.000000 -21.000000', '-95.000000 -21.000000')).errors,
    ).toEqual(['line 13: invalid waypoint']);
    expect(parseFms(SAMPLE.replace('ADEP ZZAA\n', '')).errors).toContain('missing ADEP/DEP');
    expect(parseFms(SAMPLE.replace('APP R27', 'APP ../../x')).errors[0]).toMatch(/invalid APP/);
    expect(parseFms('x'.repeat(300_000)).errors).toEqual(['file too large for a flight plan']);
  });

  it('warns on count mismatch and unknown keywords', () => {
    const r = parseFms(
      SAMPLE.replace('NUMENR 5', 'NUMENR 6').replace('CYCLE 9999', 'CYCLE 9999\nFOO bar'),
    );
    expect(r.warnings).toEqual([
      'line 4: unknown keyword FOO ignored',
      'NUMENR says 6 but 5 waypoints were found',
    ]);
  });

  it('round-trips through writeFms', () => {
    const route = parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'ZZA Q1 QQTWO');
    const text = writeFms({
      cycle: '9999',
      departure: 'ZZAA',
      departureRunway: '09',
      sid: null,
      destination: 'ZZBB',
      arrivalRunway: '27',
      star: null,
      approach: { ident: 'R27', transition: 'QQTRE' },
      waypoints: route.waypoints,
    });
    expect(text).toBe(SAMPLE.replace('100.000000', '0.000000').replace('3 ZZA DRCT', '3 ZZA DRCT'));
    const back = parseFms(text);
    expect(back.errors).toEqual([]);
    expect(fmsToPlan(back.file!, fakeNav).plan.routeText).toBe('DCT ZZA Q1 QQTWO');
  });

  it('writes NDBs with type 2 and VORs with type 3', () => {
    const base = {
      kind: 'navaid' as const,
      region: 'ZZ',
      lat: -30,
      lon: -20.5,
      via: 'DCT',
      altFt: null,
    };
    const text = writeFms({
      cycle: null,
      departure: 'ZZAA',
      departureRunway: null,
      sid: null,
      destination: 'ZZBB',
      arrivalRunway: null,
      star: null,
      approach: null,
      waypoints: [
        { ...base, ident: 'ZZN', navaidType: 'NDB' },
        { ...base, ident: 'ZZV', navaidType: 'VOR' },
      ],
    });
    expect(text).toContain('\n2 ZZN DRCT');
    expect(text).toContain('\n3 ZZV DRCT');
    expect(text).toContain('CYCLE 0000');
  });
});
