import { z } from 'zod';
import { bearingTrueDeg, distanceNm, type LatLon } from '../../geo/geo';
import type { NavDataRepository } from '../../navdata/repository';
import type { DataSource, ToolContext, ToolResult, ToolSpec } from './types';

// Read-only tools (Phase 3). Every value comes from the simulator, navdata,
// the flight plan or the flight-state engine, with its source in meta.
// Anything missing is listed in `unavailable`, never filled in.

const Ident = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{2,7}$/, 'identifier: 2-7 letters or digits')
  .transform((s) => s.toUpperCase());

const NoArgs = z.object({}).strict();

export const mhz = (khz: number): string => (khz / 1000).toFixed(3);
const round = (v: number, dp = 0): number => Math.round(v * 10 ** dp) / 10 ** dp;
const norm360 = (d: number): number => ((d % 360) + 360) % 360;

function result<T>(
  ctx: ToolContext,
  data: T,
  sources: DataSource[],
  units: Record<string, string>,
  extra: Partial<ToolResult<T>> = {},
): ToolResult<T> {
  const navCycle = sources.includes('navdata') ? ctx.nav()?.navCycle() : null;
  return {
    ok: true,
    data,
    ...extra,
    meta: {
      at: new Date(ctx.nowMs()).toISOString(),
      sources,
      ...(navCycle ? { navCycle } : {}),
      units,
    },
  };
}

function fail(ctx: ToolContext, code: string, message: string): ToolResult {
  return {
    ok: false,
    error: { code, message },
    meta: { at: new Date(ctx.nowMs()).toISOString(), sources: [], units: {} },
  };
}

/** Live aircraft position for relative geometry; null when missing or stale (rule 9). */
function aircraftPos(ctx: ToolContext): { pos: LatLon; magVarDeg: number | null } | null {
  const t = ctx.telemetry();
  if (!t || t.quality.stale) return null;
  return { pos: { lat: t.position.latDeg, lon: t.position.lonDeg }, magVarDeg: t.motion.magVarDeg };
}

/** Distance and magnetic bearing from the aircraft, or the reason they're unavailable. */
function fromAircraft(ctx: ToolContext, p: LatLon) {
  const a = aircraftPos(ctx);
  if (!a)
    return {
      geo: null,
      unavailable: [
        {
          field: 'from_aircraft',
          reason: (ctx.telemetry() ? 'stale' : 'sim_not_providing') as 'stale',
        },
      ],
    };
  const brgTrue = bearingTrueDeg(a.pos, p);
  return {
    geo: {
      distance_nm: round(distanceNm(a.pos, p), 1),
      bearing_true_deg: round(norm360(brgTrue)),
      bearing_mag_deg: a.magVarDeg === null ? null : round(norm360(brgTrue - a.magVarDeg)),
    },
    unavailable:
      a.magVarDeg === null
        ? [{ field: 'bearing_mag_deg', reason: 'sim_not_providing' as const }]
        : [],
  };
}

function navOrFail(ctx: ToolContext): NavDataRepository | ToolResult {
  const nav = ctx.nav();
  return nav ?? fail(ctx, 'navdata_unavailable', 'Navigation data is not loaded.');
}
const isResult = (v: unknown): v is ToolResult =>
  typeof v === 'object' && v !== null && 'meta' in v;

export const getAircraftState: ToolSpec<typeof NoArgs> = {
  name: 'get_aircraft_state',
  description:
    'Current simulator state of the pilot aircraft: altitude, heading, speed, vertical speed, squawk, radio, flight phase. Use for altitude, heading or speed questions.',
  class: 'read',
  args: NoArgs,
  run(_a, ctx) {
    const t = ctx.telemetry();
    if (!t)
      return fail(
        ctx,
        'no_telemetry',
        'No simulator data. Say you do not have the aircraft on radar.',
      );
    if (t.quality.stale)
      return fail(
        ctx,
        'telemetry_stale',
        'Simulator data is stale. Do not state position or altitude.',
      );
    const f = ctx.flight();
    const s = f.snapshot;
    const tx = t.radios.txSelect === 'com2' ? t.radios.com2 : t.radios.com1;
    const unavailable: ToolResult['unavailable'] = [];
    const need = <T>(field: string, v: T | null): T | null => {
      if (v === null) unavailable.push({ field, reason: 'sim_not_providing' });
      return v;
    };
    const num = (field: string, v: number | null, dp = 0): number | null =>
      need(field, v === null ? null : round(v, dp));
    return result(
      ctx,
      {
        callsign: t.aircraft.tailNumber,
        aircraft_type: t.aircraft.icaoType,
        indicated_altitude_ft: num('indicated_altitude_ft', t.position.altIndicatedFt),
        pressure_altitude_ft: num('pressure_altitude_ft', t.position.altPressureFt),
        altimeter_inhg: need(
          'altimeter_inhg',
          t.radios.altimeterInHg === null ? null : round(t.radios.altimeterInHg, 2),
        ),
        heading_mag_deg: need(
          'heading_mag_deg',
          t.motion.headingMagDeg === null ? null : round(t.motion.headingMagDeg),
        ),
        track_mag_deg: need(
          'track_mag_deg',
          t.motion.trackMagDeg === null ? null : round(t.motion.trackMagDeg),
        ),
        ground_speed_kt: round(t.motion.gsKt),
        indicated_airspeed_kt: need(
          'indicated_airspeed_kt',
          t.motion.iasKt === null ? null : round(t.motion.iasKt),
        ),
        vertical_speed_fpm: num('vertical_speed_fpm', t.position.vsFpm, -1),
        on_ground: t.state.onGround,
        squawk: need('squawk', t.radios.xpdr.code),
        transponder_mode: t.radios.xpdr.mode,
        transmit_frequency_mhz: need(
          'transmit_frequency_mhz',
          tx.activeKhz === null ? null : mhz(tx.activeKhz),
        ),
        flight_phase: f.phase,
        next_waypoint: s?.nextWaypoint ?? null,
        distance_to_destination_nm: s?.distDestNm == null ? null : round(s.distDestNm, 1),
        sim_paused: t.quality.paused,
      },
      ['simulator', 'flight_state'],
      {
        indicated_altitude_ft: 'ft MSL',
        vertical_speed_fpm: 'ft/min',
        ground_speed_kt: 'kt',
        distance_to_destination_nm: 'nm',
      },
      unavailable.length ? { unavailable } : {},
    );
  },
};

export const getFlightPlan: ToolSpec<typeof NoArgs> = {
  name: 'get_flight_plan',
  description:
    'The filed flight plan: callsign, type, departure, destination, route, approach, cruise altitude.',
  class: 'read',
  args: NoArgs,
  run(_a, ctx) {
    const p = ctx.plan();
    if (!p) return fail(ctx, 'no_flight_plan', 'No flight plan is on file.');
    return result(
      ctx,
      {
        callsign: p.callsign,
        aircraft_type: p.aircraftIcao,
        flight_rules: p.flightRules,
        departure: p.departure,
        departure_runway: p.departureRunway,
        sid: p.sid ? `${p.sid.ident}${p.sid.transition ? `.${p.sid.transition}` : ''}` : null,
        route: p.routeText,
        waypoints: p.waypoints.map((w) => w.ident),
        star: p.star ? `${p.star.ident}${p.star.transition ? `.${p.star.transition}` : ''}` : null,
        destination: p.destination,
        arrival_runway: p.arrivalRunway,
        approach: p.approach
          ? { ident: p.approach.ident, transition: p.approach.transition }
          : null,
        alternate: p.alternate,
        cruise_altitude_ft: p.cruiseAltFt,
      },
      ['flight_plan'],
      { cruise_altitude_ft: 'ft MSL' },
    );
  },
};

const WaypointArgs = z.object({ ident: Ident }).strict();
export const getWaypointInformation: ToolSpec<typeof WaypointArgs> = {
  name: 'get_waypoint_information',
  description:
    'Look up a fix, VOR/NDB or airport by identifier (the one nearest the aircraft): type, position, and distance and magnetic bearing from the aircraft.',
  class: 'read',
  args: WaypointArgs,
  run({ ident }, ctx) {
    const nav = navOrFail(ctx);
    if (isResult(nav)) return nav;
    const a = aircraftPos(ctx);
    // Prefer the instance on the flight plan, then the one nearest the aircraft.
    const planWp = ctx.plan()?.waypoints.find((w) => w.ident === ident);
    const near: LatLon | null = planWp ?? a?.pos ?? null;
    if (!near)
      return fail(ctx, 'telemetry_stale', 'No current position to resolve the identifier against.');
    const w = nav.resolveWaypoint(ident, near, { maxNm: 600 })[0];
    if (!w)
      return result(
        ctx,
        null,
        ['navdata'],
        {},
        {
          ok: false,
          error: {
            code: 'unknown_identifier',
            message: `${ident} is not in the navigation data near the aircraft.`,
          },
          unavailable: [{ field: 'ident', reason: 'unknown_identifier' }],
        },
      );
    const g = fromAircraft(ctx, w);
    return result(
      ctx,
      {
        ident: w.ident,
        kind: w.kind === 'navaid' ? w.navaidType : w.kind,
        name: 'name' in w ? w.name : null,
        frequency:
          w.kind === 'navaid'
            ? w.navaidType === 'NDB'
              ? `${w.khz} kHz`
              : `${mhz(w.khz)} MHz`
            : null,
        lat: round(w.lat, 5),
        lon: round(w.lon, 5),
        on_flight_plan: !!planWp,
        ...(g.geo ?? {}),
      },
      ['navdata', 'simulator'],
      { distance_nm: 'nm', bearing_mag_deg: 'deg magnetic', bearing_true_deg: 'deg true' },
      g.unavailable.length ? { unavailable: g.unavailable } : {},
    );
  },
};

const AirportArgs = z.object({ airport: Ident }).strict();
export const getAirportInformation: ToolSpec<typeof AirportArgs> = {
  name: 'get_airport_information',
  description:
    'Airport by ICAO/FAA identifier: name, field elevation, transition altitude, runways (length, width, true heading), distance and bearing from the aircraft.',
  class: 'read',
  args: AirportArgs,
  run({ airport }, ctx) {
    const nav = navOrFail(ctx);
    if (isResult(nav)) return nav;
    const d = nav.airport(airport);
    if (!d) return fail(ctx, 'unknown_identifier', `${airport} is not in the navigation data.`);
    const g = fromAircraft(ctx, d);
    return result(
      ctx,
      {
        ident: d.icao,
        name: d.name,
        field_elevation_ft: d.navMeta?.elevationFt ?? d.elevationFt,
        transition_altitude_ft: d.navMeta?.transitionAltFt ?? d.transitionAltFt,
        runways: d.runways.map((r) => ({
          ends: r.ends.map((e) => ({ ident: e.ident, heading_true_deg: round(e.headingTrueDeg) })),
          length_ft: round(r.lengthM * 3.28084),
          width_ft: round(r.widthM * 3.28084),
        })),
        ...(g.geo ?? {}),
      },
      ['navdata', 'simulator'],
      {
        field_elevation_ft: 'ft MSL',
        length_ft: 'ft',
        distance_nm: 'nm',
        heading_true_deg: 'deg true',
      },
      g.unavailable.length ? { unavailable: g.unavailable } : {},
    );
  },
};

export const getAirportFrequencies: ToolSpec<typeof AirportArgs> = {
  name: 'get_airport_frequencies',
  description:
    'Published frequencies at an airport (ATIS, clearance delivery, ground, tower, approach, departure, CTAF).',
  class: 'read',
  args: AirportArgs,
  run({ airport }, ctx) {
    const nav = navOrFail(ctx);
    if (isResult(nav)) return nav;
    const d = nav.airport(airport);
    if (!d) return fail(ctx, 'unknown_identifier', `${airport} is not in the navigation data.`);
    if (!d.frequencies.length)
      return result(
        ctx,
        { ident: d.icao, frequencies: [] },
        ['navdata'],
        {},
        {
          unavailable: [{ field: 'frequencies', reason: 'not_in_navdata' }],
        },
      );
    return result(
      ctx,
      {
        ident: d.icao,
        frequencies: d.frequencies.map((f) => ({ kind: f.kind, name: f.name, mhz: mhz(f.khz) })),
      },
      ['navdata'],
      { mhz: 'MHz' },
    );
  },
};

export const getAvailableApproaches: ToolSpec<typeof AirportArgs> = {
  name: 'get_available_approaches',
  description:
    'Instrument approaches at an airport from the installed procedures, with their transitions.',
  class: 'read',
  args: AirportArgs,
  run({ airport }, ctx) {
    const nav = navOrFail(ctx);
    if (isResult(nav)) return nav;
    const d = nav.airport(airport);
    if (!d) return fail(ctx, 'unknown_identifier', `${airport} is not in the navigation data.`);
    const procs = nav.approaches(d.icao);
    if (!procs.length)
      return result(
        ctx,
        { ident: d.icao, approaches: [] },
        ['navdata'],
        {},
        {
          unavailable: [{ field: 'approaches', reason: 'not_in_navdata' }],
        },
      );
    return result(
      ctx,
      {
        ident: d.icao,
        approaches: procs.map((p) => ({
          ident: p.ident,
          name: p.name,
          runway: p.runway,
          transitions: [
            ...new Set(
              p.segments
                .filter((s) => s.routeType === 'A' && s.transition)
                .map((s) => s.transition),
            ),
          ],
        })),
      },
      ['navdata'],
      {},
    );
  },
};

export const getControllingFacility: ToolSpec<typeof NoArgs> = {
  name: 'get_controlling_facility',
  description:
    'ATC facilities whose airspace contains the aircraft (smallest first), and which facility, if any, uses the frequency the pilot is transmitting on.',
  class: 'read',
  args: NoArgs,
  run(_a, ctx) {
    const nav = navOrFail(ctx);
    if (isResult(nav)) return nav;
    const t = ctx.telemetry();
    if (!t || t.quality.stale) return fail(ctx, 'telemetry_stale', 'No current aircraft position.');
    const p = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const tx = t.radios.txSelect === 'com2' ? t.radios.com2 : t.radios.com1;
    const owners = nav.facilitiesAt(p, t.position.altMslTrueFt).slice(0, 4);
    const onFreq =
      tx.activeKhz === null ? [] : nav.facilitiesByFrequency(tx.activeKhz, p, 150).slice(0, 2);
    const aptFreq =
      tx.activeKhz === null ? [] : nav.airportFrequenciesByKhz(tx.activeKhz, p, 30).slice(0, 2);
    return result(
      ctx,
      {
        airspace_owners: owners.map((o) => ({ name: o.facility.name, role: o.facility.role })),
        transmit_frequency_mhz: tx.activeKhz === null ? null : mhz(tx.activeKhz),
        facility_on_transmit_frequency: onFreq.map((f) => ({
          name: f.facility.name,
          role: f.facility.role,
        })),
        airport_service_on_transmit_frequency: aptFreq.map((f) => ({
          airport: f.airport,
          kind: f.kind,
          name: f.name,
        })),
      },
      ['navdata', 'simulator'],
      {},
    );
  },
};

export const READ_TOOLS: ToolSpec[] = [
  getAircraftState,
  getFlightPlan,
  getWaypointInformation,
  getAirportInformation,
  getAirportFrequencies,
  getAvailableApproaches,
  getControllingFacility,
] as ToolSpec[];
