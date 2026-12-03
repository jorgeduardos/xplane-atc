import { describe, expect, it } from 'vitest';
import { describeIssue, parseRoute } from '../../../src/core/flightplan/routeParser';
import { fakeNav } from './fake-nav';

const idents = (r: ReturnType<typeof parseRoute>) => r.waypoints.map((w) => `${w.ident}:${w.via}`);

describe('parseRoute (synthetic navdata)', () => {
  it('direct route, airports at both ends', () => {
    const r = parseRoute(fakeNav, 'zzaa', 'ZZBB', 'DCT QQONE DCT QQTRE');
    expect(r.issues).toEqual([]);
    expect(idents(r)).toEqual(['ZZAA:ADEP', 'QQONE:DCT', 'QQTRE:DCT', 'ZZBB:ADES']);
  });

  it('tolerates airports repeated inside the route string and implicit DCT', () => {
    const r = parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'ZZAA QQONE ZZBB');
    expect(idents(r)).toEqual(['ZZAA:ADEP', 'QQONE:DCT', 'ZZBB:ADES']);
  });

  it('expands an airway between entry and exit', () => {
    const r = parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'ZZA Q1 QQTRE');
    expect(r.issues).toEqual([]);
    expect(idents(r)).toEqual([
      'ZZAA:ADEP',
      'ZZA:DCT',
      'QQONE:Q1',
      'QQTWO:Q1',
      'QQTRE:Q1',
      'ZZBB:ADES',
    ]);
    // the duplicate QQTWO in region YY is not picked
    expect(r.waypoints[3]!.region).toBe('ZZ');
  });

  it('expands airways in reverse when bidirectional', () => {
    const r = parseRoute(fakeNav, 'ZZBB', 'ZZAA', 'QQTRE Q1 ZZA');
    expect(idents(r).slice(1, -1)).toEqual(['QQTRE:DCT', 'QQTWO:Q1', 'QQONE:Q1', 'ZZA:Q1']);
  });

  it('respects one-way airways', () => {
    expect(parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'QQONE Q2 QQTWO').issues).toEqual([]);
    const back = parseRoute(fakeNav, 'ZZBB', 'ZZAA', 'QQTWO Q2 QQONE');
    expect(back.issues).toEqual([
      { kind: 'no_airway_path', airway: 'Q2', from: 'QQTWO', to: 'QQONE' },
    ]);
  });

  it('resolves duplicate idents nearest to the previous waypoint', () => {
    const r = parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'QQTWO');
    expect(r.waypoints[1]).toMatchObject({ region: 'ZZ', lat: -30 });
  });

  it('reports problems instead of guessing', () => {
    const r = parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'DCT NOPE QQFAR Q1 12345');
    expect(r.issues.map((i) => i.kind)).toEqual([
      'unknown_identifier',
      'far_from_previous',
      'not_on_airway',
      'unsupported_token',
    ]);
    expect(r.waypoints.map((w) => w.ident)).toEqual(['ZZAA', 'QQFAR', 'ZZBB']);
    expect(describeIssue(r.issues[0]!)).toMatch(/NOPE: not found/);
  });

  it('flags an airway with no exit', () => {
    expect(parseRoute(fakeNav, 'ZZAA', 'ZZBB', 'ZZA Q1').issues).toEqual([
      { kind: 'airway_without_exit', airway: 'Q1' },
    ]);
  });

  it('unknown airports yield no waypoints', () => {
    const r = parseRoute(fakeNav, 'ZZXX', 'ZZBB', 'DCT QQONE');
    expect(r.waypoints).toEqual([]);
    expect(r.issues).toEqual([{ kind: 'unknown_identifier', token: 'ZZXX' }]);
  });
});
