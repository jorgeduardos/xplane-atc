import { z } from 'zod';
import { bearingTrueDeg } from '../../geo/geo';
import { Emitter } from '../../util/emitter';
import { FT_PER_M, KT_PER_MPS, angleDiffDeg, normalizeDeg } from '../../../shared/units';
import type { RawKey } from '../datarefs';
import type {
  AdapterDiagnostics,
  CommandEvent,
  RawFrame,
  RawValue,
  SimAdapter,
  SimConnectionState,
  Unsubscribe,
} from '../SimAdapter';

// A deterministic kinematic mock of a light aircraft. It emits RAW values in
// simulator units (meters, m/s, Pa) so the real normalizer is exercised.
// It is a test double: values come from the scenario file, which must cite
// the source of any real-world data it contains.

const SegmentSchema = z.object({
  /** Seconds this segment lasts (simulated time). */
  durationS: z.number().positive(),
  label: z.string().optional(),
  targetHeadingTrueDeg: z.number().optional(),
  /** Steer toward this point (overrides targetHeadingTrueDeg). Cite its source in _sources. */
  directTo: z
    .object({ latDeg: z.number().min(-90).max(90), lonDeg: z.number().min(-180).max(180) })
    .optional(),
  /** Field elevation from this segment on (arrival at another airport). */
  groundElevationFt: z.number().optional(),
  targetAltMslFt: z.number().optional(),
  vsFpm: z.number().positive().optional(),
  targetGsKt: z.number().nonnegative().optional(),
  accelKtPerS: z.number().positive().optional(),
  /** Force onGround; otherwise derived from altitude vs field elevation. */
  onGround: z.boolean().optional(),
  com1Khz: z.number().int().optional(),
  com1StbyKhz: z.number().int().optional(),
  xpdrCode: z.number().int().optional(),
  xpdrMode: z.number().int().min(0).max(7).optional(),
  paused: z.boolean().optional(),
  /** Simulate a telemetry outage (no frames emitted). */
  dropout: z.boolean().optional(),
  pttDown: z.boolean().optional(),
});

export const MockScenarioSchema = z.object({
  name: z.string(),
  _sources: z.record(z.string(), z.string()).optional(),
  aircraft: z.object({ icao: z.string(), tail: z.string(), uiName: z.string() }),
  initial: z.object({
    latDeg: z.number(),
    lonDeg: z.number(),
    altMslFt: z.number(),
    groundElevationFt: z.number(),
    headingTrueDeg: z.number(),
    gsKt: z.number().nonnegative(),
    /** Mock-only parameter (not navdata): east-positive variation. */
    magVarEastDeg: z.number(),
    com1Khz: z.number().int(),
    com1StbyKhz: z.number().int(),
    com2Khz: z.number().int(),
    com2StbyKhz: z.number().int(),
    xpdrCode: z.number().int(),
    xpdrMode: z.number().int(),
    baroInHg: z.number(),
    qnhInHg: z.number(),
    windDirTrueDeg: z.number(),
    windKt: z.number(),
    visSm: z.number(),
    oatC: z.number(),
  }),
  segments: z.array(SegmentSchema).min(1),
  loop: z.boolean().default(false),
});
export type MockScenario = z.infer<typeof MockScenarioSchema>;
type Segment = z.infer<typeof SegmentSchema>;

const EARTH_RADIUS_M = 6_371_008.8;
const STANDARD_RATE_DPS = 3;
const TICK_HZ = 10;

export interface MockSimOptions {
  /** Real-time playback multiplier (tests use manual tick()). */
  speed?: number;
  autoRun?: boolean;
  now?: () => number;
}

export class MockSimAdapter implements SimAdapter {
  readonly id = 'mock' as const;
  private readonly stateEmitter = new Emitter<SimConnectionState>();
  private readonly frameEmitter = new Emitter<RawFrame>();
  private readonly commandEmitter = new Emitter<CommandEvent>();
  private state: SimConnectionState = { kind: 'disconnected' };
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly speed: number;
  private readonly autoRun: boolean;
  private readonly now: () => number;

  // kinematic state
  private lat = 0;
  private lon = 0;
  private altFt = 0;
  private hdg = 0;
  private groundFt = 0;
  private gsKt = 0;
  private vsFpm = 0;
  private roll = 0;
  private simTimeS = 0;
  private segIndex = 0;
  private segElapsedS = 0;
  private com1Khz = 0;
  private com1StbyKhz = 0;
  private xpdrCode = 0;
  private xpdrMode = 0;
  private paused = false;
  private ptt = false;
  private frames = 0;
  private lastFrameMonoMs: number | null = null;
  private finished = false;

  constructor(
    private readonly scenario: MockScenario,
    opts: MockSimOptions = {},
  ) {
    this.speed = opts.speed ?? 1;
    this.autoRun = opts.autoRun ?? true;
    this.now = opts.now ?? (() => performance.now());
    this.reset();
  }

  start(): void {
    this.setState({ kind: 'streaming', simVersion: 'mock', apiVersion: 'mock' });
    if (this.autoRun && !this.timer) {
      this.timer = setInterval(() => this.tick((1 / TICK_HZ) * this.speed), 1000 / TICK_HZ);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.setState({ kind: 'disconnected', reason: 'stopped' });
  }

  onState(cb: (s: SimConnectionState) => void): Unsubscribe {
    cb(this.state);
    return this.stateEmitter.on(cb);
  }
  onFrame(cb: (f: RawFrame) => void): Unsubscribe {
    return this.frameEmitter.on(cb);
  }
  onCommand(cb: (c: CommandEvent) => void): Unsubscribe {
    return this.commandEmitter.on(cb);
  }

  diagnostics(): AdapterDiagnostics {
    return {
      source: this.id,
      state: this.state,
      resolved: [],
      missing: [],
      framesReceived: this.frames,
      lastFrameMonoMs: this.lastFrameMonoMs,
      reconnects: 0,
      lastError: null,
    };
  }

  get currentSegmentLabel(): string | null {
    return this.scenario.segments[this.segIndex]?.label ?? null;
  }
  get isFinished(): boolean {
    return this.finished;
  }

  /** Advance simulated time by dtS seconds and emit a frame (unless in dropout or paused). */
  tick(dtS: number): void {
    if (this.finished) return;
    const seg = this.scenario.segments[this.segIndex];
    if (!seg) return;

    this.applySegmentDiscretes(seg);
    if (!this.paused) {
      this.integrate(seg, dtS);
      this.simTimeS += dtS;
    }
    this.segElapsedS += dtS;
    if (this.segElapsedS >= seg.durationS) this.advanceSegment();

    // X-Plane stops pushing when nothing changes (e.g. paused). Mirror that:
    // emit a frame only when running, plus one frame announcing the pause.
    if (seg.dropout) return;
    if (this.paused && this.frames > 0 && this.lastPausedEmitted) return;
    this.lastPausedEmitted = this.paused;
    this.emitFrame();
  }
  private lastPausedEmitted = false;

  private reset(): void {
    const i = this.scenario.initial;
    this.lat = i.latDeg;
    this.lon = i.lonDeg;
    this.altFt = i.altMslFt;
    this.hdg = i.headingTrueDeg;
    this.groundFt = i.groundElevationFt;
    this.gsKt = i.gsKt;
    this.com1Khz = i.com1Khz;
    this.com1StbyKhz = i.com1StbyKhz;
    this.xpdrCode = i.xpdrCode;
    this.xpdrMode = i.xpdrMode;
    this.segIndex = 0;
    this.segElapsedS = 0;
    this.simTimeS = 0;
    this.finished = false;
  }

  private advanceSegment(): void {
    this.segIndex += 1;
    this.segElapsedS = 0;
    if (this.segIndex >= this.scenario.segments.length) {
      if (this.scenario.loop) this.reset();
      else {
        this.segIndex = this.scenario.segments.length - 1;
        this.finished = true;
      }
    }
  }

  private applySegmentDiscretes(seg: Segment): void {
    if (seg.com1Khz !== undefined) this.com1Khz = seg.com1Khz;
    if (seg.groundElevationFt !== undefined) this.groundFt = seg.groundElevationFt;
    if (seg.com1StbyKhz !== undefined) this.com1StbyKhz = seg.com1StbyKhz;
    if (seg.xpdrCode !== undefined) this.xpdrCode = seg.xpdrCode;
    if (seg.xpdrMode !== undefined) this.xpdrMode = seg.xpdrMode;
    this.paused = seg.paused ?? false;
    const ptt = seg.pttDown ?? false;
    if (ptt !== this.ptt) {
      this.ptt = ptt;
      this.commandEmitter.emit({
        name: 'sim/operation/contact_atc_ptt',
        active: ptt,
        monoMs: this.now(),
      });
    }
  }

  private integrate(seg: Segment, dt: number): void {
    // speed
    if (seg.targetGsKt !== undefined) {
      const accel = seg.accelKtPerS ?? 3;
      const d = seg.targetGsKt - this.gsKt;
      this.gsKt += Math.sign(d) * Math.min(Math.abs(d), accel * dt);
    }
    // heading at standard rate
    const wantHdg = seg.directTo
      ? bearingTrueDeg(
          { lat: this.lat, lon: this.lon },
          { lat: seg.directTo.latDeg, lon: seg.directTo.lonDeg },
        )
      : seg.targetHeadingTrueDeg;
    if (wantHdg !== undefined) {
      const diff = angleDiffDeg(wantHdg, this.hdg);
      const step = Math.sign(diff) * Math.min(Math.abs(diff), STANDARD_RATE_DPS * dt);
      this.hdg = normalizeDeg(this.hdg + step);
      this.roll = Math.abs(diff) > 0.5 ? Math.sign(diff) * Math.min(25, 15 + this.gsKt / 10) : 0;
    } else {
      this.roll = 0;
    }
    // altitude
    if (seg.targetAltMslFt !== undefined) {
      const rate = seg.vsFpm ?? 500;
      const d = seg.targetAltMslFt - this.altFt;
      const stepFt = Math.sign(d) * Math.min(Math.abs(d), (rate / 60) * dt);
      this.altFt += stepFt;
      this.vsFpm = dt > 0 ? (stepFt / dt) * 60 : 0;
    } else {
      this.vsFpm = 0;
    }
    const ground = this.groundFt;
    if (this.altFt < ground) this.altFt = ground;
    // position (spherical, small-step great circle)
    const distM = (this.gsKt / KT_PER_MPS) * dt;
    const δ = distM / EARTH_RADIUS_M;
    const θ = (this.hdg * Math.PI) / 180;
    const φ1 = (this.lat * Math.PI) / 180;
    const λ1 = (this.lon * Math.PI) / 180;
    const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
    const λ2 =
      λ1 +
      Math.atan2(
        Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
        Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2),
      );
    this.lat = (φ2 * 180) / Math.PI;
    this.lon = (λ2 * 180) / Math.PI;
  }

  private emitFrame(): void {
    const i = this.scenario.initial;
    const seg = this.scenario.segments[this.segIndex];
    const ground = this.groundFt;
    const onGround = seg?.onGround ?? this.altFt - ground < 1;
    const elevationM = this.altFt / FT_PER_M;
    const values: Partial<Record<RawKey, RawValue>> = {
      lat: this.lat,
      lon: this.lon,
      elevationM,
      aglM: (this.altFt - ground) / FT_PER_M,
      altIndicatedFt: this.altFt + (i.baroInHg - i.qnhInHg) * 1000,
      altPressureFt: this.altFt + (29.92 - i.qnhInHg) * 1000,
      vsFpm: this.vsFpm,
      headingTrue: this.hdg,
      headingMag: normalizeDeg(this.hdg - i.magVarEastDeg),
      trackTrue: this.hdg,
      magVar: -i.magVarEastDeg, // sim convention: negative = east
      gsMps: this.gsKt / KT_PER_MPS,
      iasKt: this.gsKt,
      tasMps: this.gsKt / KT_PER_MPS,
      onGroundAny: onGround ? 1 : 0,
      paused: this.paused ? 1 : 0,
      // Accelerated playback is reported like X-Plane time acceleration, so sim-time logic stays correct.
      simSpeed: this.paused ? 0 : this.speed,
      zuluSec: 54_000 + this.simTimeS,
      localDateDays: 335,
      groundSpeedMult: 1,
      pitch: this.vsFpm > 100 ? 7 : this.vsFpm < -100 ? -3 : 0,
      roll: this.roll,
      slip: 0,
      gearDeploy: [1, 1, 1],
      enginesRunning: [1, 0, 0, 0],
      numEngines: 1,
      com1Khz: this.com1Khz,
      com1StbyKhz: this.com1StbyKhz,
      com2Khz: i.com2Khz,
      com2StbyKhz: i.com2StbyKhz,
      com1Power: 1,
      com2Power: 1,
      audioComSel: 6,
      xpdrCode: this.xpdrCode,
      xpdrMode: this.xpdrMode,
      baroInHg: i.baroInHg,
      acfIcao: this.scenario.aircraft.icao,
      acfTail: this.scenario.aircraft.tail,
      acfUiName: this.scenario.aircraft.uiName,
      hsiSource: 2,
      windDirTrue: i.windDirTrueDeg,
      windMps: i.windKt / KT_PER_MPS,
      sfcWindDirTrue: [i.windDirTrueDeg],
      sfcWindKt: [i.windKt],
      visSm: i.visSm,
      oatC: i.oatC,
      qnhPa: i.qnhInHg * 3386.389,
    };
    const monoMs = this.now();
    this.frames += 1;
    this.lastFrameMonoMs = monoMs;
    this.frameEmitter.emit({ monoMs, epochMs: Date.now(), values });
  }

  private setState(s: SimConnectionState): void {
    this.state = s;
    this.stateEmitter.emit(s);
  }
}
