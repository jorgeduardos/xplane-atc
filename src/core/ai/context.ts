import type { FlightPhase } from '../events/types';
import type { FlightPlan } from '../flightplan/types';
import type { FlightSnapshot } from '../flightstate/FlightStateEngine';
import { bearingTrueDeg, distanceNm } from '../geo/geo';
import type { NavDataRepository } from '../navdata/repository';
import type { NormalizedTelemetry } from '../../shared/telemetry';
import { mhz } from './tools/read';
import { facilityLabel } from '../atc/phraseology';

// Compact per-turn context items (OPENAI_INTEGRATION §4). Sent as system-role
// conversation items before the pilot's audio. Every value is from the sim,
// the plan, navdata or the flight-state engine; missing values are omitted,
// never estimated.

/**
 * The last frame stays in memory when the sim stops sending; its own stale
 * flag only reflects the moment it arrived. Age it against now so AI context
 * and tools never present an old position as current (CLAUDE.md rule 9).
 */
export function agedTelemetry(
  t: NormalizedTelemetry | null,
  nowMs: number,
  staleAfterMs: number,
): NormalizedTelemetry | null {
  if (!t || t.quality.stale || nowMs - t.t.epochMs <= staleAfterMs) return t;
  return { ...t, quality: { ...t.quality, stale: true, ageMs: nowMs - t.t.epochMs } };
}

export interface FrequencyOwner {
  /** Facility name as navdata gives it, e.g. "HOUSTON" or "HOOKS TWR". */
  name: string;
  kind: 'facility' | 'airport';
  /** atc.dat role (tracon/ctr/twr) or apt.dat frequency kind (tower/ground/...). */
  role: string;
  /** Airport the facility serves, when known. */
  airport: string | null;
  facilityKey: string;
}

/** apt.dat frequencies answered by ATC; ATIS/AWOS and UNICOM/CTAF never are. */
const ATC_KINDS = new Set(['delivery', 'ground', 'tower', 'approach', 'departure']);
/** Radius for airport-published frequencies: terminal radar ones reach farther. */
const AIRPORT_RADIUS_NM: Record<string, number> = { approach: 60, departure: 60 };
const AIRPORT_RADIUS_DEFAULT_NM = 30;

/**
 * Who answers on a frequency near a point: an atc.dat facility using it
 * (nearest within 150 nm), else an apt.dat ATC frequency (tower/ground/
 * delivery within 30 nm, approach/departure within 60 nm), else nobody.
 * apt.dat names without a place ("TWR", "GND/ CLNC DEV") get the airport's
 * tower name or airport name in front (D-022).
 */
export function ownerForKhz(
  nav: NavDataRepository,
  khz: number,
  p: { lat: number; lon: number },
): FrequencyOwner | null {
  const f = nav.facilitiesByFrequency(khz, p, 150)[0];
  if (f)
    return {
      name: f.facility.name,
      kind: 'facility',
      role: f.facility.role,
      airport: f.facility.airportIcao,
      facilityKey: f.facility.id,
    };
  const a = nav
    .airportFrequenciesByKhz(khz, p, 60)
    .find(
      (x) =>
        ATC_KINDS.has(x.kind) &&
        x.distNm <= (AIRPORT_RADIUS_NM[x.kind] ?? AIRPORT_RADIUS_DEFAULT_NM),
    );
  if (a)
    return {
      name: facilityLabel(a.name, airportPlaceName(nav, a.airport)),
      kind: 'airport',
      role: a.kind,
      airport: a.airport,
      // Approach/departure: one radar controller per frequency in an area, however
      // many airports publish it (KGLS "HOUSTON APPROACH" and a nearer airport's
      // "HOUSTON APP/DEP" on 134.45). Tower/ground/delivery: per airport.
      facilityKey:
        a.kind === 'approach' || a.kind === 'departure' ? `radar:${khz}` : `${a.airport}:${a.kind}`,
    };
  return null;
}

/** Place name for an airport's facilities: its atc.dat tower name, else the airport name. */
export function airportPlaceName(nav: NavDataRepository, icao: string): string | null {
  const ap = nav.airport(icao);
  if (!ap) return null;
  const elev = ap.navMeta?.elevationFt ?? ap.elevationFt;
  const twr = nav
    .facilitiesAt(ap, elev + 300)
    .find((h) => h.facility.role === 'twr' && h.facility.airportIcao === icao);
  return twr?.facility.name ?? ap.name.toUpperCase().replace(/\s+AIRPORT$/, '');
}

/** Owner of the pilot's transmit frequency at the aircraft (ATC stays silent if none). */
export function frequencyOwner(
  nav: NavDataRepository | null,
  t: NormalizedTelemetry | null,
): { khz: number | null; owner: FrequencyOwner | null } {
  if (!t) return { khz: null, owner: null };
  const tx = t.radios.txSelect === 'com2' ? t.radios.com2 : t.radios.com1;
  const khz = tx.activeKhz;
  if (khz === null || !nav) return { khz, owner: null };
  return { khz, owner: ownerForKhz(nav, khz, { lat: t.position.latDeg, lon: t.position.lonDeg }) };
}

export function freqTag(khz: number | null, owner: FrequencyOwner | null): string {
  if (khz === null)
    return '[FREQ unknown] The transmit frequency is not available. Do not answer as any facility.';
  if (!owner) return `[FREQ ${mhz(khz)}] No ATC facility uses this frequency. Stay silent.`;
  return `[FREQ ${mhz(khz)} → ${owner.name} (${owner.role})] Answer only as this facility.`;
}

const fmtVs = (v: number): string => `${v >= 0 ? '+' : '−'}${Math.abs(Math.round(v / 100) * 100)}`;
const deg = (v: number): string =>
  String(Math.round(((v % 360) + 360) % 360) || 360).padStart(3, '0');

export interface RadarInputs {
  t: NormalizedTelemetry | null;
  phase: FlightPhase | null;
  snapshot: FlightSnapshot | null;
  plan: FlightPlan | null;
}

/** One-line radar picture, ~60 tokens. */
export function radarTag({ t, phase, snapshot, plan }: RadarInputs): string {
  if (!t) return '[RADAR] No radar data. Do not state position, altitude or distances.';
  const z = t.t.simZuluSec;
  const time =
    z === null
      ? ''
      : ` ${String(Math.floor(z / 3600) % 24).padStart(2, '0')}${String(Math.floor((z % 3600) / 60)).padStart(2, '0')}Z`;
  if (t.quality.stale)
    return `[RADAR${time}] Radar data stale (no current telemetry). Do not state position, altitude or distances.`;
  const parts: string[] = [];
  const callsign = plan?.callsign ?? t.aircraft.tailNumber;
  parts.push(
    [callsign, t.aircraft.icaoType].filter(Boolean).join(' ') || 'aircraft (callsign unknown)',
  );
  if (t.position.altIndicatedFt !== null) {
    const baro =
      t.radios.altimeterInHg === null
        ? ''
        : ` (altimeter set ${t.radios.altimeterInHg.toFixed(2)})`;
    parts.push(`${Math.round(t.position.altIndicatedFt / 10) * 10} ft indicated${baro}`);
  }
  if (t.motion.headingMagDeg !== null) parts.push(`hdg ${deg(t.motion.headingMagDeg)}° mag`);
  parts.push(`gs ${Math.round(t.motion.gsKt)} kt`);
  if (t.position.vsFpm !== null && !t.state.onGround)
    parts.push(`vs ${fmtVs(t.position.vsFpm)} fpm`);
  if (t.state.onGround) parts.push('on ground');
  const sq = t.radios.xpdr;
  parts.push(`squawk ${sq.code ?? 'unknown'} ${sq.mode}`);
  if (phase) parts.push(`phase ${phase}`);
  if (snapshot?.runway)
    parts.push(`on runway ${snapshot.runway.airport} ${snapshot.runway.runway}`);
  const p = { lat: t.position.latDeg, lon: t.position.lonDeg };
  const next = snapshot?.nextWaypoint
    ? plan?.waypoints.find((w) => w.ident === snapshot.nextWaypoint)
    : undefined;
  if (next) {
    const brg = bearingTrueDeg(p, next);
    const mag = t.motion.magVarDeg === null ? null : brg - t.motion.magVarDeg;
    parts.push(
      `next ${next.ident} ${distanceNm(p, next).toFixed(1)} nm${mag === null ? '' : ` bearing ${deg(mag)}° mag`}`,
    );
  }
  if (plan && snapshot?.distDestNm != null)
    parts.push(`${plan.destination} ${snapshot.distDestNm.toFixed(1)} nm`);
  if (t.quality.paused) parts.push('SIM PAUSED');
  return `[RADAR${time}] ${parts.join(' · ')}`;
}
