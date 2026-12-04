import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMvaAixm } from '../../../src/core/mva/aixm';
import { MvaIndex, labelPoint, type MvaChart } from '../../../src/core/mva/MvaIndex';
import { parseXml, XmlError } from '../../../src/core/util/xml';
import { bbox } from '../../../src/core/geo/geo';
import { MvaStore } from '../../../src/main/mva';

// Invented fixture (fixtures/mva-synthetic/README.md): A 2000 with a hole,
// B 3500 filling the hole, C 2500 east of A.
const FIXTURE = join(__dirname, '../../../fixtures/mva-synthetic/ZZZ_MVA_FUS3.xml');
const XML = readFileSync(FIXTURE, 'utf8');

const chartOf = (xml: string, label = 'ZZZ FUS3', id = 'a'.repeat(16)): MvaChart => {
  const p = parseMvaAixm(xml);
  return {
    schema: 1,
    id,
    label,
    version: p.version,
    facility: p.facility,
    chart: p.chart,
    sourceFile: 'x',
    sha256: '0'.repeat(64),
    importedAtMs: 0,
    sectors: p.sectors,
  };
};

describe('xml reader', () => {
  it('drops namespace prefixes, decodes entities, refuses DTDs', () => {
    const d = parseXml('<?xml version="1.0"?><a:r x:k="1 &amp; 2"><b:c>&lt;t&gt;</b:c><d/></a:r>');
    expect(d.name).toBe('r');
    expect(d.attrs['k']).toBe('1 & 2');
    expect(d.children.map((c) => c.name)).toEqual(['c', 'd']);
    expect(d.children[0]!.text).toBe('<t>');
    expect(() => parseXml('<!DOCTYPE r [<!ENTITY x "y">]><r>&x;</r>')).toThrow(XmlError);
    expect(() => parseXml('<r><a></r>')).toThrow(/mismatched/);
    expect(() => parseXml('<r>')).toThrow(/unclosed/);
  });
});

describe('AIXM MVA parser', () => {
  it('reads sectors, floors, holes and the FAA version naming', () => {
    const p = parseMvaAixm(XML);
    expect(p.issues).toEqual([]);
    expect(p).toMatchObject({ version: 'ZZZ_MVA_FUS3_9999_v1', facility: 'ZZZ', chart: 'FUS3' });
    expect(p.sectors.map((s) => [s.name, s.floorFt, s.holes.length])).toEqual([
      ['A', 2000, 1],
      ['B', 3500, 0],
      ['C', 2500, 0],
    ]);
    // CRS84: first number is longitude
    expect(p.sectors[0]!.exterior[0]).toEqual({ lon: -21, lat: -31 });
  });

  it('rejects sectors it cannot read exactly (never repairs)', () => {
    const bad = (from: string, to: string) => parseMvaAixm(XML.replace(from, to)).issues;
    expect(bad('uom="FT">2000', 'uom="M">2000')).toEqual([
      'sector A: minimumLimit in M, expected FT',
    ]);
    expect(bad('<ns3:minimumLimitReference>MSL', '<ns3:minimumLimitReference>SFC')[0]).toMatch(
      /SFC, expected MSL/,
    );
    expect(bad('urn:ogc:def:crs:OGC:1.3:CRS84', 'urn:ogc:def:crs:EPSG::4326')[0]).toMatch(
      /expected CRS84/,
    );
    expect(bad('-21 -31</ns1:posList>', '-21 -30.9</ns1:posList>')[0]).toMatch(/not closed/);
    expect(() => parseMvaAixm('<r/>')).toThrow(/not an AIXM message/);
    expect(() => parseMvaAixm('not xml <')).toThrow(/not readable XML/);
  });
});

describe('MVA index', () => {
  const idx = new MvaIndex([chartOf(XML)]);

  it('looks up a sector, honours holes, and has no value outside charts', () => {
    expect(idx.at({ lat: -29.8, lon: -20.8 })?.floorFt).toBe(2000); // A
    expect(idx.at({ lat: -30, lon: -20 })?.floorFt).toBe(3500); // in A's hole → B
    expect(idx.at({ lat: -30, lon: -18.5 })?.floorFt).toBe(2500); // C
    expect(idx.at({ lat: -30, lon: -17 })).toBeNull(); // nothing covers it
  });

  it('uses the highest of overlapping charts', () => {
    const fus5 = chartOf(XML.replace('uom="FT">2000', 'uom="FT">2700'), 'ZZZ FUS5', 'b'.repeat(16));
    const both = new MvaIndex([chartOf(XML), fus5]);
    const h = both.at({ lat: -29.8, lon: -20.8 });
    expect(h?.floorFt).toBe(2700);
    expect(h?.sources.map((s) => `${s.chart} ${s.sector} ${s.floorFt}`)).toEqual([
      'ZZZ FUS3 A 2000',
      'ZZZ FUS5 A 2700',
    ]);
  });

  it('along a path: highest value, or unusable when any point is uncovered', () => {
    expect(
      idx.along([
        { lat: -29.8, lon: -20.8 },
        { lat: -30, lon: -20 },
      ]),
    ).toEqual({ floorFt: 3500, uncoveredAt: null });
    expect(
      idx.along([
        { lat: -29.8, lon: -20.8 },
        { lat: -30, lon: -17 },
      ]).floorFt,
    ).toBeNull();
  });

  it('label points fall inside their sector (not in a hole)', () => {
    for (const s of chartOf(XML).sectors) {
      const p = labelPoint(s, bbox(s.exterior));
      expect(idx.at(p)?.sources.some((x) => x.sector === s.name)).toBe(true);
    }
  });
});

describe('MVA store', () => {
  let dir: string | null = null;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it('imports, dedupes by content, persists, removes; refuses invalid files whole', () => {
    dir = mkdtempSync(join(tmpdir(), 'mva-'));
    const s = new MvaStore(join(dir, 'store'));
    const r = s.importFile(FIXTURE);
    expect(r.ok && r.chart).toMatchObject({ label: 'ZZZ FUS3', sectors: 3 });
    expect(s.importFile(FIXTURE).ok).toBe(true);
    expect(s.list()).toHaveLength(1);
    expect(new MvaStore(join(dir, 'store')).index().at({ lat: -30, lon: -20 })?.floorFt).toBe(3500);
    const bad = join(dir, 'bad.xml');
    writeFileSync(bad, XML.replace('uom="FT">3500', 'uom="M">3500'));
    const b = s.importFile(bad);
    expect(!b.ok && b.error).toMatch(/sector B: minimumLimit in M/);
    s.remove(s.list()[0]!.id);
    expect(s.list()).toEqual([]);
    expect(s.index().isEmpty).toBe(true);
  });
});
