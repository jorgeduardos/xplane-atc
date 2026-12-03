import { describe, expect, it } from 'vitest';
import { EventBus } from '../../../src/core/events/EventBus';
import type { AnyFlightEvent } from '../../../src/core/events/types';
import { FlightStateEngine } from '../../../src/core/flightstate/FlightStateEngine';
import { generateFlight, type GenSegment } from '../../helpers/flightGen';
import { CONTEXT, QQFAF, QQIAF, QQIF, QQMID, RW27 } from './synthetic-world';

const RAMP = { lat: -29.995, lon: -19.995 };
const RWY27_START = { lat: -30, lon: -19.9905 };

const FULL_FLIGHT: GenSegment[] = [
  { durationS: 20, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 180 },
  { to: RWY27_START, gsKt: 10, altFt: 100, onGround: true, xpdrMode: 'alt' },
  { durationS: 10, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 270 },
  { to: { lat: -30, lon: -20.0085 }, gsKt: 60, altFt: 100, onGround: true },
  { to: { lat: -30, lon: -20.03 }, gsKt: 70, altFt: 600 },
  { to: { lat: -30, lon: -20.25 }, gsKt: 100, altFt: 3000, com1Khz: 125000 },
  { to: QQMID, gsKt: 100, altFt: 3000 },
  { to: QQIAF, gsKt: 100, altFt: 3000 },
  { to: QQIF, gsKt: 90, altFt: 2500 },
  { to: QQFAF, gsKt: 80, altFt: 1600 },
  { to: RW27, gsKt: 70, altFt: 150 },
  { to: { lat: -30, lon: -21.215 }, gsKt: 40, altFt: 100, onGround: true },
  { to: { lat: -29.997, lon: -21.215 }, gsKt: 10, altFt: 100, onGround: true },
  { durationS: 40, gsKt: 0, altFt: 100, onGround: true },
];

function run(
  segments: GenSegment[],
  start = { pos: RAMP, altFt: 100, headingTrueDeg: 180 },
  ctx = CONTEXT,
) {
  const engine = new FlightStateEngine();
  engine.setContext(ctx);
  const bus = new EventBus();
  const events: AnyFlightEvent[] = [];
  for (const t of generateFlight({ ...start, groundElevFt: 100, com1Khz: 118000 }, segments)) {
    events.push(...bus.publish(engine.tick(t)));
  }
  return { engine, events };
}

const summary = (e: AnyFlightEvent): string => {
  switch (e.type) {
    case 'phase.changed':
      return `phase ${e.payload.to}`;
    case 'session.initialized':
      return `init ${e.payload.inferredPhase}`;
    case 'runway.entered':
    case 'runway.exited':
      return `${e.type} ${e.payload.airport} ${e.payload.runway}`;
    case 'airborne':
    case 'landed':
      return `${e.type} ${e.payload.airport} ${e.payload.runway}`;
    case 'waypoint.crossed':
    case 'waypoint.approaching':
    case 'iaf.approaching':
    case 'faf.crossed':
      return `${e.type} ${e.payload.ident}`;
    case 'approach.fix.crossed':
      return `fix ${e.payload.ident} ${e.payload.role}`;
    case 'radio.com.changed':
      return `com ${e.payload.radio} ${e.payload.toKhz}`;
    case 'xpdr.mode.changed':
      return `xpdr ${e.payload.to}`;
    default:
      return e.type;
  }
};

describe('FlightStateEngine golden flight (synthetic ZZAA → ZZBB, RNAV 27)', () => {
  it('produces the expected event sequence', () => {
    const { events } = run(FULL_FLIGHT);
    expect(events.map(summary)).toEqual([
      'init preflight',
      'aircraft.moving',
      'xpdr alt',
      'phase taxi_out',
      'runway.entered ZZAA 09/27',
      'phase lined_up',
      'phase takeoff_roll',
      'airborne ZZAA 27',
      'phase initial_climb',
      'phase departure',
      'com com1 125000',
      'phase enroute_climb',
      'phase cruise',
      'waypoint.approaching QQMID',
      'waypoint.crossed QQMID',
      'phase arrival',
      'iaf.approaching QQIAF',
      'fix QQIAF IAF',
      'phase approach_transition',
      'fix QQIF IF',
      'faf.crossed QQFAF',
      'fix QQFAF FAF',
      'phase final_approach',
      'runway.entered ZZBB 09/27',
      'landed ZZBB 27',
      'phase landing_rollout',
      'runway.exited ZZBB 09/27',
      'phase runway_exit',
      'phase taxi_to_parking',
      'phase preflight',
    ]);
  });

  it('is deterministic', () => {
    const a = run(FULL_FLIGHT).events;
    const b = run(FULL_FLIGHT).events;
    expect(b).toEqual(a);
  });

  it('timestamps events in sim time and tags them with the phase', () => {
    const { events } = run(FULL_FLIGHT);
    const faf = events.find((e) => e.type === 'faf.crossed')!;
    expect(faf.phase).toBe('approach_transition');
    expect(faf.payload).toMatchObject({ ident: 'QQFAF' });
    for (let i = 1; i < events.length; i++)
      expect(events[i]!.at.simMs).toBeGreaterThanOrEqual(events[i - 1]!.at.simMs);
  });
});

describe('FlightStateEngine gates and edge cases', () => {
  it('freezes on stale telemetry and pauses', () => {
    const { events, engine } = run([
      { durationS: 5, gsKt: 0, altFt: 100, onGround: true },
      { durationS: 5, gsKt: 0, altFt: 100, onGround: true, stale: true },
      { durationS: 3, gsKt: 0, altFt: 100, onGround: true, paused: true },
      { durationS: 2, gsKt: 0, altFt: 100, onGround: true },
    ]);
    expect(events.map((e) => e.type)).toEqual([
      'session.initialized',
      'telemetry.stale',
      'telemetry.recovered',
      'sim.paused',
      'sim.resumed',
    ]);
    // stale and paused time doesn't count: 5 s + 2 s (+ one frame of gap)
    expect(engine.snapshot()!.simMs).toBeLessThan(8000);
  });

  it('debounces frequency knob spinning', () => {
    const segs: GenSegment[] = [{ durationS: 3, gsKt: 0, altFt: 100, onGround: true }];
    for (const k of [118025, 118050, 118075, 118100])
      segs.push({ durationS: 0.4, gsKt: 0, altFt: 100, onGround: true, com1Khz: k });
    segs.push({ durationS: 3, gsKt: 0, altFt: 100, onGround: true });
    const { events } = run(segs);
    const com = events.filter((e) => e.type === 'radio.com.changed');
    expect(com.map((e) => e.payload)).toEqual([{ radio: 'com1', fromKhz: 118000, toKhz: 118100 }]);
  });

  it('detects a rejected takeoff', () => {
    const { events } = run(
      [
        { durationS: 5, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 270 },
        { to: { lat: -30, lon: -19.998 }, gsKt: 45, altFt: 100, onGround: true },
        { to: { lat: -30, lon: -19.9985 }, gsKt: 8, altFt: 100, onGround: true },
        { durationS: 8, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 270 },
      ],
      { pos: RWY27_START, altFt: 100, headingTrueDeg: 270 },
    );
    const phases = events
      .filter((e) => e.type === 'phase.changed')
      .map((e) => e.type === 'phase.changed' && e.payload);
    expect(phases).toEqual([
      { from: 'lined_up', to: 'takeoff_roll', reason: 'accelerating on runway 27' },
      { from: 'takeoff_roll', to: 'lined_up', reason: 'rejected takeoff' },
    ]);
  });

  it('initializes mid-flight on final and detects a missed approach', () => {
    const midFinal = { lat: -30, lon: -21.15 };
    const { events } = run(
      [
        { to: { lat: -30, lon: -21.18 }, gsKt: 70, altFt: 500 },
        { to: { lat: -30, lon: -21.25 }, gsKt: 80, altFt: 1500 },
      ],
      { pos: midFinal, altFt: 1000, headingTrueDeg: 270 },
    );
    expect(events.map(summary)).toEqual([
      'init final_approach',
      'missed_approach.initiated',
      'phase missed_approach',
    ]);
    expect(events.some((e) => e.type === 'missed_approach.initiated')).toBe(true);
  });

  it('initializes airborne without a plan as cruise with low confidence', () => {
    const { events } = run(
      [{ to: { lat: -31, lon: -25 }, gsKt: 100, altFt: 5000 }],
      { pos: { lat: -31, lon: -24.9 }, altFt: 5000, headingTrueDeg: 270 },
      { plan: null, departure: null, destination: null, others: [], approach: null, issues: [] },
    );
    expect(events[0]).toMatchObject({
      type: 'session.initialized',
      payload: { inferredPhase: 'cruise', confidence: 'low' },
    });
  });

  it('lifting off before the takeoff dwell is not "leaving the runway" (regression)', () => {
    const { events } = run(
      [
        { durationS: 3, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 270 },
        { to: { lat: -30, lon: -20.02 }, gsKt: 70, altFt: 400 },
      ],
      { pos: RWY27_START, altFt: 100, headingTrueDeg: 270 },
    );
    const phases = events.flatMap((e) => (e.type === 'phase.changed' ? [e.payload.to] : []));
    expect(phases).toEqual(['initial_climb']); // never taxi_out
  });

  it('initializes lined up on a runway', () => {
    const { events } = run(
      [{ durationS: 3, gsKt: 0, altFt: 100, onGround: true, headingTrueDeg: 270 }],
      {
        pos: RWY27_START,
        altFt: 100,
        headingTrueDeg: 270,
      },
    );
    expect(events.find((e) => e.type === 'session.initialized')).toMatchObject({
      payload: { inferredPhase: 'lined_up', confidence: 'high' },
    });
  });
});

describe('EventBus', () => {
  it('drops duplicates within the cooldown and orders by priority', () => {
    const bus = new EventBus({ defaultCooldownMs: 1000 });
    const mk = (
      type: AnyFlightEvent['type'],
      priority: 0 | 1 | 2 | 3,
      simMs: number,
      key: string,
    ) =>
      ({
        id: key,
        type,
        priority,
        at: { simMs, monoMs: simMs, epochMs: simMs },
        phase: 'cruise',
        payload: {},
        snapshotRef: 0,
        dedupeKey: key,
      }) as unknown as AnyFlightEvent;
    const out = bus.publish([
      mk('sim.paused', 3, 0, 'a'),
      mk('telemetry.stale', 1, 0, 'b'),
      mk('sim.paused', 3, 0, 'a'),
    ]);
    expect(out.map((e) => e.dedupeKey)).toEqual(['b', 'a']);
    expect(bus.publish([mk('sim.paused', 3, 500, 'a')])).toEqual([]);
    expect(bus.publish([mk('sim.paused', 3, 1500, 'a')])).toHaveLength(1);
    expect(bus.recent()).toHaveLength(3);
  });
});
