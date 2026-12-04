import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AptDatParser, type AptRecord } from '../../../src/core/navdata/parsers/aptDat';
import { AtcDatParser } from '../../../src/core/navdata/parsers/atcDat';
import {
  approachName,
  approachParts,
  assembleProcedures,
  parseArincCoord,
  parseCifp,
} from '../../../src/core/navdata/parsers/cifp';
import { parseHeader, tenKhzToKhz } from '../../../src/core/navdata/parsers/common';
import {
  parseAwyLine,
  parseFixLine,
  parseNavLine,
} from '../../../src/core/navdata/parsers/earthDat';
import {
  OpenAirParser,
  parseAltitude,
  parseCoord,
} from '../../../src/core/navdata/parsers/openAir';
import type { AtcFacility, Airspace } from '../../../src/core/navdata/types';

// All values are synthetic (see fixtures/navdata-synthetic/README.md).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
const DEF = join(XP, 'Resources/default data');
const read = (p: string) => readFileSync(p, 'utf8').split('\n');

describe('common', () => {
  it('parses the header cycle', () => {
    expect(parseHeader('1200 Version - data cycle 9999, build 0, x')).toEqual({
      version: 1200,
      cycle: '9999',
    });
    expect(parseHeader('garbage')).toEqual({ version: null, cycle: null });
  });
  it('restores the truncated 25 kHz digit of 10 kHz units', () => {
    expect(tenKhzToKhz(11800)).toBe(118000);
    expect(tenKhzToKhz(12267)).toBe(122675);
    expect(tenKhzToKhz(12250)).toBe(122500);
  });
});

describe('apt.dat', () => {
  const recs: AptRecord[] = [];
  const p = new AptDatParser((r) => recs.push(r));
  for (const l of read(join(XP, 'Global Scenery/Global Airports/Earth nav data/apt.dat')))
    p.line(l);
  p.end();

  it('emits airports with metadata, runways and frequencies', () => {
    const a = recs.find((r) => r.airport.icao === 'ZZAA')!;
    expect(a.airport).toMatchObject({
      name: 'Synthetic Field One',
      elevationFt: 100,
      lat: -30,
      lon: -20,
      transitionAltFt: 9000,
      icaoCode: 'ZZAA',
      type: 'land',
    });
    expect(a.runways).toHaveLength(1);
    const [e1, e2] = a.runways[0]!.ends;
    expect(e1.ident).toBe('09');
    expect(e1.displacedThresholdM).toBe(60);
    expect(e1.headingTrueDeg).toBeCloseTo(90, 1);
    expect(e2.headingTrueDeg).toBeCloseTo(270, 1);
    expect(a.runways[0]!.lengthM).toBeGreaterThan(1900);
    expect(a.frequencies.map((f) => [f.kind, f.khz])).toEqual([
      ['atis', 122000],
      ['ground', 121000],
      ['tower', 118000],
      ['approach', 125000],
    ]);
  });
  it('falls back to legacy freqs and runway-centroid position', () => {
    const b = recs.find((r) => r.airport.icao === 'ZZBB')!;
    expect(b.frequencies).toEqual([
      { airport: 'ZZBB', kind: 'unicom', khz: 122675, name: 'SYN CTAF' },
    ]);
    expect(b.airport.lat).toBeCloseTo(-30.505, 6);
    expect(b.airport.icaoCode).toBeNull();
  });
  it('skips airports without any usable position', () => {
    expect(recs.some((r) => r.airport.icao === 'ZZHP')).toBe(false);
  });
});

describe('earth_*.dat', () => {
  it('fixes', () => {
    expect(parseFixLine(' -30.2 -20.2 ZZIAF ZZAA ZZ 4194372')).toEqual({
      ident: 'ZZIAF',
      lat: -30.2,
      lon: -20.2,
      terminal: 'ZZAA',
      region: 'ZZ',
    });
    expect(parseFixLine(' -30.1 -20.1 ZZFIX ENRT ZZ 2115159')?.terminal).toBeNull();
    expect(parseFixLine(' bad line')).toBeNull();
    expect(parseFixLine(' 95 0 ZZX ENRT ZZ 1')).toBeNull();
  });
  it('navaids with unit conversion', () => {
    const lines = read(join(DEF, 'earth_nav.dat'));
    const ndb = parseNavLine(lines[2]!)!;
    expect(ndb).toMatchObject({ type: 'NDB', khz: 350, name: 'SYNTHETIC NDB', runway: null });
    const vor = parseNavLine(lines[3]!)!;
    expect(vor).toMatchObject({ type: 'VOR', khz: 110300, aux: -5, terminal: null });
    const ils = parseNavLine(lines[5]!)!;
    expect(ils).toMatchObject({
      type: 'ILS',
      ident: 'IZZA',
      runway: '09',
      terminal: 'ZZAA',
      khz: 109100,
      name: 'ILS-cat-I',
    });
    expect(parseNavLine(lines[6]!)).toBeNull(); // glideslope: not imported
  });
  it('airways split multi-name segments', () => {
    const segs = parseAwyLine('ZZFIX ZZ 11 ZZV ZZ 3 N 1  30 180 Q901-Q902');
    expect(segs.map((s) => s.name)).toEqual(['Q901', 'Q902']);
    expect(segs[0]).toMatchObject({
      from: 'ZZFIX',
      to: 'ZZV',
      direction: 'N',
      level: 'low',
      baseFl: 30,
      topFl: 180,
    });
    expect(parseAwyLine('ZZFIX ZZ 11 ZZV ZZ 3 X 1 30 180 Q9')).toEqual([]);
  });
});

describe('atc.dat', () => {
  const out: AtcFacility[] = [];
  const p = new AtcDatParser((f) => out.push(f));
  for (const l of read(join(XP, 'Resources/default scenery/1200 atc data/Earth nav data/atc.dat')))
    p.line(l);

  it('parses facilities, polygons and merges CHAN/FREQ', () => {
    expect(out.map((f) => f.name)).toEqual(['SYNTH TWR', 'SYNTH APP', 'SYNTH']);
    const twr = out[0]!;
    expect(twr).toMatchObject({
      role: 'twr',
      airportIcao: 'ZZAA',
      airspaceClass: 'D',
      transitionAltFt: 9000,
    });
    expect(twr.frequenciesKhz).toEqual([118000, 126675]); // FREQ 12667 refined by CHAN, not duplicated
    expect(twr.polygons[0]).toMatchObject({ floorFt: 0, ceilingFt: 2599 });
    expect(twr.polygons[0]!.ring).toHaveLength(4);
  });
  it('rejects facilities without a role', () => {
    expect(p.rejected).toBe(1);
  });
});

describe('OpenAir', () => {
  it('parses areas and rejects degenerate polygons', () => {
    const out: Airspace[] = [];
    const p = new OpenAirParser((a) => out.push(a));
    for (const l of read(join(DEF, 'airspaces/airspace.txt'))) p.line(l);
    p.end();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      cls: 'D',
      name: 'ZZAA SYNTHETIC D',
      floor: { kind: 'sfc' },
      ceiling: { kind: 'msl', ft: 2600 },
    });
    expect(out[0]!.ring[0]!.lat).toBeCloseTo(-29.91667, 4);
    expect(p.rejected).toBe(1);
  });
  it('altitude forms', () => {
    expect(parseAltitude('FL180')).toEqual({ kind: 'fl', fl: 180 });
    expect(parseAltitude('1200 AGL')).toEqual({ kind: 'agl', ft: 1200 });
    expect(parseAltitude('UNL')).toEqual({ kind: 'unl' });
    expect(parseAltitude('weird')).toEqual({ kind: 'unknown', raw: 'weird' });
    expect(parseCoord('nonsense')).toBeNull();
  });
});

describe('CIFP', () => {
  const file = parseCifp('ZZAA', readFileSync(join(DEF, 'CIFP/ZZAA.dat'), 'utf8'));
  it('parses legs and runways, counting bad lines', () => {
    expect(file.rejected).toBe(1);
    expect(file.runways[0]).toMatchObject({
      ident: 'RW09',
      thresholdElevationFt: 60,
      localizer: 'IZZA',
    });
    expect(file.runways[0]!.lat).toBeCloseTo(-30, 6);
    expect(file.runways[0]!.lon).toBeCloseTo(-20.01, 6);
  });
  it('assembles transitions, final and missed segments with fix roles', () => {
    const [proc] = assembleProcedures(file);
    expect(proc).toMatchObject({
      kind: 'APPCH',
      ident: 'R09',
      name: 'RNAV (GPS) RWY 09',
      runway: '09',
    });
    const parts = approachParts(proc!);
    expect(parts.transitions.map((t) => t.name)).toEqual(['ZZIAF']);
    expect(parts.transitions[0]!.legs[0]!.roles.iaf).toBe(true);
    expect(parts.final.map((l) => l.fix)).toEqual(['ZZINT', 'ZZFAF', 'RW09']);
    const [facf, faf, map] = parts.final;
    expect(facf!.roles.facf).toBe(true);
    expect(facf!.transitionAltFt).toBe(18000);
    expect(faf).toMatchObject({
      courseDeg: 90,
      distanceNm: 5,
      altitudeDescription: '+',
      altitude1: { ft: 1600 },
    });
    expect(faf!.roles.faf).toBe(true);
    expect(map!.roles.map).toBe(true);
    expect(map!.verticalAngleDeg).toBe(-3);
    expect(map!.fixClass).toBe('PG');
    expect(parts.missed.map((l) => l.pathTerminator)).toEqual(['CA', 'HM']);
    expect(parts.missed[1]).toMatchObject({ turnDirection: 'R', courseDeg: 270, distanceNm: 4 });
    expect(parts.missed[1]!.roles.holding).toBe(true);
  });
  it('names approach idents', () => {
    expect(approachName('I14')).toBe('ILS RWY 14');
    expect(approachName('R32-Z')).toBe('RNAV (GPS) Z RWY 32');
    expect(approachName('R09Y')).toBe('RNAV (GPS) Y RWY 09');
    expect(approachName('VORA')).toBe('VOR-A');
    expect(approachName('RNVB')).toBe('RNAV (GPS)-B');
    expect(approachName('??')).toBe('??');
  });
  it('ARINC coordinates', () => {
    expect(parseArincCoord('N29161818')).toBeCloseTo(29 + 16 / 60 + 18.18 / 3600, 9);
    expect(parseArincCoord('W094520353')).toBeCloseTo(-(94 + 52 / 60 + 3.53 / 3600), 9);
    expect(parseArincCoord('X1')).toBeNull();
  });
});
