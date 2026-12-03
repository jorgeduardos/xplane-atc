import { distanceNm, type LatLon } from '../geo/geo';
import type { NormalizedTelemetry } from '../../shared/telemetry';
import {
  macroOf,
  type AnyFlightEvent,
  type Confidence,
  type EventPriority,
  type FlightEventPayloads,
  type FlightEventType,
  type FlightPhase,
} from '../events/types';
import { DEFAULT_FLIGHT_STATE_CONFIG, type FlightStateConfig } from './config';
import {
  EMPTY_CONTEXT,
  runwayAt,
  type AirportGeom,
  type FlightContext,
  type RunwayHit,
} from './context';
import { Debounced, Dwell, SimClock } from './timing';
import { ApproachTracker, RouteTracker } from './trackers';

const PRIORITY: Record<FlightEventType, EventPriority> = {
  'session.initialized': 3,
  'phase.changed': 3,
  'sim.paused': 3,
  'sim.resumed': 3,
  'telemetry.stale': 1,
  'telemetry.recovered': 2,
  'aircraft.moving': 3,
  'runway.entered': 2,
  'runway.exited': 3,
  airborne: 2,
  landed: 2,
  'waypoint.approaching': 3,
  'waypoint.crossed': 3,
  'iaf.approaching': 2,
  'approach.fix.crossed': 3,
  'faf.crossed': 2,
  'missed_approach.initiated': 1,
  'radio.com.changed': 2,
  'xpdr.code.changed': 2,
  'xpdr.mode.changed': 3,
};

/** Per-tick derived values (also exposed for the UI). */
export interface FlightSnapshot {
  phase: FlightPhase | null;
  simMs: number;
  pos: LatLon;
  altFt: number;
  aglFt: number;
  vsFpm: number;
  gsKt: number;
  trackTrueDeg: number;
  onGround: boolean;
  runway: RunwayHit | null;
  distDepNm: number | null;
  distDestNm: number | null;
  nextWaypoint: string | null;
  nextApproachFix: string | null;
}

/**
 * Deterministic flight-state engine (ARCHITECTURE §6). Feed it normalized
 * telemetry; it returns candidate events for the EventBus. Pure: no I/O,
 * no wall clock, so a recording always replays to the same events.
 */
export class FlightStateEngine {
  private ctx: FlightContext = EMPTY_CONTEXT;
  private readonly cfg: FlightStateConfig;
  private readonly clock: SimClock;
  private phase: FlightPhase | null = null;
  private dwells = new Map<string, Dwell>();
  private wasPaused = false;
  private staleSinceMono: number | null = null;
  private lastRunway: RunwayHit | null = null;
  private lastTakeoff: { airport: string | null; runway: string | null } = {
    airport: null,
    runway: null,
  };
  private stationarySince: number | null = 0;
  private route: RouteTracker | null = null;
  private approach: ApproachTracker | null = null;
  private approachEntry: LatLon | null = null;
  private iafNotified = false;
  private minAltSinceFaf = Infinity;
  private lastAlt: { ft: number; ms: number } | null = null;
  private vsFiltered = 0;
  private readonly com = {
    com1: new Debounced<number | null>(0),
    com2: new Debounced<number | null>(0),
  };
  private readonly xpdrCode: Debounced<string | null>;
  private readonly xpdrMode: Debounced<string>;
  private seq = 0;
  private snap: FlightSnapshot | null = null;

  constructor(cfg: Partial<FlightStateConfig> = {}) {
    this.cfg = { ...DEFAULT_FLIGHT_STATE_CONFIG, ...cfg };
    this.clock = new SimClock(this.cfg.maxTickGapMs);
    this.com = {
      com1: new Debounced<number | null>(this.cfg.radioStableMs),
      com2: new Debounced<number | null>(this.cfg.radioStableMs),
    };
    this.xpdrCode = new Debounced<string | null>(this.cfg.xpdrStableMs);
    this.xpdrMode = new Debounced<string>(this.cfg.xpdrStableMs);
  }

  currentPhase(): FlightPhase | null {
    return this.phase;
  }

  snapshot(): FlightSnapshot | null {
    return this.snap;
  }

  /** Replace the navdata context (new plan, nearby airports). Trackers restart from the current position. */
  setContext(ctx: FlightContext): void {
    this.ctx = ctx;
    const wps = ctx.plan?.waypoints;
    this.route = wps && wps.length >= 2 ? new RouteTracker(wps) : null;
    this.approach = ctx.approach
      ? new ApproachTracker(ctx.approach.fixes, this.cfg.approachFixCaptureNm)
      : null;
    this.approachEntry = null;
    this.iafNotified = false;
    if (this.snap && this.route) this.route.init(this.snap.pos);
  }

  /** Update nearby airports for runway recognition without restarting trackers. */
  updateOthers(others: FlightContext['others']): void {
    this.ctx = { ...this.ctx, others };
  }

  tick(t: NormalizedTelemetry): AnyFlightEvent[] {
    const out: AnyFlightEvent[] = [];
    const simMs = this.clock.advance(t);
    const emit = <K extends FlightEventType>(
      type: K,
      payload: FlightEventPayloads[K],
      key = type as string,
    ): void => {
      out.push({
        id: `${++this.seq}`,
        type,
        at: { simMs, monoMs: t.t.monoMs, epochMs: t.t.epochMs },
        priority: PRIORITY[type],
        phase: this.phase ?? 'preflight',
        payload,
        snapshotRef: t.seq,
        dedupeKey: key,
      } as AnyFlightEvent);
    };

    // Quality gates (CLAUDE.md rule 9): no position-dependent logic on stale data.
    if (t.quality.stale) {
      if (this.staleSinceMono === null) {
        this.staleSinceMono = t.t.monoMs;
        emit('telemetry.stale', {
          airborne: this.phase !== null && macroOf(this.phase) === 'AIRBORNE',
        });
      }
      return out;
    }
    if (this.staleSinceMono !== null) {
      emit('telemetry.recovered', { staleMs: Math.round(t.t.monoMs - this.staleSinceMono) });
      this.staleSinceMono = null;
    }
    if (t.quality.paused !== this.wasPaused) {
      this.wasPaused = t.quality.paused;
      emit(t.quality.paused ? 'sim.paused' : 'sim.resumed', {});
    }
    if (t.quality.paused) return out;

    const s = this.derive(t, simMs);
    this.snap = s;

    if (this.phase === null) {
      const init = this.initialize(s);
      this.phase = init.phase;
      this.route?.init(s.pos);
      emit('session.initialized', {
        inferredPhase: init.phase,
        confidence: init.confidence,
        reason: init.reason,
      });
    }

    this.radioDetectors(t, simMs, emit);
    this.groundDetectors(s, simMs, emit);
    this.routeDetectors(s, emit);
    this.phaseTransitions(s, emit);
    s.phase = this.phase;
    return out;
  }

  // ---------------------------------------------------------------------------

  private derive(t: NormalizedTelemetry, simMs: number): FlightSnapshot {
    const pos = { lat: t.position.latDeg, lon: t.position.lonDeg };
    const altFt = t.position.altMslTrueFt;
    let vs = t.position.vsFpm;
    if (vs === null) {
      // Fallback: altitude derivative over sim time, lightly filtered.
      if (this.lastAlt && simMs > this.lastAlt.ms) {
        const raw = ((altFt - this.lastAlt.ft) / (simMs - this.lastAlt.ms)) * 60_000;
        this.vsFiltered += 0.3 * (raw - this.vsFiltered);
      }
      vs = this.vsFiltered;
    }
    this.lastAlt = { ft: altFt, ms: simMs };
    const track =
      t.motion.trackTrueDeg !== null && t.motion.gsKt > 5
        ? t.motion.trackTrueDeg
        : t.motion.headingTrueDeg;
    const airports: AirportGeom[] = [
      ...(this.ctx.departure ? [this.ctx.departure] : []),
      ...(this.ctx.destination ? [this.ctx.destination] : []),
      ...this.ctx.others,
    ];
    // Alignment uses heading on the ground at low speed (lined up), track when moving.
    const course = t.motion.gsKt > this.cfg.takeoffGsKt ? track : t.motion.headingTrueDeg;
    const runway = t.state.onGround
      ? runwayAt(airports, pos, course, this.cfg.runwayAlignTolDeg)
      : null;
    return {
      phase: this.phase,
      simMs,
      pos,
      altFt,
      aglFt: t.position.altAglFt,
      vsFpm: vs,
      gsKt: t.motion.gsKt,
      trackTrueDeg: track,
      onGround: t.state.onGround,
      runway,
      distDepNm: this.ctx.departure ? distanceNm(pos, this.ctx.departure) : null,
      distDestNm: this.ctx.destination ? distanceNm(pos, this.ctx.destination) : null,
      nextWaypoint: this.route
        ? (this.ctx.plan?.waypoints[this.route.active]?.ident ?? null)
        : null,
      nextApproachFix: this.approach
        ? (this.approach.fixes[this.approach.next]?.ident ?? null)
        : null,
    };
  }

  private initialize(s: FlightSnapshot): {
    phase: FlightPhase;
    confidence: Confidence;
    reason: string;
  } {
    const conf: Confidence = this.ctx.plan ? 'high' : 'medium';
    if (s.onGround) {
      if (s.runway?.alignedEnd)
        return s.gsKt > this.cfg.takeoffGsKt
          ? {
              phase: 'takeoff_roll',
              confidence: conf,
              reason: `on runway ${s.runway.alignedEnd} at speed`,
            }
          : {
              phase: 'lined_up',
              confidence: conf,
              reason: `lined up on runway ${s.runway.alignedEnd}`,
            };
      const atDest =
        s.distDestNm !== null &&
        s.distDestNm < 3 &&
        (s.distDepNm === null || s.distDestNm < s.distDepNm);
      if (s.gsKt > this.cfg.taxiGsKt)
        return atDest
          ? { phase: 'taxi_to_parking', confidence: conf, reason: 'taxiing at destination' }
          : { phase: 'taxi_out', confidence: conf, reason: 'taxiing' };
      return { phase: 'preflight', confidence: conf, reason: 'stationary on the ground' };
    }
    const lowConf: Confidence = this.ctx.plan ? 'medium' : 'low';
    // Airborne: approach geometry first.
    if (this.approach && s.distDestNm !== null && s.distDestNm < 30) {
      const fixes = this.approach.fixes;
      const fafIdx = fixes.findIndex((f) => f.role === 'FAF');
      const faf = fixes[fafIdx];
      const map = fixes.find((f) => f.role === 'MAP');
      if (faf && map && distanceNm(s.pos, map) < distanceNm(faf, map) && s.vsFpm < 0) {
        this.approach.skipTo(fafIdx + 1);
        return {
          phase: 'final_approach',
          confidence: lowConf,
          reason: 'between FAF and MAP, descending',
        };
      }
    }
    if (
      s.distDepNm !== null &&
      s.distDepNm < this.cfg.enrouteDistNm &&
      s.vsFpm > this.cfg.levelVsFpm
    )
      return s.aglFt < this.cfg.departureAglFt
        ? {
            phase: 'initial_climb',
            confidence: lowConf,
            reason: 'climbing near the departure airport',
          }
        : {
            phase: 'departure',
            confidence: lowConf,
            reason: 'climbing near the departure airport',
          };
    if (s.distDestNm !== null && s.distDestNm <= this.cfg.arrivalDistNm)
      return {
        phase: 'arrival',
        confidence: lowConf,
        reason: `within ${this.cfg.arrivalDistNm} nm of destination`,
      };
    if (s.vsFpm > this.cfg.levelVsFpm)
      return { phase: 'enroute_climb', confidence: lowConf, reason: 'climbing' };
    if (s.vsFpm < -this.cfg.descentVsFpm)
      return { phase: 'descent', confidence: lowConf, reason: 'descending' };
    return { phase: 'cruise', confidence: lowConf, reason: 'level flight' };
  }

  private radioDetectors(
    t: NormalizedTelemetry,
    simMs: number,
    emit: <K extends FlightEventType>(type: K, p: FlightEventPayloads[K], key?: string) => void,
  ): void {
    for (const radio of ['com1', 'com2'] as const) {
      const ch = this.com[radio].update(t.radios[radio].activeKhz, simMs);
      if (ch)
        emit(
          'radio.com.changed',
          { radio, fromKhz: ch.from, toKhz: ch.to },
          `radio:${radio}:${ch.to}`,
        );
    }
    const code = this.xpdrCode.update(t.radios.xpdr.code, simMs);
    if (code) emit('xpdr.code.changed', { from: code.from, to: code.to }, `xpdr:${code.to}`);
    const mode = this.xpdrMode.update(t.radios.xpdr.mode, simMs);
    if (mode) emit('xpdr.mode.changed', { from: mode.from, to: mode.to }, `xpdr-mode:${mode.to}`);
  }

  private groundDetectors(
    s: FlightSnapshot,
    simMs: number,
    emit: <K extends FlightEventType>(type: K, p: FlightEventPayloads[K], key?: string) => void,
  ): void {
    const prev = this.lastRunway;
    const cur = s.runway;
    if (cur && (!prev || prev.runway !== cur.runway || prev.airport !== cur.airport))
      emit(
        'runway.entered',
        { airport: cur.airport, runway: cur.runway },
        `rwy-in:${cur.airport}:${cur.runway}`,
      );
    if (prev && (!cur || prev.runway !== cur.runway || prev.airport !== cur.airport) && s.onGround)
      emit(
        'runway.exited',
        { airport: prev.airport, runway: prev.runway },
        `rwy-out:${prev.airport}:${prev.runway}`,
      );
    // Airborne: forget the runway without an 'exited' event (lift-off isn't a runway exit).
    this.lastRunway = s.onGround ? cur : null;
    if (cur) this.lastTakeoff = { airport: cur.airport, runway: cur.alignedEnd ?? cur.runway };

    // "Started moving" after being stationary on the ground for 30 s.
    if (s.onGround && s.gsKt < 1) this.stationarySince ??= simMs;
    else if (s.onGround && s.gsKt > this.cfg.taxiGsKt && this.stationarySince !== null) {
      if (simMs - this.stationarySince >= 30_000 || this.stationarySince === 0)
        emit('aircraft.moving', { gsKt: Math.round(s.gsKt) }, `moving:${this.stationarySince}`);
      this.stationarySince = null;
    } else if (!s.onGround) this.stationarySince = null;
  }

  private routeDetectors(
    s: FlightSnapshot,
    emit: <K extends FlightEventType>(type: K, p: FlightEventPayloads[K], key?: string) => void,
  ): void {
    if (s.onGround) return;
    const wps = this.ctx.plan?.waypoints;
    if (this.route && wps) {
      const r = this.route.update(s.pos, s.gsKt, this.cfg.waypointApproachingSec);
      for (const i of r.crossed)
        emit('waypoint.crossed', { index: i, ident: wps[i]?.ident ?? '?' }, `wpt-x:${i}`);
      if (r.approaching)
        emit(
          'waypoint.approaching',
          {
            index: r.approaching.index,
            ident: wps[r.approaching.index]?.ident ?? '?',
            distNm: Math.round(r.approaching.distNm * 10) / 10,
            etaSec: r.approaching.etaSec !== null ? Math.round(r.approaching.etaSec) : null,
          },
          `wpt-a:${r.approaching.index}`,
        );
    }
    const ap = this.approach;
    if (!ap) return;
    const first = ap.fixes[0];
    if (first && ap.next === 0) {
      const d = distanceNm(s.pos, first);
      if (!this.iafNotified && first.role === 'IAF' && d <= this.cfg.iafApproachingNm) {
        this.iafNotified = true;
        emit(
          'iaf.approaching',
          { ident: first.ident, distNm: Math.round(d * 10) / 10 },
          `iaf-a:${first.ident}`,
        );
      }
      // Inbound reference for the first fix: previous plan waypoint, else where we were at 15 nm.
      if (!this.approachEntry && d <= 15) {
        const idx = wps?.findIndex((w) => w.ident === first.ident) ?? -1;
        this.approachEntry = idx > 0 && wps ? (wps[idx - 1] as LatLon) : s.pos;
      }
    }
    const crossed = ap.update(s.pos, this.approachEntry ?? s.pos, s.trackTrueDeg);
    for (const f of crossed) {
      emit('approach.fix.crossed', { ident: f.ident, role: f.role }, `apx:${f.ident}`);
      if (f.role === 'FAF') {
        emit('faf.crossed', { ident: f.ident, altFt: Math.round(s.altFt) }, `faf:${f.ident}`);
        this.minAltSinceFaf = s.altFt;
      }
    }
    if (ap.passed('FAF')) this.minAltSinceFaf = Math.min(this.minAltSinceFaf, s.altFt);
  }

  private dwell(key: string, ms: number): Dwell {
    let d = this.dwells.get(key);
    if (!d) {
      d = new Dwell(ms);
      this.dwells.set(key, d);
    }
    return d;
  }

  private phaseTransitions(
    s: FlightSnapshot,
    emit: <K extends FlightEventType>(type: K, p: FlightEventPayloads[K], key?: string) => void,
  ): void {
    const c = this.cfg;
    const p = this.phase as FlightPhase;
    const held = (name: string, cond: boolean, ms: number): boolean =>
      this.dwell(`${p}:${name}`, ms).update(cond, s.simMs);
    const go = (to: FlightPhase, reason: string): void => {
      emit('phase.changed', { from: p, to, reason }, `phase:${to}:${s.simMs}`);
      this.phase = to;
      this.dwells.clear();
    };
    const airborneCond = held(
      'airborne',
      !s.onGround && s.aglFt > c.airborneAglFt,
      c.airborneDwellMs,
    );
    const aligned = !!s.runway?.alignedEnd;

    switch (p) {
      case 'preflight':
      case 'taxi_out':
      case 'lined_up':
      case 'taxi_to_parking':
      case 'runway_exit': {
        if (airborneCond) {
          emit('airborne', { ...this.lastTakeoff }, `airborne:${s.simMs}`);
          return go('initial_climb', 'airborne without a detected takeoff roll');
        }
        if (held('takeoff', s.onGround && aligned && s.gsKt > c.takeoffGsKt, c.takeoffDwellMs))
          return go('takeoff_roll', `accelerating on runway ${s.runway?.alignedEnd}`);
        if (p === 'runway_exit') {
          if (held('taxi-in', true, c.taxiInDwellMs))
            return go('taxi_to_parking', 'clear of the runway');
          return;
        }
        if (p === 'taxi_to_parking') {
          if (held('parked', s.gsKt < 1, c.parkedDwellMs)) return go('preflight', 'stopped');
          return;
        }
        if (
          p !== 'lined_up' &&
          held(
            'lined-up',
            s.onGround && aligned && s.gsKt < c.takeoffGsKt && s.gsKt < c.taxiGsKt,
            c.takeoffDwellMs,
          )
        )
          return go('lined_up', `lined up on runway ${s.runway?.alignedEnd}`);
        if (p === 'preflight' && held('taxi', s.onGround && s.gsKt > c.taxiGsKt && !aligned, 3000))
          return go('taxi_out', 'taxiing');
        if (
          p === 'lined_up' &&
          held('vacate', s.onGround && !s.runway && s.gsKt > c.taxiGsKt, 3000)
        )
          return go('taxi_out', 'left the runway');
        return;
      }
      case 'takeoff_roll':
        if (airborneCond) {
          emit('airborne', { ...this.lastTakeoff }, `airborne:${s.simMs}`);
          return go('initial_climb', 'airborne');
        }
        if (held('reject', s.onGround && s.gsKt < c.rejectedTakeoffGsKt, c.rejectedTakeoffDwellMs))
          return go(aligned ? 'lined_up' : 'taxi_out', 'rejected takeoff');
        return;
      case 'landing_rollout':
        if (airborneCond) {
          emit('airborne', { ...this.lastTakeoff }, `airborne:${s.simMs}`);
          return go('initial_climb', 'touch and go');
        }
        if (this.lastRunway === null && held('exit', s.onGround && !s.runway, c.runwayExitDwellMs))
          return go('runway_exit', 'left the runway');
        if (held('slow-no-geom', s.onGround && s.gsKt < 20 && !this.hasRunwayGeom(), 10_000))
          return go('runway_exit', 'slowed (no runway geometry)');
        return;
      default:
        break;
    }

    // ---- airborne phases ----
    if (held('landed', s.onGround, c.landedDwellMs)) {
      emit(
        'landed',
        {
          airport: s.runway?.airport ?? null,
          runway: s.runway?.alignedEnd ?? s.runway?.runway ?? null,
        },
        `landed:${s.simMs}`,
      );
      this.approach?.reset();
      return go('landing_rollout', 'on the ground');
    }
    const level = Math.abs(s.vsFpm) < c.levelVsFpm;
    const cruiseAlt = this.ctx.plan?.cruiseAltFt ?? null;
    const atCruise = cruiseAlt !== null && Math.abs(s.altFt - cruiseAlt) < c.levelTolFt;
    const descending = held('descending', s.vsFpm < -c.descentVsFpm, c.descentDwellMs);
    const nearDest = s.distDestNm !== null && s.distDestNm <= c.arrivalDistNm;
    const ap = this.approach;
    const onTransition = ap !== null && ap.next > 0;
    const fafPassed = ap?.passed('FAF') ?? false;

    switch (p) {
      case 'initial_climb':
        if (s.aglFt > c.departureAglFt || (s.distDepNm !== null && s.distDepNm > c.departureDistNm))
          return go('departure', 'above 400 ft AGL or 2 nm from the field');
        return;
      case 'departure':
      case 'enroute_climb':
      case 'cruise':
      case 'descent':
        if (fafPassed) return go('final_approach', 'crossed the FAF');
        if (onTransition && p !== 'departure')
          return go('approach_transition', 'on the approach transition');
        if (p === 'departure') {
          if (s.distDepNm === null || s.distDepNm > c.enrouteDistNm)
            return go('enroute_climb', `more than ${c.enrouteDistNm} nm from departure`);
          return;
        }
        if (nearDest && p !== 'enroute_climb')
          return go('arrival', `within ${c.arrivalDistNm} nm of destination`);
        if (nearDest && p === 'enroute_climb' && level)
          return go('arrival', `within ${c.arrivalDistNm} nm of destination`);
        if ((p === 'enroute_climb' || p === 'cruise') && descending)
          return go('descent', 'descending');
        if (
          p === 'enroute_climb' &&
          held('level', level && (atCruise || cruiseAlt === null), c.levelDwellMs)
        )
          return go('cruise', atCruise ? 'level at cruise altitude' : 'level');
        if (p === 'descent' && !nearDest && held('relevel', level, c.levelDwellMs * 2))
          return go('cruise', 'level');
        return;
      case 'arrival':
        if (fafPassed) return go('final_approach', 'crossed the FAF');
        if (onTransition) return go('approach_transition', 'crossed the first approach fix');
        return;
      case 'approach_transition':
        if (fafPassed) return go('final_approach', 'crossed the FAF');
        return;
      case 'final_approach': {
        const climbing = s.vsFpm > c.missedVsFpm && s.altFt > this.minAltSinceFaf + c.missedClimbFt;
        const pastMap = ap?.passed('MAP') ?? false;
        if (
          held('missed-climb', climbing, c.missedDwellMs) ||
          held('missed-map', pastMap && s.aglFt > 200 && s.vsFpm > 0, 2000)
        ) {
          emit(
            'missed_approach.initiated',
            { reason: pastMap ? 'passed the MAP airborne' : 'climbing on final' },
            `missed:${s.simMs}`,
          );
          ap?.reset();
          this.approachEntry = s.pos;
          return go('missed_approach', 'missed approach');
        }
        return;
      }
      case 'missed_approach':
        if (fafPassed) return go('final_approach', 'crossed the FAF again');
        if (onTransition) return go('approach_transition', 'back on the approach');
        return;
    }
  }

  private hasRunwayGeom(): boolean {
    return [this.ctx.departure, this.ctx.destination, ...this.ctx.others].some(
      (a) => (a?.runways.length ?? 0) > 0,
    );
  }
}
