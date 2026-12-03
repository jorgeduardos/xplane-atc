import {
  runwayGeom,
  type AirportGeom,
  type FlightContext,
} from '../../../src/core/flightstate/context';
import type { FlightPlan } from '../../../src/core/flightplan/types';
import { bearingTrueDeg, distanceNm } from '../../../src/core/geo/geo';

// Invented world in the open South Atlantic (see fixtures/navdata-synthetic/README.md).
// ZZAA: runway 09/27 at -30.00, -20.01..-19.99, elev 100.
// ZZBB: runway 09/27 at -30.00, -21.22..-21.20, elev 100. RNAV 27: QQIAF → QQIF → QQFAF → RW27.

const rw = (airport: string, w: number, e: number) => {
  const a = { lat: -30, lon: w };
  const b = { lat: -30, lon: e };
  return runwayGeom(airport, {
    airport,
    widthM: 30,
    surface: 1,
    lengthM: distanceNm(a, b) * 1852,
    ends: [
      { ident: '09', ...a, displacedThresholdM: 0, headingTrueDeg: bearingTrueDeg(a, b) },
      { ident: '27', ...b, displacedThresholdM: 0, headingTrueDeg: bearingTrueDeg(b, a) },
    ],
  });
};

export const ZZAA: AirportGeom = {
  icao: 'ZZAA',
  lat: -30,
  lon: -20,
  elevationFt: 100,
  runways: [rw('ZZAA', -20.01, -19.99)],
};
export const ZZBB: AirportGeom = {
  icao: 'ZZBB',
  lat: -30,
  lon: -21.21,
  elevationFt: 100,
  runways: [rw('ZZBB', -21.22, -21.2)],
};

export const QQMID = { lat: -30, lon: -20.5 };
export const QQIAF = { lat: -30, lon: -20.9 };
export const QQIF = { lat: -30, lon: -21.0077 };
export const QQFAF = { lat: -30, lon: -21.1039 };
export const RW27 = { lat: -30, lon: -21.2 };

export const PLAN: FlightPlan = {
  schema: 1,
  callsign: 'TEST1',
  aircraftIcao: 'TEST',
  flightRules: 'IFR',
  departure: 'ZZAA',
  departureRunway: '27',
  sid: null,
  destination: 'ZZBB',
  arrivalRunway: '27',
  star: null,
  approach: { ident: 'R27', transition: 'QQIAF' },
  alternate: null,
  cruiseAltFt: 3000,
  cruiseTasKt: 100,
  routeText: 'DCT QQMID',
  waypoints: [
    {
      ident: 'ZZAA',
      kind: 'airport',
      region: null,
      navaidType: null,
      lat: -30,
      lon: -20,
      via: 'ADEP',
      altFt: null,
    },
    {
      ident: 'QQMID',
      kind: 'fix',
      region: 'ZZ',
      navaidType: null,
      ...QQMID,
      via: 'DCT',
      altFt: null,
    },
    {
      ident: 'ZZBB',
      kind: 'airport',
      region: null,
      navaidType: null,
      lat: -30,
      lon: -21.21,
      via: 'ADES',
      altFt: null,
    },
  ],
  cycle: '9999',
  remarks: '',
};

export const CONTEXT: FlightContext = {
  plan: PLAN,
  departure: ZZAA,
  destination: ZZBB,
  others: [],
  approach: {
    airport: 'ZZBB',
    ident: 'R27',
    transition: 'QQIAF',
    fixes: [
      { ident: 'QQIAF', role: 'IAF', roles: ['IAF'], ...QQIAF, minAltFt: 3000 },
      { ident: 'QQIF', role: 'IF', roles: ['IF'], ...QQIF, minAltFt: 2500 },
      { ident: 'QQFAF', role: 'FAF', roles: ['FAF'], ...QQFAF, minAltFt: 1600 },
      { ident: 'RW27', role: 'MAP', roles: ['MAP'], ...RW27, minAltFt: null },
    ],
  },
  issues: [],
};
