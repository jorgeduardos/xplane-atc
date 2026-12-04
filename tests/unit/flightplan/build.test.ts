import { describe, expect, it } from 'vitest';
import { buildFlightPlan, type ProcedureLookup } from '../../../src/core/flightplan/build';
import { fakeNav } from './fake-nav';

// Synthetic airports ZZAA → ZZBB (fake-nav). Approach idents are invented
// in the CIFP ident format; not real procedures.
const procs: ProcedureLookup = {
  runwayIdents: () => ['09', '27', '18', '36'],
  procedures: (icao) =>
    icao === 'ZZBB'
      ? [
          { kind: 'APPCH', ident: 'R27', transitions: ['QQTRE'] },
          { kind: 'APPCH', ident: 'I27', transitions: [] },
          { kind: 'APPCH', ident: 'R18-Y', transitions: [] },
          { kind: 'APPCH', ident: 'R18-Z', transitions: [] },
        ]
      : [],
};
const req = (approach: string, transition: string | null = null) => ({
  callsign: 'N123ZZ',
  aircraftIcao: 'PA28',
  flightRules: 'IFR' as const,
  departure: 'ZZAA',
  departureRunway: null,
  sid: null,
  destination: 'ZZBB',
  arrivalRunway: null,
  star: null,
  approach: { ident: approach, transition },
  alternate: null,
  cruiseAltFt: 3000,
  cruiseTasKt: null,
  routeText: 'DCT',
  remarks: '',
});
const build = (a: string, t: string | null = null) =>
  buildFlightPlan({ ...fakeNav, ...procs }, procs, req(a, t), null);

describe('approach entry in the flight plan', () => {
  it('takes the CIFP ident as is', () => {
    expect(build('R27').plan?.approach).toEqual({ ident: 'R27', transition: null });
  });

  it('takes a chart name and stores the CIFP ident', () => {
    for (const name of ['RNAV 27', 'rnav (gps) rwy 27', 'GPS 27'])
      expect(build(name, 'qqtre').plan?.approach).toEqual({ ident: 'R27', transition: 'QQTRE' });
    expect(build('ILS 27').plan?.approach?.ident).toBe('I27');
    expect(build('RNAV Z 18').plan?.approach?.ident).toBe('R18-Z');
  });

  it('several matches: asks for one, listing them', () => {
    const r = build('RNAV 18');
    expect(r.plan).toBeNull();
    expect(r.issues).toEqual([
      {
        kind: 'ambiguous_procedure',
        procedure: 'RNAV 18',
        airport: 'ZZBB',
        matches: ['R18-Y RNAV (GPS) Y RWY 18', 'R18-Z RNAV (GPS) Z RWY 18'],
      },
    ]);
  });

  it('no match: lists the published approaches', () => {
    const r = build('VOR 09');
    expect(r.issues[0]).toMatchObject({ kind: 'unknown_procedure', procedure: 'VOR 09' });
    expect((r.issues[0] as { choices: string[] }).choices).toContain('I27 ILS RWY 27');
  });
});
