import { GROUND_PHASES } from '../events/types';
import { distanceNm } from '../geo/geo';
import { spokenAirportName, spokenCallsign, spokenSquawk, spokenAltitude } from './phraseology';
import { evaluateReadback } from './readback';
import {
  renderAltitude,
  renderDirect,
  renderIfrClearance,
  renderReadbackReply,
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
const PENDING_READBACK_MS = 5 * 60_000;
const TASK_TTL_MS = 30_000;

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

  constructor(
    private readonly world: AtcWorld,
    private readonly random: () => number = Math.random,
  ) {}

  reset(): void {
    this.clearances = [];
    this.worked = null;
    this.prompted.clear();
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
    return `[ATC STATE] ${parts.join(' · ')}`;
  }

  // ---- monitoring -------------------------------------------------------------

  notePilotTransmission(): void {
    this.lastPilotTxMs = this.world.nowMs();
    const o = this.world.owner();
    if (o) this.worked = o;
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
