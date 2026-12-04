import { GROUND_PHASES, type FlightPhase } from '../events/types';
import { resolveApproach, type ApproachGeometry } from '../flightstate/context';
import { altitudeFt, approachParts } from '../navdata/parsers/cifp';
import type { NormalizedTelemetry } from '../../shared/telemetry';
import type { NavDataRepository } from '../navdata/repository';
import type { Procedure } from '../navdata/parsers/cifp';
import type { MvaIndex } from '../mva/MvaIndex';
import type { FlightPlan } from '../flightplan/types';
import { keyOfName, wordsMatchApproach } from './approach';
import { destination, distanceNm, normalizeDeg, type LatLon } from '../geo/geo';
import {
  establishedOnFinal,
  finalCourse,
  planVectorsToFinal,
  samplePath,
  turnTo,
  type FinalCourse,
  type VectorPlan,
} from './vectors';
import { airportFrequency, facilityFrequencyNear } from './handoffs';
import {
  spokenAirportName,
  spokenAltimeter,
  spokenAltitude,
  spokenCallsign,
  spokenFacility,
  spokenSquawk,
  spokenWind,
} from './phraseology';
import { evaluateReadback } from './readback';
import {
  renderAdvisory,
  renderAltitude,
  renderApproachClearance,
  renderContact,
  renderMissedApproach,
  renderDirect,
  renderIfrClearance,
  renderLanding,
  renderReadbackReply,
  renderTakeoff,
  renderVector,
  renderVectorApproach,
  slotText,
} from './render';
import { allocateSquawk } from './squawk';
import type { AtcView } from './view';
import type {
  ActiveAssignments,
  AtcTaskDraft,
  AtcWorld,
  Clearance,
  IssueOutcome,
  IssuedBy,
  ReadbackResult,
  ReadbackSlots,
  Slot,
} from './types';

// Compliance thresholds (ATC_ENGINE §5). The 300 ft call threshold matches the
// controller-visible Mode C tolerance; 100 ft "reached" band.
export const ALT_REACHED_BAND_FT = 100;
export const ALT_DEVIATION_FT = 300;
export const ALT_DWELL_MS = 5_000;
export const ALT_CALL_COOLDOWN_MS = 60_000;
export const SQUAWK_DWELL_MS = 10_000;
export const SQUAWK_GRACE_MS = 30_000;
export const SQUAWK_CALL_COOLDOWN_MS = 120_000;
export const READBACK_PROMPT_AFTER_MS = 20_000;
/** Aircraft must be this close to the departure airport for an IFR clearance. */
export const AT_AIRPORT_NM = 3;
/** Highest altitude the engine assigns in feet (flight levels come later). */
export const MAX_ASSIGNED_FT = 17_900;
/** Tower → departure handoff: this high above the ground for this long (ATC_ENGINE §9). */
export const DEPARTURE_HANDOFF_AGL_FT = 400;
export const DEPARTURE_HANDOFF_DWELL_MS = 10_000;
/** Approach handoff when within this distance of the destination. */
export const ARRIVAL_HANDOFF_NM = 30;
/** Facility boundary lookahead. */
export const BOUNDARY_LOOKAHEAD_NM = 10;
/** Landing clearance only this close to the destination. */
export const LANDING_CLEARANCE_NM = 15;
/** After landing, hand to ground below this speed. */
export const GROUND_HANDOFF_KT = 30;
/** METAR is used only if its altimeter agrees with the sim's QNH (sim on real weather). */
export const METAR_QNH_TOLERANCE_INHG = 0.05;
export const METAR_MAX_AGE_MS = 2 * 3600_000;
/** Sim surface wind stands in for an airport's wind only this close to it. */
export const SIM_WIND_MAX_NM = 15;
/** Proactive approach clearance when the starting fix is this close (great circle). */
export const APPROACH_CLEARANCE_NM = 15;
/** Approach → tower when this close to the FAF, or past it. */
export const TOWER_HANDOFF_FAF_NM = 3;
/** Vectors to final for a filed approach without a transition: start this close to the destination. */
export const VECTORS_START_NM = 25;
/** Auto vectors wait (pilot stays on the filed route) while the first heading would be longer than this. */
export const VECTORS_MAX_POSITION_LEG_NM = 12;
/** ...but start regardless this close to the destination. */
export const VECTORS_CLOSE_IN_NM = 12;
/** Re-vector when the aircraft has gone this much farther from the turn point than its closest. */
export const REVECTOR_NM = 2;
/** Descents below the cleared altitude are checked against the MVA along this much flight time. */
export const MVA_LOOKAHEAD_MIN = 3;
/** The approach's starting fix counts as passed within this distance. */
const START_FIX_PASSED_NM = 1;
const ON_APPROACH_PHASES: ReadonlySet<FlightPhase> = new Set([
  'approach_transition',
  'final_approach',
]);
const PENDING_READBACK_MS = 5 * 60_000;
const TASK_TTL_MS = 30_000;
const HANDOFF_TTL_MS = 90_000;

const TOWER_ROLES = new Set(['twr', 'tower']);
const RADAR_ROLES = new Set(['tracon', 'ctr', 'approach', 'departure']);

/**
 * Deterministic owner of ATC state (ATC_ENGINE §1-5, Phase 4 part 1): IFR
 * clearance, altitude and direct-to assignments, squawk, readback evaluation
 * and compliance monitoring. The AI reaches it only through tools; every
 * proposal is validated here and the spoken text is rendered here.
 */
export class AtcEngine {
  private clearances: Clearance[] = [];
  private seq = 0;
  private lastPilotTxMs = -Infinity;
  /** Closest the filed route has brought the aircraft to the vector turn point (auto start). */
  private vecWait: number | null = null;
  /** ATC audio playing now, and when it last stopped (readback timer starts there). */
  private atcSpeaking = false;
  private lastAtcSpeechEndMs = -Infinity;
  private worked: IssuedBy | null = null;
  private alt = {
    forFt: null as number | null,
    reached: false,
    since: null as number | null,
    lastCallMs: -Infinity,
  };
  private sq = { code: null as string | null, since: null as number | null, lastCallMs: -Infinity };
  private readonly prompted = new Set<string>();
  /** Handoffs already decided (issued or found impossible), once per flight. */
  private readonly handoffs = new Set<string>();
  private aglSince: number | null = null;
  /** Check-in reply stays available for the first calls after a frequency change. */
  private checkIn: { contact: Extract<Slot, { kind: 'contact' }>; remaining: number } | null = null;
  /** Live approach clearance: geometry, the radar facility and its frequency. */
  private appr: {
    id: string;
    geom: ApproachGeometry;
    start: string;
    radarKhz: number | null;
    startPassed: boolean;
    /** Vectored approach: "established" on this final course replaces the start fix. */
    final: FinalCourse | null;
  } | null = null;
  /** Vectors to final in progress (positioning heading issued, intercept not yet). */
  private vec: {
    procIdent: string;
    issuedBy: IssuedBy;
    turnPoint: LatLon;
    closestNm: number;
  } | null = null;
  /** After a missed approach: the published hold, for a new approach clearance. */
  private missed: { approachId: string; holdFix: string | null; altFt: number | null } | null =
    null;
  /** Why the engine did not do something it normally would (dev panel). */
  readonly notes: string[] = [];

  constructor(
    private readonly world: AtcWorld,
    private readonly random: () => number = Math.random,
  ) {}

  reset(): void {
    this.clearances = [];
    this.worked = null;
    this.prompted.clear();
    this.vecWait = null;
    this.atcSpeaking = false;
    this.lastAtcSpeechEndMs = -Infinity;
    this.handoffs.clear();
    this.aglSince = null;
    this.appr = null;
    this.vec = null;
    this.missed = null;
    this.checkIn = null;
    this.notes.length = 0;
    this.alt = { forFt: null, reached: false, since: null, lastCallMs: -Infinity };
    this.sq = { code: null, since: null, lastCallMs: -Infinity };
  }

  view(): AtcView {
    return {
      active: this.active(),
      clearances: this.clearances.slice(-10).map((c) => ({
        id: c.id,
        kind: c.kind,
        status: c.status,
        issuedBy: c.issuedBy.name,
        issuedAtMs: c.issuedAtMs,
        say: c.say,
        readbacks: c.readbacks.length,
      })),
      notes: this.notes.slice(-8),
    };
  }

  all(): Clearance[] {
    return this.clearances.map((c) => ({ ...c, readbacks: [...c.readbacks] }));
  }

  // ---- proposals (called by tools) -------------------------------------------

  issueIfrClearance(): IssueOutcome {
    const existing = this.ifr();
    const tNow = this.world.telemetry();
    const phaseNow = this.world.flight().phase;
    if (
      existing &&
      tNow &&
      (!tNow.state.onGround || (phaseNow !== null && !GROUND_PHASES.has(phaseNow)))
    )
      // Airborne: the departure clearance is history. Re-reading it (a model
      // mistake seen in a live flight) would sound like a new clearance.
      return this.reject([
        'the IFR clearance was issued before departure; the aircraft is airborne',
      ]);
    if (existing) {
      // "Say again" / re-request on the ground: the same clearance, same squawk.
      existing.status = 'transmitted';
      existing.issuedAtMs = this.world.nowMs();
      return { ok: true, clearance: existing, reissued: true };
    }
    const reasons: string[] = [];
    const notes: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const nav = this.world.nav();
    const owner = this.world.owner();
    if (!plan) reasons.push('no flight plan is filed');
    else if (plan.flightRules !== 'IFR') reasons.push('the filed flight plan is VFR');
    if (!nav) reasons.push('navigation data is not available');
    if (!owner) reasons.push('no ATC facility on the pilot frequency');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    else {
      const phase = this.world.flight().phase;
      if (!t.state.onGround || (phase !== null && !GROUND_PHASES.has(phase)))
        reasons.push('an IFR clearance is issued on the ground before departure');
    }
    if (reasons.length || !plan || !nav || !owner || !t) {
      // Tell the pilot why when it is something the pilot can fix.
      const cs = this.callsignFor(plan, t);
      const say = !plan
        ? `${cs}, no flight plan on file for you. File your flight plan and call me back.`
        : plan.flightRules !== 'IFR'
          ? `${cs}, your flight plan on file is VFR, unable IFR clearance.`
          : undefined;
      return this.reject(reasons, say);
    }

    const dep = nav.airport(plan.departure);
    const dest = nav.airport(plan.destination);
    if (!dep) reasons.push(`departure ${plan.departure} is not in navdata`);
    if (!dest) reasons.push(`destination ${plan.destination} is not in navdata`);
    if (dep && distanceNm({ lat: t.position.latDeg, lon: t.position.lonDeg }, dep) > AT_AIRPORT_NM)
      reasons.push(`the aircraft is not at the departure airport ${plan.departure}`);
    if (reasons.length || !dep || !dest) return this.reject(reasons);

    // Departure frequency: the departure airport's DEP, else APP/DEP row (apt.dat).
    const freqs = nav.frequencies(dep.icao);
    const depFreq =
      freqs.find((f) => f.kind === 'departure') ?? freqs.find((f) => f.kind === 'approach') ?? null;
    if (!depFreq) notes.push('no departure frequency in navdata; omitted from the clearance');

    // Initial altitude: the filed cruise, capped at the ceiling of the TRACON
    // over the departure airport (atc.dat). Training assumption, see D-020.
    const cruise = plan.cruiseAltFt;
    let initial = cruise;
    const elev = dep.navMeta?.elevationFt ?? dep.elevationFt;
    const tracon = nav
      .facilitiesAt({ lat: dep.lat, lon: dep.lon }, elev + 1000)
      .find((h) => h.facility.role === 'tracon');
    if (tracon && tracon.polygon.ceilingFt < cruise)
      initial = Math.floor(tracon.polygon.ceilingFt / 1000) * 1000;
    if (!tracon)
      notes.push('no TRACON polygon over the departure airport; initial altitude = filed cruise');
    if (initial > MAX_ASSIGNED_FT) initial = MAX_ASSIGNED_FT - (MAX_ASSIGNED_FT % 1000);
    if (cruise > MAX_ASSIGNED_FT) notes.push('cruise at or above FL180 is not supported yet');

    let route = 'as filed';
    if (plan.sid) {
      route = `via the ${plan.sid.ident} departure${plan.sid.transition ? ` ${plan.sid.transition} transition` : ''}, then as filed`;
      notes.push('SID names are spoken as their identifier');
    }

    const slots: Record<string, Slot> = {
      limit: { kind: 'airport', icao: dest.icao, spoken: spokenAirportName(dest.name) },
      altitude: { kind: 'altitude', ft: initial },
      squawk: { kind: 'squawk', code: allocateSquawk(this.random) },
    };
    if (initial < cruise && cruise <= MAX_ASSIGNED_FT)
      slots['expect'] = { kind: 'altitude', ft: cruise };
    if (depFreq)
      slots['departure'] = {
        kind: 'frequency',
        khz: depFreq.khz,
        facility: depFreq.name,
      };
    const say = renderIfrClearance({
      callsign: plan.callsign,
      limit: slots['limit'] as Extract<Slot, { kind: 'airport' }>,
      route,
      altitude: slots['altitude'] as Extract<Slot, { kind: 'altitude' }>,
      expect: (slots['expect'] as Extract<Slot, { kind: 'altitude' }> | undefined) ?? null,
      departure: (slots['departure'] as Extract<Slot, { kind: 'frequency' }> | undefined) ?? null,
      squawk: slots['squawk'] as Extract<Slot, { kind: 'squawk' }>,
    });
    const required = ['altitude', 'squawk', ...(depFreq ? ['departure'] : [])];
    return {
      ok: true,
      clearance: this.add('ifr_clearance', owner, slots, required, say, notes),
      reissued: false,
    };
  }

  assignAltitude(ft: number): IssueOutcome {
    const reasons: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const owner = this.world.owner();
    const ifr = this.ifr();
    if (!ifr || !plan) reasons.push('no IFR clearance has been issued');
    if (!owner) reasons.push('no ATC facility on the pilot frequency');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    if (!Number.isInteger(ft) || ft % 100 !== 0)
      reasons.push('altitudes are assigned in hundreds of feet');
    if (ft > MAX_ASSIGNED_FT) reasons.push('altitudes at or above FL180 are not supported yet');
    if (ifr && plan) {
      const floor = Math.min(plan.cruiseAltFt, (ifr.slots['altitude'] as { ft: number }).ft);
      if (ft < floor) {
        const m = t && !t.quality.stale ? this.mvaAhead(t) : null;
        if (!m)
          reasons.push(
            `no minimum-altitude data (imported MVA covering the next ${MVA_LOOKAHEAD_MIN} minutes of flight) to check altitudes below ${floor} ft`,
          );
        else if (ft < m.floorFt)
          reasons.push(`${ft} ft is below the minimum vectoring altitude ahead (${m.floorFt} ft)`);
      }
      if (this.active().altitudeFt === ft)
        reasons.push(`${ft} ft is already the assigned altitude`);
    }
    if (reasons.length || !plan || !owner || !t) return this.reject(reasons);
    const slots: Record<string, Slot> = { altitude: { kind: 'altitude', ft } };
    for (const c of this.clearances)
      if (c.kind === 'altitude' && c.status !== 'cancelled') c.status = 'superseded';
    const say = renderAltitude(plan.callsign, { kind: 'altitude', ft }, t.position.altIndicatedFt);
    return {
      ok: true,
      clearance: this.add('altitude', owner, slots, ['altitude'], say, []),
      reissued: false,
    };
  }

  clearDirect(identRaw: string): IssueOutcome {
    const ident = identRaw.trim().toUpperCase();
    const reasons: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const owner = this.world.owner();
    const { phase, snapshot } = this.world.flight();
    if (!this.ifr() || !plan) reasons.push('no IFR clearance has been issued');
    if (!owner) reasons.push('no ATC facility on the pilot frequency');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    if (phase === null || GROUND_PHASES.has(phase))
      reasons.push('direct-to is issued only airborne');
    let notes: string[] = [];
    if (plan) {
      const idx = plan.waypoints.findIndex((w, i) => i > 0 && w.ident === ident);
      const next = snapshot?.nextWaypoint
        ? plan.waypoints.findIndex((w, i) => i > 0 && w.ident === snapshot.nextWaypoint)
        : 1;
      if (idx < 0)
        reasons.push(
          `${ident} is not on the cleared route (no MEA data to check off-route directs)`,
        );
      else if (next > 0 && idx < next) reasons.push(`${ident} is behind the aircraft on the route`);
      if (this.active().directTo === ident) reasons.push(`already cleared direct ${ident}`);
      const cycle = this.world.nav()?.navCycle();
      if (plan.cycle && cycle && plan.cycle !== cycle)
        notes = [`flight plan built with AIRAC ${plan.cycle}, navdata is ${cycle}`];
    }
    if (reasons.length || !plan || !owner) return this.reject(reasons);
    const slots: Record<string, Slot> = { fix: { kind: 'fix', ident } };
    for (const c of this.clearances)
      if ((c.kind === 'direct' || c.kind === 'heading') && c.status !== 'cancelled')
        c.status = 'superseded';
    this.vec = null;
    const say = renderDirect(plan.callsign, { kind: 'fix', ident });
    return {
      ok: true,
      clearance: this.add('direct', owner, slots, ['fix'], say, notes),
      reissued: false,
    };
  }

  /** Takeoff clearance from the departure airport's tower (ATC_ENGINE §3 phase rule). */
  clearTakeoff(): IssueOutcome {
    const again = this.live('takeoff');
    if (again) return this.reissue(again);
    const reasons: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const nav = this.world.nav();
    const owner = this.world.owner();
    const { phase, snapshot } = this.world.flight();
    const ifr = this.ifr();
    if (!plan) reasons.push('no flight plan is filed');
    if (!ifr) reasons.push('no IFR clearance has been issued');
    else if (ifr.status !== 'read_back_ok')
      reasons.push('the IFR clearance has not been read back correctly');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    else if (!t.state.onGround || (phase !== null && !GROUND_PHASES.has(phase)))
      reasons.push('the aircraft is not on the ground');
    if (plan && !this.isTower(owner, plan.departure))
      reasons.push(`takeoff clearance comes from the ${plan.departure} tower frequency`);
    if (reasons.length || !plan || !t || !nav || !owner) return this.reject(reasons);
    const onRwy = snapshot?.runway?.airport === plan.departure ? snapshot.runway.alignedEnd : null;
    const ident = onRwy ?? plan.departureRunway;
    if (!ident)
      return this.reject(['no departure runway: line up on a runway or file one in the plan']);
    if (!this.runwayExists(plan.departure, ident))
      return this.reject([`runway ${ident} is not in navdata for ${plan.departure}`]);
    const runway: Extract<Slot, { kind: 'runway' }> = {
      kind: 'runway',
      airport: plan.departure,
      ident,
    };
    const say = renderTakeoff(plan.callsign, runway, this.airportWeather(plan.departure).wind);
    return {
      ok: true,
      clearance: this.add('takeoff', owner, { runway }, ['runway'], say, []),
      reissued: false,
    };
  }

  /** Landing clearance from the destination tower, within LANDING_CLEARANCE_NM. */
  clearLanding(): IssueOutcome {
    const again = this.live('landing');
    if (again) return this.reissue(again);
    const reasons: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const nav = this.world.nav();
    const owner = this.world.owner();
    const { phase } = this.world.flight();
    if (!plan) reasons.push('no flight plan is filed');
    if (!this.ifr()) reasons.push('no IFR clearance has been issued');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    if (phase === null || GROUND_PHASES.has(phase)) reasons.push('the aircraft is not airborne');
    if (plan && !this.isTower(owner, plan.destination))
      reasons.push(`landing clearance comes from the ${plan.destination} tower frequency`);
    if (reasons.length || !plan || !t || !nav || !owner) return this.reject(reasons);
    const dest = nav.airport(plan.destination);
    if (!dest) return this.reject([`destination ${plan.destination} is not in navdata`]);
    const d = distanceNm({ lat: t.position.latDeg, lon: t.position.lonDeg }, dest);
    if (d > LANDING_CLEARANCE_NM)
      return this.reject([
        `the aircraft is ${Math.round(d)} nm out; landing clearance within ${LANDING_CLEARANCE_NM} nm`,
      ]);
    const fromApproach = plan.approach
      ? (/(\d{1,2}[LRC]?)$/.exec(plan.approach.ident)?.[1] ?? null)
      : null;
    const ap = this.live('approach')?.slots['approach'];
    const cleared = ap?.kind === 'approach' ? keyOfName(ap.name).runway : null;
    const ident = cleared ?? plan.arrivalRunway ?? fromApproach;
    if (!ident) return this.reject(['no arrival runway in the flight plan']);
    if (!this.runwayExists(plan.destination, ident))
      return this.reject([`runway ${ident} is not in navdata for ${plan.destination}`]);
    const runway: Extract<Slot, { kind: 'runway' }> = {
      kind: 'runway',
      airport: plan.destination,
      ident,
    };
    const say = renderLanding(plan.callsign, runway, this.airportWeather(plan.destination).wind);
    return {
      ok: true,
      clearance: this.add('landing', owner, { runway }, ['runway'], say, []),
      reissued: false,
    };
  }

  /**
   * Approach clearance (7110.65 4-8-1) from a published starting fix: a
   * transition's first fix (IAF) or the final segment's IF, on the cleared
   * route ahead, or the published missed-approach hold after a missed approach.
   * "maintain <assigned> until <fix>, cleared <approach> approach". No vectors:
   * those need MVA data (Phase 5, later). `identRaw`: CIFP ident ("R14") or
   * words ("RNAV 14"); null = the filed approach.
   */
  /** Approach the request names (or the filed one), with the common preconditions. */
  private selectApproach(identRaw: string | null):
    | {
        plan: FlightPlan;
        t: NormalizedTelemetry;
        nav: NavDataRepository;
        owner: IssuedBy;
        dest: NonNullable<ReturnType<NavDataRepository['airport']>>;
        proc: ReturnType<NavDataRepository['approaches']>[number];
      }
    | { rejected: IssueOutcome } {
    const rej = (reasons: string[]): { rejected: IssueOutcome } => ({
      rejected: this.reject(reasons),
    });
    const reasons: string[] = [];
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const nav = this.world.nav();
    const owner = this.world.owner();
    const { phase } = this.world.flight();
    if (!plan) reasons.push('no flight plan is filed');
    if (!this.ifr()) reasons.push('no IFR clearance has been issued');
    if (!t || t.quality.stale) reasons.push('no current telemetry for the aircraft');
    if (phase === null || GROUND_PHASES.has(phase)) reasons.push('the aircraft is not airborne');
    if (!owner || !RADAR_ROLES.has(owner.role ?? ''))
      reasons.push('approach clearances come from an approach or center (radar) frequency');
    if (reasons.length || !plan || !t || !nav || !owner) return rej(reasons);
    const dest = nav.airport(plan.destination);
    if (!dest) return rej([`destination ${plan.destination} is not in navdata`]);
    const procs = nav.approaches(dest.icao);
    const list = procs.map((p) => `${p.ident} (${p.name})`).join(', ');
    if (!procs.length) return rej([`no instrument approaches for ${dest.icao} in navdata`]);
    const raw = identRaw?.trim().toUpperCase() ?? '';
    const proc = raw
      ? (procs.find((p) => p.ident === raw) ??
        (() => {
          const m = procs.filter((p) => wordsMatchApproach(raw, p.name));
          return m.length === 1 ? m[0] : undefined;
        })())
      : plan.approach
        ? procs.find((p) => p.ident === plan.approach!.ident.toUpperCase())
        : undefined;
    if (!proc)
      return rej([
        raw
          ? `no single approach at ${dest.icao} matches "${identRaw}"; published: ${list}`
          : `no approach filed; ask which one the pilot wants. Published: ${list}`,
      ]);
    return { plan, t, nav, owner, dest, proc };
  }

  clearApproach(identRaw: string | null = null): IssueOutcome {
    const sel = this.selectApproach(identRaw);
    if ('rejected' in sel) return sel.rejected;
    const { plan, t, nav, owner, dest, proc } = sel;
    const { snapshot } = this.world.flight();
    const live = this.live('approach');
    const liveSlot = live?.slots['approach'];
    if (live && liveSlot?.kind === 'approach' && liveSlot.ident === proc.ident)
      return this.reissue(live);

    // Where the approach starts: a published fix the aircraft will reach anyway.
    const parts = approachParts(proc);
    const starts = [
      ...parts.transitions.map((x) => ({
        transition: x.name as string | null,
        fix: x.legs.find((l) => l.fix)?.fix ?? null,
      })),
      { transition: null, fix: parts.final.find((l) => l.fix)?.fix ?? null },
    ].filter((x): x is { transition: string | null; fix: string } => !!x.fix);
    const nextIdx = snapshot?.nextWaypoint
      ? plan.waypoints.findIndex((w, i) => i > 0 && w.ident === snapshot.nextWaypoint)
      : 1;
    // After a missed approach the filed route is behind the aircraft: only the
    // published missed-approach hold can be where a new approach starts.
    const ahead = new Set(
      this.missed
        ? []
        : plan.waypoints.slice(Math.max(1, nextIdx), -1).map((w) => w.ident.toUpperCase()),
    );
    const filedT =
      plan.approach?.ident.toUpperCase() === proc.ident ? plan.approach.transition : null;
    let start =
      starts.find((x) => filedT && x.transition === filedT.toUpperCase() && ahead.has(x.fix)) ??
      starts.find((x) => ahead.has(x.fix));
    let fromMissed = false;
    if (!start && this.missed?.holdFix) {
      start = starts.find((x) => x.fix === this.missed!.holdFix);
      fromMissed = !!start;
    }
    if (!start) {
      const why = `no published start of ${proc.name} (${starts.map((x) => x.fix).join(', ')}) is on the cleared route ahead${
        this.missed?.holdFix ? ` or at the missed-approach hold ${this.missed.holdFix}` : ''
      }`;
      // Joining elsewhere needs radar vectors, which need imported MVA charts.
      if (this.world.mva?.()?.isEmpty === false) return this.vectorsToFinal(proc.ident);
      return this.reject([`${why}; vectors need imported FAA MVA charts (none imported)`]);
    }
    const g = resolveApproach(nav, dest, proc.ident, start.transition);
    if (!g.approach) return this.reject([g.issue ?? `${proc.ident}: geometry unavailable`]);
    const geom = g.approach;

    const approach: Extract<Slot, { kind: 'approach' }> = {
      kind: 'approach',
      airport: dest.icao,
      ident: proc.ident,
      name: proc.name,
    };
    const slots: Record<string, Slot> = { approach };
    const required = ['approach'];
    let maintain: Parameters<typeof renderApproachClearance>[2] = null;
    if (!fromMissed) {
      const assigned = this.active().altitudeFt;
      if (assigned === null)
        return this.reject(['no assigned altitude to maintain to the approach']);
      const pub = geom.fixes[0]?.minAltFt ?? null;
      if (pub !== null && pub > assigned)
        return this.reject([
          `the assigned ${assigned} ft is below the published ${pub} ft at ${start.fix}; assign a climb first`,
        ]);
      maintain = {
        alt: { kind: 'altitude', ft: assigned },
        until: { kind: 'fix', ident: start.fix },
      };
      slots['altitude'] = maintain.alt;
      slots['until'] = maintain.until;
      required.push('altitude');
    }
    const notes: string[] = [];
    if (plan.approach?.ident.toUpperCase() !== proc.ident)
      notes.push(
        `cleared ${proc.ident}, filed ${plan.approach?.ident ?? 'none'}: flight-state tracking follows the filed approach, so a missed approach is known only when the pilot reports it`,
      );
    for (const c of this.clearances)
      if (
        c.kind === 'approach' &&
        (c.status === 'transmitted' ||
          c.status === 'read_back_ok' ||
          c.status === 'read_back_incorrect')
      )
        c.status = 'superseded';
    const say = renderApproachClearance(plan.callsign, approach, maintain);
    const c = this.add('approach', owner, slots, required, say, notes);
    this.appr = {
      id: c.id,
      geom,
      start: start.fix,
      radarKhz: this.txKhz(t),
      startPassed: fromMissed,
      final: null,
    };
    this.vec = null;
    this.missed = null;
    return { ok: true, clearance: c, reissued: false };
  }

  /**
   * Vectors to the final approach course (D-025). Needs imported MVA charts
   * covering the whole path and the simulator's magnetic variation. Either the
   * intercept and approach clearance at once ("four miles from SWANE, turn
   * left heading 120, maintain 2000 until established on the final approach
   * course, cleared RNAV runway 14 approach"), or a positioning heading first
   * ("turn right heading 270, descend and maintain 2000, vectors for ...");
   * tick() then turns the aircraft to intercept. `fromTick`: re-plan only, no
   * new positioning heading unless the aircraft is moving away from it.
   */
  vectorsToFinal(identRaw: string | null = null, fromTick = false): IssueOutcome {
    const sel = this.selectApproach(identRaw);
    if ('rejected' in sel) return sel.rejected;
    const { plan, t, nav, owner, dest, proc } = sel;
    const mva = this.world.mva?.() ?? null;
    const magVar = t.motion.magVarDeg;
    const reasons: string[] = [];
    if (!mva || mva.isEmpty)
      reasons.push('vectors need imported FAA MVA charts; none are imported');
    if (magVar === null)
      reasons.push('the simulator reports no magnetic variation; headings cannot be assigned');
    if (reasons.length || !mva || magVar === null) return this.reject(reasons);

    const approach: Extract<Slot, { kind: 'approach' }> = {
      kind: 'approach',
      airport: dest.icao,
      ident: proc.ident,
      name: proc.name,
    };
    const liveAppr = this.live('approach');
    const ls = liveAppr?.slots['approach'];
    // Same request again (e.g. the model repeating a tool call): same words. A
    // clearance via a published fix is replaced: the pilot asked for vectors.
    if (
      !fromTick &&
      liveAppr &&
      ls?.kind === 'approach' &&
      ls.ident === proc.ident &&
      this.appr?.id === liveAppr.id &&
      this.appr.final
    )
      return this.reissue(liveAppr);
    const liveHdg = this.live('heading');
    if (!fromTick && this.vec?.procIdent === proc.ident && liveHdg) return this.reissue(liveHdg);

    const pos: LatLon = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const planned = this.planVectors(nav, dest, proc, pos, magVar, mva);
    if (typeof planned === 'string') return this.reject([planned]);
    const { g, fc, vp } = planned;
    const curMag = t.motion.headingMagDeg ?? normalizeDeg(t.motion.headingTrueDeg - magVar);
    const heading: Extract<Slot, { kind: 'heading' }> = {
      kind: 'heading',
      deg: vp.step.headingMagDeg,
      turn: turnTo(curMag, vp.step.headingMagDeg),
    };
    const notes = [
      `MVA ${vp.mvaFt} ft on the vector path, FAF ${fc.faf.ident} ${fc.faf.altFt} ft, joins ${vp.step.joinNm.toFixed(1)} nm outside the FAF`,
      ...vp.notes,
    ];
    const altNow = t.position.altIndicatedFt;
    const supersede = (kinds: Clearance['kind'][]): void => {
      for (const c of this.clearances)
        if (
          kinds.includes(c.kind) &&
          c.status !== 'cancelled' &&
          c.status !== 'complied' &&
          c.status !== 'superseded'
        )
          c.status = 'superseded';
    };

    if (vp.step.kind === 'intercept') {
      const alt: Extract<Slot, { kind: 'altitude' }> = { kind: 'altitude', ft: vp.altFt };
      supersede(['heading', 'approach', 'direct']);
      const say = renderVectorApproach(
        plan.callsign,
        { fix: fc.faf.ident, distNm: distanceNm(pos, fc.faf) },
        heading,
        alt,
        altNow,
        approach,
      );
      const c = this.add(
        'approach',
        owner,
        { heading, altitude: alt, approach },
        ['heading', 'altitude', 'approach'],
        say,
        notes,
      );
      this.appr = {
        id: c.id,
        geom: g,
        start: fc.faf.ident,
        radarKhz: this.txKhz(t),
        startPassed: false,
        final: fc,
      };
      this.vec = null;
      this.missed = null;
      return { ok: true, clearance: c, reissued: false };
    }

    const turnPoint = vp.step.turnPoint;
    if (fromTick && this.vec) {
      const d = distanceNm(pos, this.vec.turnPoint);
      this.vec.closestNm = Math.min(this.vec.closestNm, d);
      if (d <= this.vec.closestNm + REVECTOR_NM) return this.reject(['continuing present vector']);
    }
    const alt: Extract<Slot, { kind: 'altitude' }> | null =
      this.active().altitudeFt === vp.altFt ? null : { kind: 'altitude', ft: vp.altFt };
    supersede(['heading', 'approach', 'direct']);
    const slots: Record<string, Slot> = { heading, for: approach };
    if (alt) slots['altitude'] = alt;
    const say = renderVector(plan.callsign, heading, alt, altNow, approach);
    const c = this.add(
      'heading',
      owner,
      slots,
      alt ? ['heading', 'altitude'] : ['heading'],
      say,
      notes,
    );
    this.appr = null;
    this.vec = {
      procIdent: proc.ident,
      issuedBy: owner,
      turnPoint,
      closestNm: distanceNm(pos, turnPoint),
    };
    return { ok: true, clearance: c, reissued: false };
  }

  /** Final course and vector plan from `pos` for an approach; a string explains why not. */
  private planVectors(
    nav: NavDataRepository,
    dest: Parameters<typeof resolveApproach>[1],
    proc: Procedure,
    pos: LatLon,
    magVar: number,
    mva: MvaIndex,
  ):
    | {
        g: ApproachGeometry;
        fc: FinalCourse;
        vp: VectorPlan;
      }
    | string {
    const r = resolveApproach(nav, dest, proc.ident, null);
    if (!r.approach) return r.issue ?? `${proc.ident}: geometry unavailable`;
    const g = r.approach;
    const vpa =
      approachParts(proc)
        .final.map((l) => l.verticalAngleDeg)
        .find((v): v is number => v !== null) ?? null;
    const fc = finalCourse(g, vpa === null ? null : Math.abs(vpa));
    if (typeof fc === 'string') return fc;
    const vp = planVectorsToFinal(pos, fc, magVar, mva);
    if (typeof vp === 'string') return vp;
    return { g, fc, vp };
  }

  /**
   * Start vectors now, or let the pilot keep flying the filed route? Now when
   * a turn joins the final directly, the positioning leg is short, the
   * aircraft is close in, or the route has stopped closing on the turn point.
   * Otherwise one long heading would leave the pilot without a word for
   * 15-20 minutes (seen in a live flight to KCLL RNAV 17 from the south-east).
   */
  private vectorsStartNow(pos: LatLon, distDestNm: number): boolean {
    const plan = this.world.plan();
    const nav = this.world.nav();
    const t = this.world.telemetry();
    const mva = this.world.mva?.() ?? null;
    const dest = plan ? nav?.airport(plan.destination) : null;
    const proc =
      plan?.approach && nav
        ? (nav.approaches(plan.destination).find((p) => p.ident === plan.approach!.ident) ?? null)
        : null;
    const magVar = t?.motion.magVarDeg ?? null;
    // Without a plan to judge by, start now: vectorsToFinal reports why it can't.
    if (!nav || !dest || !proc || !mva || mva.isEmpty || magVar === null) return true;
    if (distDestNm <= VECTORS_CLOSE_IN_NM) return true;
    const p = this.planVectors(nav, dest, proc, pos, magVar, mva);
    if (typeof p === 'string') return true;
    if (p.vp.step.kind === 'intercept') return true;
    const d = distanceNm(pos, p.vp.step.turnPoint);
    if (d <= VECTORS_MAX_POSITION_LEG_NM) return true;
    this.vecWait = Math.min(this.vecWait ?? Infinity, d);
    return d > this.vecWait + 1; // the route is taking the aircraft away from it
  }

  /**
   * Missed approach (pilot report or flight-state detection): cancels the
   * approach and landing clearances. From the tower: "fly the published missed
   * approach, contact <approach> <freq>" back to the frequency the approach
   * clearance was issued on. Altitude monitoring stays off until ATC assigns
   * an altitude or a new approach (the pilot flies published altitudes).
   */
  missedApproach(): IssueOutcome {
    const plan = this.world.plan();
    const nav = this.world.nav();
    const owner = this.world.owner();
    const { phase } = this.world.flight();
    const c = this.live('approach');
    const prev = this.live('missed_approach');
    if (prev && this.missed && c === undefined) return this.reissue(prev);
    const reasons: string[] = [];
    if (!plan || !nav) reasons.push('no flight plan is filed');
    if (!c || !this.appr || this.appr.id !== c.id) reasons.push('no approach clearance is active');
    if (phase === null || GROUND_PHASES.has(phase)) reasons.push('the aircraft is not airborne');
    if (!owner) reasons.push('no ATC facility on the pilot frequency');
    if (reasons.length || !plan || !nav || !owner || !c || !this.appr) return this.reject(reasons);
    const proc = nav.procedure(plan.destination, 'APPCH', this.appr.geom.ident);
    const missedLegs = proc ? approachParts(proc).missed : [];
    const hold =
      [...missedLegs].reverse().find((l) => l.fix && /^H[AFM]$/.test(l.pathTerminator))?.fix ??
      null;
    const altFt =
      [...missedLegs]
        .reverse()
        .map((l) => altitudeFt(l.altitude1))
        .find((x): x is number => x !== null) ?? null;
    c.status = 'cancelled';
    const ld = this.live('landing');
    if (ld) ld.status = 'cancelled';
    const slots: Record<string, Slot> = {};
    let handoff: Parameters<typeof renderMissedApproach>[1] = null;
    const dest = nav.airport(plan.destination);
    if (this.isTower(owner, plan.destination) && this.appr.radarKhz !== null && dest) {
      const to = this.world.ownerOf(this.appr.radarKhz, dest);
      if (to) {
        handoff = {
          contact: {
            kind: 'contact',
            facilityKey: to.facilityKey,
            spoken: spokenFacility(to.name, to.role ?? '', 'approach'),
          },
          frequency: { kind: 'frequency', khz: this.appr.radarKhz, facility: to.name },
        };
        slots['contact'] = handoff.contact;
        slots['frequency'] = handoff.frequency;
        for (const x of this.clearances)
          if (x.kind === 'frequency' && x.status !== 'complied' && x.status !== 'cancelled')
            x.status = 'superseded';
      } else
        this.note('no facility answers on the approach frequency; missed approach without handoff');
    }
    const say = renderMissedApproach(plan.callsign, handoff);
    const notes = hold
      ? [`published missed approach holds at ${hold}${altFt ? `, ${altFt} ft` : ''}`]
      : [];
    const m = this.add('missed_approach', owner, slots, handoff ? ['frequency'] : [], say, notes);
    this.missed = { approachId: c.id, holdFix: hold, altFt };
    this.appr = null;
    this.vec = null;
    return { ok: true, clearance: m, reissued: false };
  }

  /**
   * Evaluates the pilot's readback of the most recent clearance that is
   * waiting for one. Returns what ATC should say (null = no reply needed).
   */
  recordReadback(
    heard: ReadbackSlots,
    transcript: string | null,
  ): { clearance: Clearance; result: ReadbackResult; say: string | null } | null {
    const now = this.world.nowMs();
    const c = [...this.clearances]
      .reverse()
      .find(
        (x) =>
          (x.status === 'transmitted' || x.status === 'read_back_incorrect') &&
          now - x.issuedAtMs < PENDING_READBACK_MS,
      );
    const plan = this.world.plan();
    if (!c || !plan) return null;
    const result = evaluateReadback(c.slots, c.required, heard);
    c.readbacks.push({ atMs: now, result, transcript: transcript?.slice(0, 300) ?? null });
    c.status = result.kind === 'correct' ? 'read_back_ok' : 'read_back_incorrect';
    if (result.kind === 'incorrect') c.issuedAtMs = now; // correction restarts the readback window
    return {
      clearance: c,
      result,
      say: renderReadbackReply(plan.callsign, c.kind, result, c.slots),
    };
  }

  // ---- state views -----------------------------------------------------------

  active(): ActiveAssignments {
    const ifr = this.ifr();
    const live = (k: Clearance['kind']) =>
      [...this.clearances]
        .reverse()
        .find((c) => c.kind === k && c.status !== 'superseded' && c.status !== 'cancelled');
    const isLive = (c: Clearance): boolean => c.status !== 'superseded' && c.status !== 'cancelled';
    // Latest live altitude: an altitude assignment, a vector or an approach clearance carrying one.
    const alt = [...this.clearances]
      .reverse()
      .find(
        (c) =>
          (c.kind === 'altitude' || c.kind === 'heading' || c.kind === 'approach') &&
          isLive(c) &&
          c.slots['altitude']?.kind === 'altitude',
      );
    const direct = live('direct');
    const altSlot = (alt ?? ifr)?.slots['altitude'];
    const hdgC = [...this.clearances]
      .reverse()
      .find(
        (c) => (c.kind === 'heading' || c.kind === 'approach' || c.kind === 'direct') && isLive(c),
      );
    const hdgSlot = hdgC?.slots['heading'];
    const established =
      hdgC?.kind === 'approach' && this.appr?.id === hdgC.id && this.appr.startPassed;
    const dep = ifr?.slots['departure'];
    const ap = live('approach');
    const apSlot = ap?.slots['approach'];
    const until = ap?.slots['until'];
    return {
      clearedTo: ifr ? (ifr.slots['limit'] as { icao: string }).icao : null,
      altitudeFt: altSlot?.kind === 'altitude' ? altSlot.ft : null,
      squawk: ifr?.slots['squawk']?.kind === 'squawk' ? ifr.slots['squawk'].code : null,
      directTo:
        direct && !this.passed(direct) ? (direct.slots['fix'] as { ident: string }).ident : null,
      departureFreqKhz: dep?.kind === 'frequency' ? dep.khz : null,
      contact: this.pendingHandoff()?.view ?? null,
      runway:
        (
          (this.live('landing') ?? this.live('takeoff'))?.slots['runway'] as
            { ident: string } | undefined
        )?.ident ?? null,
      headingDeg: hdgSlot?.kind === 'heading' && !established ? hdgSlot.deg : null,
      approach:
        apSlot?.kind === 'approach'
          ? { name: apSlot.name, fix: until?.kind === 'fix' ? until.ident : null }
          : null,
      onProcedure: this.onProcedure(),
    };
  }

  /** Compact system item for every turn: what ATC has assigned. */
  stateTag(): string {
    const ifr = this.ifr();
    const plan = this.world.plan();
    if (!ifr) return '[ATC STATE] No IFR clearance issued yet.';
    const a = this.active();
    const parts = [
      `IFR clearance to ${a.clearedTo} (${ifr.status.replace(/_/g, ' ')})`,
      a.altitudeFt !== null ? `assigned altitude ${a.altitudeFt} ft` : null,
      a.squawk ? `squawk ${a.squawk}` : null,
      a.departureFreqKhz !== null ? `departure ${slotText(ifr.slots['departure']!)}` : null,
      a.directTo ? `cleared direct ${a.directTo}` : null,
      a.headingDeg !== null ? `assigned heading ${String(a.headingDeg).padStart(3, '0')}` : null,
      this.vec
        ? `vectoring for ${this.vec.procIdent} (the engine turns the aircraft to final)`
        : null,
    ].filter(Boolean);
    const pending = this.clearances.at(-1);
    if (
      pending &&
      pending !== ifr &&
      (pending.status === 'transmitted' || pending.status === 'read_back_incorrect')
    )
      parts.push(`awaiting readback of ${pending.kind}`);
    if (a.approach)
      parts.push(
        `cleared ${a.approach.name} approach${a.approach.fix ? ` (maintain assigned altitude until ${a.approach.fix})` : this.appr?.final && !this.appr.startPassed ? ' (maintain assigned altitude until established on the final approach course)' : ''}`,
      );
    else if (this.missed)
      parts.push(
        `flying the published missed approach${this.missed.holdFix ? `, hold at ${this.missed.holdFix}` : ''}`,
      );
    const tk = this.live('takeoff');
    const ld = this.live('landing');
    if (ld) parts.push(`cleared to land runway ${slotText(ld.slots['runway']!)}`);
    else if (tk) parts.push(`cleared for takeoff runway ${slotText(tk.slots['runway']!)}`);
    const h = this.pendingHandoff();
    const owner = this.world.owner();
    const ci = this.checkIn;
    const checkInLine = (contact: Extract<Slot, { kind: 'contact' }>): string =>
      plan && owner && this.isTower(owner, plan.destination)
        ? 'the pilot was handed off to you for landing; when it checks in, call clear_to_land and transmit its "say"'
        : `the pilot was handed off to you; on check-in reply exactly: "${this.checkInReply({ contact })}"`;
    if (owner && ci && ci.remaining > 0 && ci.contact.facilityKey === owner.facilityKey)
      parts.push(checkInLine(ci.contact));
    else if (h && owner) {
      if (owner.facilityKey === h.contact.facilityKey) parts.push(checkInLine(h.contact));
      else if (owner.facilityKey === h.clearance.issuedBy.facilityKey)
        parts.push(
          `you handed this aircraft to ${h.contact.spoken}; if it calls you, reply: "${h.clearance.say}"`,
        );
    }
    return `[ATC STATE] ${parts.join(' · ')}`;
  }

  // ---- monitoring -------------------------------------------------------------

  /** The scheduler transmitted this task: its clearance's timers start now. */
  taskDelivered(task: Pick<AtcTaskDraft, 'clearanceId'>): void {
    const c = task.clearanceId ? this.clearances.find((x) => x.id === task.clearanceId) : null;
    if (c && c.status === 'transmitted') c.issuedAtMs = this.world.nowMs();
  }

  /**
   * The task was never said (expired off frequency, session restart,
   * disconnect): the pilot never heard the clearance, so cancel it and re-arm
   * its trigger. Vectors re-plan on the next tick.
   */
  taskDropped(task: Pick<AtcTaskDraft, 'clearanceId' | 'retryKey' | 'reason'>): void {
    const c = task.clearanceId ? this.clearances.find((x) => x.id === task.clearanceId) : null;
    if (c && c.status === 'transmitted' && c.readbacks.length === 0) {
      c.status = 'cancelled';
      this.note(`${task.reason} was never transmitted; cancelled`);
      // Vectors: plan afresh on the next tick (-Infinity: never "continuing present vector").
      if (c.kind === 'heading' && this.vec) this.vec.closestNm = -Infinity;
      const ap = c.slots['approach'];
      if (
        c.kind === 'approach' &&
        this.appr?.id === c.id &&
        this.appr.final &&
        ap?.kind === 'approach'
      ) {
        this.vec = {
          procIdent: ap.ident,
          issuedBy: c.issuedBy,
          turnPoint: this.appr.final.faf,
          closestNm: -Infinity,
        };
        this.appr = null;
      }
    }
    if (task.retryKey) this.handoffs.delete(task.retryKey);
  }

  /** ATC audio started or stopped playing (from the window's playback reports). */
  noteAtcSpeech(playing: boolean): void {
    if (!playing && this.atcSpeaking) this.lastAtcSpeechEndMs = this.world.nowMs();
    this.atcSpeaking = playing;
  }

  notePilotTransmission(): void {
    this.lastPilotTxMs = this.world.nowMs();
    const o = this.world.owner();
    if (!o) return;
    this.worked = o;
    if (this.checkIn) this.checkIn.remaining -= 1;
    const h = this.pendingHandoff();
    if (h && h.contact.facilityKey === o.facilityKey) {
      h.clearance.status = 'complied';
      // The first call on the new frequency may be a readback made after
      // switching ("119.7, N31634"); keep the check-in reply for the next call too.
      this.checkIn = { contact: h.contact, remaining: 2 };
    }
  }

  /** Call ~1 Hz. Returns transmissions for the scheduler (ATC_ENGINE §9). */
  tick(): AtcTaskDraft[] {
    const now = this.world.nowMs();
    const out: AtcTaskDraft[] = [];
    const plan = this.world.plan();
    if (!plan) return out;
    const cs = spokenCallsign(plan.callsign);

    // No readback at all: one prompt, 20 s after ATC finished speaking (the
    // clearance is created before it is spoken, and speech takes ~10 s).
    const last = this.clearances.at(-1);
    if (
      last &&
      last.status === 'transmitted' &&
      last.readbacks.length === 0 &&
      this.lastPilotTxMs < last.issuedAtMs &&
      !this.atcSpeaking &&
      now - Math.max(last.issuedAtMs, this.lastAtcSpeechEndMs) >= READBACK_PROMPT_AFTER_MS &&
      !this.prompted.has(last.id)
    ) {
      this.prompted.add(last.id);
      out.push(this.task('readback_prompt', last.issuedBy, `${cs}, how do you read?`, now, true));
    }

    out.push(...this.handoffTasks(now));
    out.push(...this.approachTasks(now));

    const t = this.world.telemetry();
    const phase = this.world.flight().phase;
    const airborne = phase !== null && !GROUND_PHASES.has(phase);
    if (!t || t.quality.stale || t.quality.paused || !airborne) {
      this.alt.since = null;
      this.sq.since = null;
      return out;
    }
    const a = this.active();
    const facility = this.worked ?? this.ifr()?.issuedBy ?? null;

    // Altitude: reached, then deviation beyond the controller-visible tolerance.
    const altFt = t.position.altIndicatedFt;
    if (a.altitudeFt !== this.alt.forFt)
      this.alt = {
        forFt: a.altitudeFt,
        reached: false,
        since: null,
        lastCallMs: this.alt.lastCallMs,
      };
    if (a.altitudeFt !== null && altFt !== null && !a.onProcedure) {
      const dev = Math.abs(altFt - a.altitudeFt);
      if (!this.alt.reached) {
        if (dev <= ALT_REACHED_BAND_FT) {
          this.alt.since ??= now;
          if (now - this.alt.since >= ALT_DWELL_MS) {
            this.alt.reached = true;
            this.alt.since = null;
          }
        } else this.alt.since = null;
      } else if (dev > ALT_DEVIATION_FT) {
        this.alt.since ??= now;
        if (
          now - this.alt.since >= ALT_DWELL_MS &&
          now - this.alt.lastCallMs >= ALT_CALL_COOLDOWN_MS &&
          facility
        ) {
          this.alt.lastCallMs = now;
          out.push(
            this.task(
              'altitude.deviation',
              facility,
              `${cs}, check altitude, maintain ${spokenAltitude(a.altitudeFt)}.`,
              now,
              false,
            ),
          );
        }
      } else this.alt.since = null;
    }

    // Squawk mismatch after the readback grace period.
    const ifr = this.ifr();
    const code = t.radios.xpdr.code;
    if (a.squawk && ifr && code !== null && now - ifr.issuedAtMs >= SQUAWK_GRACE_MS) {
      if (code !== a.squawk) {
        this.sq.since ??= now;
        if (
          now - this.sq.since >= SQUAWK_DWELL_MS &&
          now - this.sq.lastCallMs >= SQUAWK_CALL_COOLDOWN_MS &&
          facility
        ) {
          this.sq.lastCallMs = now;
          out.push(
            this.task(
              'xpdr.code.mismatch',
              facility,
              `${cs}, reset transponder, squawk ${spokenSquawk(a.squawk)}.`,
              now,
              true,
            ),
          );
        }
      } else this.sq.since = null;
    }
    return out;
  }

  // ---- internals ----------------------------------------------------------------

  // ---- handoffs (ATC_ENGINE §7, §9; frequency choice in handoffs.ts, D-021) ----

  private handoffTasks(now: number): AtcTaskDraft[] {
    const plan = this.world.plan();
    const nav = this.world.nav();
    const t = this.world.telemetry();
    const owner = this.world.owner();
    const ifr = this.ifr();
    if (!plan || !nav || !t || t.quality.stale || t.quality.paused || !owner || !ifr) {
      this.aglSince = null;
      return [];
    }
    const { phase, snapshot } = this.world.flight();
    const airborne = phase !== null && !GROUND_PHASES.has(phase);
    const pos: LatLon = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const dest = nav.airport(plan.destination);
    const distDest = dest ? distanceNm(pos, dest) : null;

    // 1. Tower → departure after takeoff.
    if (airborne && !this.handoffs.has('departure') && this.isTower(owner, plan.departure)) {
      const agl = t.position.altAglFt;
      if (agl !== null && agl >= DEPARTURE_HANDOFF_AGL_FT) {
        this.aglSince ??= now;
        if (now - this.aglSince >= DEPARTURE_HANDOFF_DWELL_MS) {
          this.handoffs.add('departure');
          const dep = ifr.slots['departure'];
          if (dep?.kind === 'frequency')
            return this.handoff(
              owner,
              dep.khz,
              pos,
              'departure',
              now,
              'handoff.departure',
              'departure',
            );
          this.note('no departure frequency in the clearance; no departure handoff');
        }
      } else this.aglSince = null;
    }

    // 2. Approach frequency of the destination, inside ARRIVAL_HANDOFF_NM.
    if (
      airborne &&
      dest &&
      distDest !== null &&
      distDest <= ARRIVAL_HANDOFF_NM &&
      RADAR_ROLES.has(owner.role ?? '') &&
      !this.handoffs.has('arrival')
    ) {
      this.handoffs.add('arrival');
      const f = airportFrequency(nav, dest.icao, ['approach', 'departure']);
      const tx = t.radios.txSelect === 'com2' ? t.radios.com2.activeKhz : t.radios.com1.activeKhz;
      if (!f) this.note(`no approach frequency for ${dest.icao} in navdata; no arrival handoff`);
      else if (f.khz !== tx)
        return this.handoff(owner, f.khz, dest, 'approach', now, 'handoff.arrival', 'arrival');
    }

    // 3. Facility boundary ahead (TRACON/center polygons from atc.dat).
    if (
      airborne &&
      RADAR_ROLES.has(owner.role ?? '') &&
      (distDest === null || distDest > ARRIVAL_HANDOFF_NM)
    ) {
      const alt = t.position.altIndicatedFt ?? t.position.altMslTrueFt;
      const track = snapshot?.trackTrueDeg ?? t.motion.trackTrueDeg;
      const ahead = track === null ? null : destination(pos, track, BOUNDARY_LOOKAHEAD_NM);
      const hits = !ahead
        ? []
        : nav
            .facilitiesAt(ahead, alt)
            .filter((h) => h.facility.role === 'tracon' || h.facility.role === 'ctr');
      const next = hits[0]?.facility;
      if (
        next &&
        !this.insideFacilities(owner, hits, alt) &&
        !this.handoffs.has(`boundary:${next.id}`)
      ) {
        this.handoffs.add(`boundary:${next.id}`);
        const khz = facilityFrequencyNear(nav, next, ahead!);
        if (khz === null)
          this.note(
            `no frequency for ${next.name} (${next.role}) tied to this area in navdata; no handoff`,
          );
        else
          return this.handoff(
            owner,
            khz,
            ahead!,
            'approach',
            now,
            'handoff.boundary',
            `boundary:${next.id}`,
          );
      }
    }

    // 4. Landed at the destination: tower → ground.
    if (
      !airborne &&
      dest &&
      distDest !== null &&
      distDest < 5 &&
      t.motion.gsKt < GROUND_HANDOFF_KT &&
      this.live('landing') &&
      this.isTower(owner, plan.destination) &&
      !this.handoffs.has('ground')
    ) {
      this.handoffs.add('ground');
      const f = airportFrequency(nav, dest.icao, ['ground']);
      if (!f) this.note(`no ground frequency for ${dest.icao} in navdata; no ground handoff`);
      else return this.handoff(owner, f.khz, dest, 'approach', now, 'handoff.ground', 'ground');
    }
    return [];
  }

  // ---- approaches (Phase 5 part 1) ---------------------------------------------

  private approachTasks(now: number): AtcTaskDraft[] {
    const plan = this.world.plan();
    const nav = this.world.nav();
    const t = this.world.telemetry();
    const owner = this.world.owner();
    const { phase, snapshot } = this.world.flight();
    const airborne = phase !== null && !GROUND_PHASES.has(phase);
    if (!plan || !nav || !t || t.quality.stale || t.quality.paused || !airborne) return [];
    const pos: LatLon = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const ap = this.appr;
    const live = this.live('approach');

    // Starting fix passed: the pilot now flies published altitudes.
    if (ap && live?.id === ap.id && !ap.startPassed) {
      const f = ap.geom.fixes[0];
      const i = plan.waypoints.findIndex((w, k) => k > 0 && w.ident === ap.start);
      const n = snapshot?.nextWaypoint
        ? plan.waypoints.findIndex((w, k) => k > 0 && w.ident === snapshot.nextWaypoint)
        : -1;
      if (ap.final) {
        // Vectored: established on the final approach course.
        if (
          establishedOnFinal(pos, t.motion.trackTrueDeg, ap.final) ||
          (phase !== null &&
            ON_APPROACH_PHASES.has(phase) &&
            plan.approach?.ident === ap.geom.ident)
        )
          ap.startPassed = true;
      } else if (
        (f && distanceNm(pos, f) <= START_FIX_PASSED_NM) ||
        (i >= 0 && n > i) ||
        (phase !== null && ON_APPROACH_PHASES.has(phase))
      )
        ap.startPassed = true;
    }

    // Missed approach detected by the flight-state engine (filed approach only).
    if (phase === 'missed_approach' && ap && live?.id === ap.id && owner) {
      const r = this.missedApproach();
      if (r.ok)
        return [
          {
            ...this.task(
              'missed_approach',
              owner,
              r.clearance.say,
              now,
              r.clearance.required.length > 0,
            ),
            expiresAtMs: now + HANDOFF_TTL_MS,
            clearanceId: r.clearance.id,
          },
        ];
    }
    if (!owner) return [];

    // Approach → tower (or advisory frequency) near the FAF.
    if (
      ap &&
      live?.id === ap.id &&
      RADAR_ROLES.has(owner.role ?? '') &&
      !this.handoffs.has(`tower:${ap.id}`)
    ) {
      const faf = ap.geom.fixes.find((f) => f.roles.includes('FAF'));
      const thr = ap.geom.fixes.at(-1);
      if (
        faf &&
        thr &&
        (distanceNm(pos, faf) <= TOWER_HANDOFF_FAF_NM ||
          distanceNm(pos, thr) < distanceNm(faf, thr))
      ) {
        this.handoffs.add(`tower:${ap.id}`);
        const dest = nav.airport(plan.destination);
        const twr = airportFrequency(nav, plan.destination, ['tower']);
        if (twr && dest)
          return this.handoff(
            owner,
            twr.khz,
            dest,
            'approach',
            now,
            'handoff.tower',
            `tower:${ap.id}`,
          );
        const ctaf = nav
          .frequencies(plan.destination)
          .find((f) => f.kind === 'unicom' && /CTAF/i.test(f.name));
        if (ctaf) {
          const say = renderAdvisory(plan.callsign);
          this.add(
            'frequency',
            owner,
            { frequency: { kind: 'frequency', khz: ctaf.khz, facility: 'CTAF' } },
            [],
            say,
            [],
          );
          return [
            {
              ...this.task('handoff.advisory', owner, say, now, false),
              expiresAtMs: now + HANDOFF_TTL_MS,
            },
          ];
        }
        this.note(
          `no tower or CTAF frequency for ${plan.destination} in navdata; no handoff from approach`,
        );
      }
    }

    // Vectors in progress: turn to intercept when the geometry allows (or re-vector).
    const radar = RADAR_ROLES.has(owner.role ?? '');
    if (
      this.vec &&
      !live &&
      radar &&
      owner.facilityKey === this.vec.issuedBy.facilityKey &&
      !this.awaitingAnswer(now) &&
      !this.pendingHandoff()
    ) {
      const r = this.vectorsToFinal(this.vec.procIdent, true);
      if (r.ok)
        return [
          {
            ...this.task(
              r.clearance.kind === 'approach' ? 'approach.vectors.intercept' : 'approach.vectors',
              owner,
              r.clearance.say,
              now,
              true,
            ),
            expiresAtMs: now + HANDOFF_TTL_MS,
            clearanceId: r.clearance.id,
          },
        ];
      const why = r.reasons.join('; ');
      if (why !== 'continuing present vector') this.noteOnce(`vectors: ${why}`);
    }

    // Filed approach without a transition: vectors to final, once, near the destination.
    if (
      plan.approach &&
      !plan.approach.transition &&
      !live &&
      !this.vec &&
      !this.missed &&
      !this.handoffs.has('vectors.auto') &&
      radar &&
      this.worked?.facilityKey === owner.facilityKey &&
      !this.pendingHandoff()
    ) {
      const dest = nav.airport(plan.destination);
      const dd = dest ? distanceNm(pos, dest) : null;
      if (dd !== null && dd <= VECTORS_START_NM && this.vectorsStartNow(pos, dd)) {
        this.handoffs.add('vectors.auto');
        this.vecWait = null;
        const r = this.vectorsToFinal(null);
        if (r.ok)
          return [
            {
              ...this.task('approach.vectors', owner, r.clearance.say, now, true),
              expiresAtMs: now + HANDOFF_TTL_MS,
              clearanceId: r.clearance.id,
              retryKey: 'vectors.auto',
            },
          ];
        this.note(`vectors to final not started: ${r.reasons.join('; ')}`);
      }
    }

    // Proactive approach clearance for the filed approach, once, near its start.
    if (
      plan.approach?.transition &&
      !live &&
      !this.missed &&
      !this.handoffs.has('approach.auto') &&
      RADAR_ROLES.has(owner.role ?? '') &&
      this.worked?.facilityKey === owner.facilityKey &&
      !this.pendingHandoff()
    ) {
      const fix = plan.waypoints.find((w, k) => k > 0 && w.ident === plan.approach!.transition);
      if (fix && distanceNm(pos, fix) <= APPROACH_CLEARANCE_NM) {
        this.handoffs.add('approach.auto');
        const r = this.clearApproach(null);
        if (r.ok)
          return [
            {
              ...this.task('approach.clearance', owner, r.clearance.say, now, true),
              expiresAtMs: now + HANDOFF_TTL_MS,
              clearanceId: r.clearance.id,
              retryKey: 'approach.auto',
            },
          ];
        this.note(`approach clearance not issued: ${r.reasons.join('; ')}`);
      }
    }
    return [];
  }

  /** Altitude monitoring is off while the pilot flies a published approach or missed approach. */
  private onProcedure(): boolean {
    const last = [...this.clearances]
      .reverse()
      .find(
        (c) =>
          c.kind === 'altitude' ||
          c.kind === 'heading' ||
          c.kind === 'approach' ||
          c.kind === 'missed_approach',
      );
    if (!last) return false;
    if (last.kind === 'missed_approach') return true;
    return (
      last.kind === 'approach' &&
      last.status !== 'cancelled' &&
      last.status !== 'superseded' &&
      this.appr?.id === last.id &&
      this.appr.startPassed
    );
  }

  private txKhz(t: NormalizedTelemetry): number | null {
    return t.radios.txSelect === 'com2' ? t.radios.com2.activeKhz : t.radios.com1.activeKhz;
  }

  /**
   * Is the pilot's controller one of these atc.dat facilities? A radar
   * frequency known only from an airport's apt.dat list ("radar:<khz>", e.g.
   * KCLL's Houston Approach 134.30) belongs to a facility when that facility
   * publishes the frequency or its airspace contains the airport.
   */
  private insideFacilities(
    owner: IssuedBy,
    hits: { facility: { id: string; frequenciesKhz: number[] } }[],
    altFt: number | null,
  ): boolean {
    if (hits.some((h) => h.facility.id === owner.facilityKey)) return true;
    if (!owner.facilityKey.startsWith('radar:')) return false;
    const khz = Number(owner.facilityKey.slice('radar:'.length));
    if (hits.some((h) => h.facility.frequenciesKhz.includes(khz))) return true;
    const apt = owner.airport ? this.world.nav()?.airport(owner.airport) : null;
    if (!apt) return false;
    const ids = new Set(hits.map((h) => h.facility.id));
    return (this.world.nav()?.facilitiesAt(apt, altFt ?? 0) ?? []).some((h) =>
      ids.has(h.facility.id),
    );
  }

  private handoff(
    from: IssuedBy,
    khz: number,
    near: LatLon,
    purpose: 'departure' | 'approach',
    now: number,
    reason: string,
    retryKey?: string,
  ): AtcTaskDraft[] {
    const plan = this.world.plan()!;
    const to = this.world.ownerOf(khz, near);
    if (!to) {
      this.note(
        `no facility answers on ${(khz / 1000).toFixed(3)} near the handoff point; no handoff`,
      );
      return [];
    }
    // Already there: never tell the pilot to contact the frequency it is on.
    const t = this.world.telemetry();
    if ((t && khz === this.txKhz(t)) || to.facilityKey === from.facilityKey) {
      this.note(`${reason}: pilot already on ${to.name} ${(khz / 1000).toFixed(3)}; no handoff`);
      return [];
    }
    const contact: Extract<Slot, { kind: 'contact' }> = {
      kind: 'contact',
      facilityKey: to.facilityKey,
      spoken: spokenFacility(to.name, to.role ?? '', purpose),
    };
    const frequency: Extract<Slot, { kind: 'frequency' }> = {
      kind: 'frequency',
      khz,
      facility: to.name,
    };
    for (const c of this.clearances)
      if (c.kind === 'frequency' && c.status !== 'complied' && c.status !== 'cancelled')
        c.status = 'superseded';
    const say = renderContact(plan.callsign, contact, frequency);
    const c = this.add('frequency', from, { contact, frequency }, ['frequency'], say, []);
    this.worked = from; // add() set it; the pilot is still with `from` until check-in
    return [
      {
        ...this.task(reason, from, say, now, true),
        expiresAtMs: now + HANDOFF_TTL_MS,
        clearanceId: c.id,
        ...(retryKey ? { retryKey } : {}),
      },
    ];
  }

  private pendingHandoff(): {
    clearance: Clearance;
    contact: Extract<Slot, { kind: 'contact' }>;
    view: { name: string; khz: number };
  } | null {
    const c = [...this.clearances]
      .reverse()
      .find(
        (x) => x.kind === 'frequency' || (x.kind === 'missed_approach' && !!x.slots['contact']),
      );
    if (!c || c.status === 'complied' || c.status === 'superseded' || c.status === 'cancelled')
      return null;
    const contact = c.slots['contact'];
    const f = c.slots['frequency'];
    if (contact?.kind !== 'contact' || f?.kind !== 'frequency') return null;
    return { clearance: c, contact, view: { name: contact.spoken, khz: f.khz } };
  }

  /** What the new facility says on check-in: "<cs>, Houston Approach, radar contact, altimeter …". */
  private checkInReply(h: { contact: Extract<Slot, { kind: 'contact' }> }): string {
    const plan = this.world.plan();
    const t = this.world.telemetry();
    const cs = plan ? spokenCallsign(plan.callsign) : 'Aircraft calling';
    const phase = this.world.flight().phase;
    const airborne = phase !== null && !GROUND_PHASES.has(phase);
    const parts = [cs, h.contact.spoken];
    if (airborne && t && !t.quality.stale) {
      parts.push('radar contact');
      // Arrival: the destination's altimeter; otherwise the sim QNH at the aircraft.
      const dest = plan ? this.world.nav()?.airport(plan.destination) : null;
      const near =
        dest &&
        distanceNm({ lat: t.position.latDeg, lon: t.position.lonDeg }, dest) <=
          ARRIVAL_HANDOFF_NM * 2;
      const qnh =
        near && plan ? this.airportWeather(plan.destination).altimeterInHg : t.environment.qnhInHg;
      if (qnh !== null) parts.push(`altimeter ${spokenAltimeter(qnh)}`);
    }
    return `${parts.join(', ')}.`;
  }

  private isTower(o: IssuedBy | null, airport: string): boolean {
    return !!o && TOWER_ROLES.has(o.role ?? '') && o.airport === airport;
  }

  private runwayExists(airport: string, ident: string): boolean {
    const nav = this.world.nav();
    const want = ident.toUpperCase().replace(/^0+(?=\d)/, '');
    return !!nav
      ?.runways(airport)
      .some((r) => r.ends.some((e) => e.ident.replace(/^0+(?=\d)/, '') === want));
  }

  /**
   * Wind and altimeter for an airport (D-022): a recent METAR from X-Plane's
   * real-weather files when its altimeter agrees with the sim's QNH (so the
   * sim is flying that weather); else the sim's surface wind layer when the
   * aircraft is within SIM_WIND_MAX_NM; else no wind. METAR winds are true:
   * converted with the sim's magnetic variation.
   */
  airportWeather(icao: string): {
    wind: string | null;
    altimeterInHg: number | null;
    source: 'metar' | 'sim' | null;
  } {
    const t = this.world.telemetry();
    if (!t || t.quality.stale) return { wind: null, altimeterInHg: null, source: null };
    const mv = t.motion.magVarDeg;
    const qnh = t.environment.qnhInHg;
    const m = this.world.metar?.(icao) ?? null;
    if (m) {
      const fresh = this.world.nowMs() - m.observedAtMs <= METAR_MAX_AGE_MS;
      const agrees =
        m.altimeterInHg !== null &&
        qnh !== null &&
        Math.abs(m.altimeterInHg - qnh) <= METAR_QNH_TOLERANCE_INHG;
      if (fresh && agrees && mv !== null)
        return {
          wind: spokenWind(
            m.windDirTrueDeg === null ? null : m.windDirTrueDeg - mv,
            m.windKt,
            m.gustKt,
          ),
          altimeterInHg: m.altimeterInHg,
          source: 'metar',
        };
      if (!this.handoffs.has(`metar:${icao}`)) {
        this.handoffs.add(`metar:${icao}`);
        this.note(
          `METAR ${icao} not used (${!fresh ? 'too old' : !agrees ? 'altimeter disagrees with the sim, so the sim is not on real weather' : 'no magnetic variation'})`,
        );
      }
    }
    const ap = this.world.nav()?.airport(icao);
    const e = t.environment;
    const close =
      ap && distanceNm({ lat: t.position.latDeg, lon: t.position.lonDeg }, ap) <= SIM_WIND_MAX_NM;
    if (close && e.surfaceWindDirTrueDeg !== null && e.surfaceWindKt !== null && mv !== null)
      return {
        wind: spokenWind(e.surfaceWindDirTrueDeg - mv, e.surfaceWindKt),
        altimeterInHg: qnh,
        source: 'sim',
      };
    return { wind: null, altimeterInHg: qnh, source: null };
  }

  private live(kind: Clearance['kind']): Clearance | undefined {
    return [...this.clearances]
      .reverse()
      .find((c) => c.kind === kind && c.status !== 'superseded' && c.status !== 'cancelled');
  }

  private reissue(c: Clearance): IssueOutcome {
    c.status = c.required.length ? 'transmitted' : 'read_back_ok';
    c.issuedAtMs = this.world.nowMs();
    return { ok: true, clearance: c, reissued: true };
  }

  /** A clearance is waiting for its readback. */
  /**
   * Waiting for the pilot to answer the last clearance. Unlike
   * awaitingReadback, a transmission after it counts even if the model did
   * not record the readback, so vectoring never stalls on a missed tool call.
   */
  private awaitingAnswer(now: number): boolean {
    const last = this.clearances.at(-1);
    return !!last && this.awaitingReadback(now) && this.lastPilotTxMs < last.issuedAtMs;
  }

  private awaitingReadback(now: number): boolean {
    const last = this.clearances.at(-1);
    return (
      !!last &&
      (last.status === 'transmitted' || last.status === 'read_back_incorrect') &&
      now - last.issuedAtMs < PENDING_READBACK_MS
    );
  }

  private noteOnce(msg: string): void {
    if (this.notes.at(-1) !== msg) this.note(msg);
  }

  /**
   * Highest MVA over the next few minutes on the present track (or the
   * assigned heading), null when no imported chart covers all of it.
   */
  private mvaAhead(t: NormalizedTelemetry): { floorFt: number } | null {
    const mva = this.world.mva?.();
    if (!mva || mva.isEmpty) return null;
    const pos: LatLon = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const hdg = this.active().headingDeg;
    const mv = t.motion.magVarDeg;
    const dir =
      hdg !== null && mv !== null
        ? normalizeDeg(hdg + mv)
        : (t.motion.trackTrueDeg ?? t.motion.headingTrueDeg);
    const distNm = (Math.max(t.motion.gsKt ?? 0, 90) * MVA_LOOKAHEAD_MIN) / 60;
    const r = mva.along(samplePath([pos, destination(pos, dir, distNm)]));
    return r.floorFt === null ? null : { floorFt: r.floorFt };
  }

  private note(msg: string): void {
    this.notes.push(msg);
    if (this.notes.length > 50) this.notes.shift();
  }

  private ifr(): Clearance | undefined {
    return this.clearances.find((c) => c.kind === 'ifr_clearance' && c.status !== 'cancelled');
  }

  private passed(direct: Clearance): boolean {
    const plan = this.world.plan();
    const next = this.world.flight().snapshot?.nextWaypoint;
    if (!plan || !next) return false;
    const ident = (direct.slots['fix'] as { ident: string }).ident;
    const i = plan.waypoints.findIndex((w, k) => k > 0 && w.ident === ident);
    const n = plan.waypoints.findIndex((w, k) => k > 0 && w.ident === next);
    return i >= 0 && n > i;
  }

  private add(
    kind: Clearance['kind'],
    by: IssuedBy,
    slots: Record<string, Slot>,
    required: string[],
    say: string,
    notes: string[],
  ): Clearance {
    const c: Clearance = {
      id: `clr-${++this.seq}`,
      kind,
      issuedBy: by,
      issuedAtMs: this.world.nowMs(),
      slots,
      required,
      say,
      status: required.length ? 'transmitted' : 'read_back_ok',
      readbacks: [],
      notes,
    };
    this.clearances.push(c);
    this.worked = by;
    // The facility has answered the check-in with an instruction: script done.
    if (this.checkIn?.contact.facilityKey === by.facilityKey) this.checkIn = null;
    return c;
  }

  private reject(reasons: string[], say?: string): IssueOutcome {
    return {
      ok: false,
      code: 'rejected',
      reasons: reasons.length ? reasons : ['not available'],
      ...(say ? { say } : {}),
    };
  }

  /** Spoken callsign: the filed one, else the simulator's tail number, else "Aircraft calling". */
  private callsignFor(plan: { callsign: string } | null, t: NormalizedTelemetry | null): string {
    const tail = t?.aircraft.tailNumber?.trim().toUpperCase() ?? '';
    const cs = plan?.callsign ?? (/^[A-Z0-9]{2,8}$/.test(tail) ? tail : null);
    return cs ? spokenCallsign(cs) : 'Aircraft calling';
  }

  /** A tool proposal the engine refused, shown with the engine notes (Comms card). */
  noteRefusal(tool: string, reasons: string[]): void {
    this.note(`${tool} refused: ${reasons.join('; ')}`);
  }

  private task(
    reason: string,
    by: IssuedBy,
    say: string,
    now: number,
    expectReadback: boolean,
  ): AtcTaskDraft {
    return {
      reason,
      facilityKey: by.facilityKey,
      facilityName: by.name,
      say,
      expiresAtMs: now + TASK_TTL_MS,
      expectReadback,
    };
  }
}
