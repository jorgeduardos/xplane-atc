import { GROUND_PHASES } from '../events/types';
import { destination, distanceNm, type LatLon } from '../geo/geo';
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
  renderAltitude,
  renderContact,
  renderDirect,
  renderIfrClearance,
  renderLanding,
  renderReadbackReply,
  renderTakeoff,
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
    this.handoffs.clear();
    this.aglSince = null;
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
    };
  }

  all(): Clearance[] {
    return this.clearances.map((c) => ({ ...c, readbacks: [...c.readbacks] }));
  }

  // ---- proposals (called by tools) -------------------------------------------

  issueIfrClearance(): IssueOutcome {
    const existing = this.ifr();
    if (existing) {
      // "Say again" / re-request: the same clearance, same squawk.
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
    if (reasons.length || !plan || !nav || !owner || !t) return this.reject(reasons);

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
      if (ft < floor)
        reasons.push(
          `no minimum-altitude data (MEA/MVA) to check altitudes below ${floor} ft; unable lower until an approach clearance`,
        );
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
      if (c.kind === 'direct' && c.status !== 'cancelled') c.status = 'superseded';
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
    const ident = plan.arrivalRunway ?? fromApproach;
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
    const alt = live('altitude');
    const direct = live('direct');
    const altSlot = (alt ?? ifr)?.slots['altitude'];
    const dep = ifr?.slots['departure'];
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
    };
  }

  /** Compact system item for every turn: what ATC has assigned. */
  stateTag(): string {
    const ifr = this.ifr();
    if (!ifr) return '[ATC STATE] No IFR clearance issued yet.';
    const a = this.active();
    const parts = [
      `IFR clearance to ${a.clearedTo} (${ifr.status.replace(/_/g, ' ')})`,
      a.altitudeFt !== null ? `assigned altitude ${a.altitudeFt} ft` : null,
      a.squawk ? `squawk ${a.squawk}` : null,
      a.departureFreqKhz !== null ? `departure ${slotText(ifr.slots['departure']!)}` : null,
      a.directTo ? `cleared direct ${a.directTo}` : null,
    ].filter(Boolean);
    const pending = this.clearances.at(-1);
    if (
      pending &&
      pending !== ifr &&
      (pending.status === 'transmitted' || pending.status === 'read_back_incorrect')
    )
      parts.push(`awaiting readback of ${pending.kind}`);
    const tk = this.live('takeoff');
    const ld = this.live('landing');
    if (ld) parts.push(`cleared to land runway ${slotText(ld.slots['runway']!)}`);
    else if (tk) parts.push(`cleared for takeoff runway ${slotText(tk.slots['runway']!)}`);
    const h = this.pendingHandoff();
    const owner = this.world.owner();
    if (h && owner) {
      if (owner.facilityKey === h.contact.facilityKey)
        parts.push(
          `the pilot was handed off to you; on check-in reply exactly: "${this.checkInReply(h)}"`,
        );
      else if (owner.facilityKey === h.clearance.issuedBy.facilityKey)
        parts.push(
          `you handed this aircraft to ${h.contact.spoken}; if it calls you, reply: "${h.clearance.say}"`,
        );
    }
    return `[ATC STATE] ${parts.join(' · ')}`;
  }

  // ---- monitoring -------------------------------------------------------------

  notePilotTransmission(): void {
    this.lastPilotTxMs = this.world.nowMs();
    const o = this.world.owner();
    if (!o) return;
    this.worked = o;
    const h = this.pendingHandoff();
    if (h && h.contact.facilityKey === o.facilityKey) h.clearance.status = 'complied';
  }

  /** Call ~1 Hz. Returns transmissions for the scheduler (ATC_ENGINE §9). */
  tick(): AtcTaskDraft[] {
    const now = this.world.nowMs();
    const out: AtcTaskDraft[] = [];
    const plan = this.world.plan();
    if (!plan) return out;
    const cs = spokenCallsign(plan.callsign);

    // No readback at all: one prompt.
    const last = this.clearances.at(-1);
    if (
      last &&
      last.status === 'transmitted' &&
      last.readbacks.length === 0 &&
      this.lastPilotTxMs < last.issuedAtMs &&
      now - last.issuedAtMs >= READBACK_PROMPT_AFTER_MS &&
      !this.prompted.has(last.id)
    ) {
      this.prompted.add(last.id);
      out.push(this.task('readback_prompt', last.issuedBy, `${cs}, how do you read?`, now, true));
    }

    out.push(...this.handoffTasks(now));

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
    if (a.altitudeFt !== null && altFt !== null) {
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
            return this.handoff(owner, dep.khz, pos, 'departure', now, 'handoff.departure');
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
        return this.handoff(owner, f.khz, dest, 'approach', now, 'handoff.arrival');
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
        !hits.some((h) => h.facility.id === owner.facilityKey) &&
        !this.handoffs.has(`boundary:${next.id}`)
      ) {
        this.handoffs.add(`boundary:${next.id}`);
        const khz = facilityFrequencyNear(nav, next, ahead!);
        if (khz === null)
          this.note(
            `no frequency for ${next.name} (${next.role}) tied to this area in navdata; no handoff`,
          );
        else return this.handoff(owner, khz, ahead!, 'approach', now, 'handoff.boundary');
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
      else return this.handoff(owner, f.khz, dest, 'approach', now, 'handoff.ground');
    }
    return [];
  }

  private handoff(
    from: IssuedBy,
    khz: number,
    near: LatLon,
    purpose: 'departure' | 'approach',
    now: number,
    reason: string,
  ): AtcTaskDraft[] {
    const plan = this.world.plan()!;
    const to = this.world.ownerOf(khz, near);
    if (!to) {
      this.note(
        `no facility answers on ${(khz / 1000).toFixed(3)} near the handoff point; no handoff`,
      );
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
    return [{ ...this.task(reason, from, say, now, true), expiresAtMs: now + HANDOFF_TTL_MS }];
  }

  private pendingHandoff(): {
    clearance: Clearance;
    contact: Extract<Slot, { kind: 'contact' }>;
    view: { name: string; khz: number };
  } | null {
    const c = [...this.clearances].reverse().find((x) => x.kind === 'frequency');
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
    c.status = 'transmitted';
    c.issuedAtMs = this.world.nowMs();
    return { ok: true, clearance: c, reissued: true };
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
      status: 'transmitted',
      readbacks: [],
      notes,
    };
    this.clearances.push(c);
    this.worked = by;
    return c;
  }

  private reject(reasons: string[]): IssueOutcome {
    return { ok: false, code: 'rejected', reasons: reasons.length ? reasons : ['not available'] };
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
