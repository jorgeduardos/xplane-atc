import { wordsMatchApproach } from '../atc/approach';
import { approachName } from '../navdata/parsers/cifp';
import { z } from 'zod';
import { parseRoute, type RouteIssue } from './routeParser';
import {
  FlightPlanSchema,
  ProcedureRefSchema,
  type FlightPlan,
  type RouteNavLookup,
} from './types';

/** What a pilot files. Waypoint positions are derived from navdata, never stored here. */
export const FlightPlanRequestSchema = FlightPlanSchema.pick({
  callsign: true,
  aircraftIcao: true,
  flightRules: true,
  departure: true,
  departureRunway: true,
  destination: true,
  arrivalRunway: true,
  alternate: true,
  cruiseAltFt: true,
  cruiseTasKt: true,
  routeText: true,
  remarks: true,
}).extend({
  sid: ProcedureRefSchema.nullable(),
  star: ProcedureRefSchema.nullable(),
  approach: ProcedureRefSchema.nullable(),
});
export type FlightPlanRequest = z.infer<typeof FlightPlanRequestSchema>;

export type BuildIssue =
  | RouteIssue
  | {
      kind: 'unknown_procedure';
      procedure: string;
      airport: string;
      /** Published approaches at the airport ("R17 RNAV (GPS) RWY 17"), for the message. */
      choices?: string[];
    }
  | { kind: 'ambiguous_procedure'; procedure: string; airport: string; matches: string[] }
  | { kind: 'unknown_transition'; procedure: string; transition: string }
  | { kind: 'unknown_runway'; runway: string; airport: string };

export interface ProcedureLookup {
  /** Procedure idents and their transitions at an airport (from CIFP). */
  procedures(
    icao: string,
  ): { kind: 'SID' | 'STAR' | 'APPCH'; ident: string; transitions: string[] }[];
  runwayIdents(icao: string): string[];
}

export interface BuildResult {
  plan: FlightPlan | null;
  issues: BuildIssue[];
}

/** Resolve a filed request against navdata. Any blocking issue → plan is null. */
export function buildFlightPlan(
  nav: RouteNavLookup,
  procs: ProcedureLookup,
  req: FlightPlanRequest,
  cycle: string | null,
): BuildResult {
  const r = FlightPlanRequestSchema.parse(req);
  const departure = r.departure.toUpperCase();
  const destination = r.destination.toUpperCase();
  const route = parseRoute(nav, departure, destination, r.routeText);
  const issues: BuildIssue[] = [...route.issues];

  const checkRunway = (rwy: string | null, apt: string): void => {
    if (rwy && !procs.runwayIdents(apt).includes(rwy.toUpperCase()))
      issues.push({ kind: 'unknown_runway', runway: rwy.toUpperCase(), airport: apt });
  };
  checkRunway(r.departureRunway, departure);
  checkRunway(r.arrivalRunway, destination);

  const resolved = new Map<'SID' | 'STAR' | 'APPCH', string>();
  const checkProc = (
    ref: FlightPlanRequest['sid'],
    kind: 'SID' | 'STAR' | 'APPCH',
    apt: string,
  ): void => {
    if (!ref) return;
    const all = procs.procedures(apt).filter((x) => x.kind === kind);
    const want = ref.ident.trim().toUpperCase();
    let p = all.find((x) => x.ident === want);
    // Approaches may be entered by chart name: "RNAV 17", "ILS 35", "RNAV (GPS) Z RWY 14".
    if (!p && kind === 'APPCH') {
      const m = all.filter((x) => wordsMatchApproach(want, approachName(x.ident)));
      if (m.length > 1) {
        issues.push({
          kind: 'ambiguous_procedure',
          procedure: want,
          airport: apt,
          matches: m.map((x) => `${x.ident} ${approachName(x.ident)}`),
        });
        return;
      }
      p = m[0];
    }
    if (p) resolved.set(kind, p.ident);
    if (!p)
      issues.push({
        kind: 'unknown_procedure',
        procedure: want,
        airport: apt,
        ...(kind === 'APPCH'
          ? { choices: all.map((x) => `${x.ident} ${approachName(x.ident)}`) }
          : {}),
      });
    else if (ref.transition && !p.transitions.includes(ref.transition.toUpperCase()))
      issues.push({
        kind: 'unknown_transition',
        procedure: p.ident,
        transition: ref.transition.toUpperCase(),
      });
  };
  checkProc(r.sid, 'SID', departure);
  checkProc(r.star, 'STAR', destination);
  checkProc(r.approach, 'APPCH', destination);

  // Advisory issues don't block the plan.
  const blocking = issues.filter((i) => i.kind !== 'far_from_previous');
  if (blocking.length > 0 || route.waypoints.length < 2) return { plan: null, issues };
  const up = (p: FlightPlanRequest['sid'], kind: 'SID' | 'STAR' | 'APPCH') =>
    p
      ? {
          ident: resolved.get(kind) ?? p.ident.toUpperCase(),
          transition: p.transition?.toUpperCase() ?? null,
        }
      : null;
  const plan = FlightPlanSchema.parse({
    schema: 1,
    ...r,
    callsign: r.callsign.toUpperCase(),
    departure,
    destination,
    departureRunway: r.departureRunway?.toUpperCase() ?? null,
    arrivalRunway: r.arrivalRunway?.toUpperCase() ?? null,
    sid: up(r.sid, 'SID'),
    star: up(r.star, 'STAR'),
    approach: up(r.approach, 'APPCH'),
    waypoints: route.waypoints,
    cycle,
  });
  return { plan, issues };
}
