import { z } from 'zod';

// Flight plan model. Positions always come from navdata (or an imported file,
// which is then checked against navdata); never typed in from memory.

export const RouteWaypointSchema = z.object({
  ident: z.string().min(1).max(12),
  kind: z.enum(['airport', 'fix', 'navaid', 'latlon']),
  /** ICAO region for fixes/navaids (disambiguates duplicate idents). */
  region: z.string().max(4).nullable(),
  /** For kind 'navaid' (selects the .fms type code); null otherwise or unknown. */
  navaidType: z.enum(['VOR', 'NDB', 'DME']).nullable(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  /** How this waypoint is reached: "DCT" or an airway name. */
  via: z.string().min(1).max(12),
  /** Altitude constraint/estimate in feet; null if none. */
  altFt: z.number().min(-2000).max(60000).nullable(),
});
export type RouteWaypoint = z.infer<typeof RouteWaypointSchema>;

export const ProcedureRefSchema = z.object({
  /** CIFP ident ("R17"); a request may also give a chart name ("RNAV (GPS) RWY 17"). */
  ident: z.string().min(1).max(24),
  transition: z.string().min(1).max(12).nullable(),
});

export const FlightPlanSchema = z.object({
  schema: z.literal(1),
  callsign: z.string().min(2).max(10),
  /** Aircraft type as the sim reports it (acf/_ICAO, e.g. "PA28-161"). */
  aircraftIcao: z.string().min(2).max(10),
  flightRules: z.enum(['IFR', 'VFR']),
  departure: z.string().min(2).max(7),
  departureRunway: z.string().max(4).nullable(),
  sid: ProcedureRefSchema.nullable(),
  destination: z.string().min(2).max(7),
  arrivalRunway: z.string().max(4).nullable(),
  star: ProcedureRefSchema.nullable(),
  approach: ProcedureRefSchema.nullable(),
  alternate: z.string().min(2).max(7).nullable(),
  cruiseAltFt: z.number().int().min(500).max(60000),
  cruiseTasKt: z.number().int().min(30).max(700).nullable(),
  /** Route string as filed, e.g. "DCT FOMAH". */
  routeText: z.string().max(2000),
  /** Expanded route: departure airport first, destination airport last. */
  waypoints: z.array(RouteWaypointSchema).min(2).max(500),
  /** AIRAC cycle of the navdata used to build the waypoints. */
  cycle: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
  remarks: z.string().max(500),
});
export type FlightPlan = z.infer<typeof FlightPlanSchema>;
export type ProcedureRef = z.infer<typeof ProcedureRefSchema>;

/** Minimal navdata surface the flight plan code needs (keeps it testable with fakes). */
export interface RouteNavLookup {
  resolveWaypoint(
    ident: string,
    near: { lat: number; lon: number },
    opts?: { maxNm?: number },
  ): (
    | { kind: 'fix'; ident: string; lat: number; lon: number; region: string }
    | {
        kind: 'navaid';
        ident: string;
        lat: number;
        lon: number;
        region: string;
        navaidType: string;
      }
    | { kind: 'airport'; ident: string; lat: number; lon: number }
  )[];
  airwaySegments(name: string): {
    from: string;
    fromRegion: string;
    to: string;
    toRegion: string;
    direction: string;
  }[];
  airport(ident: string): { icao: string; lat: number; lon: number } | null;
}
