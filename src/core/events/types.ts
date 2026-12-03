// Flight events (ARCHITECTURE §7). Produced only by deterministic detectors.

export type FlightPhase =
  | 'preflight'
  | 'taxi_out'
  | 'lined_up'
  | 'takeoff_roll'
  | 'initial_climb'
  | 'departure'
  | 'enroute_climb'
  | 'cruise'
  | 'descent'
  | 'arrival'
  | 'approach_transition'
  | 'final_approach'
  | 'missed_approach'
  | 'landing_rollout'
  | 'runway_exit'
  | 'taxi_to_parking';

export const GROUND_PHASES: ReadonlySet<FlightPhase> = new Set([
  'preflight',
  'taxi_out',
  'lined_up',
  'takeoff_roll',
  'landing_rollout',
  'runway_exit',
  'taxi_to_parking',
]);
export const macroOf = (p: FlightPhase): 'GROUND' | 'AIRBORNE' =>
  GROUND_PHASES.has(p) ? 'GROUND' : 'AIRBORNE';

export type EventPriority = 0 | 1 | 2 | 3; // 0 = safety, 3 = info

export type Confidence = 'high' | 'medium' | 'low';

export interface FlightEventPayloads {
  'session.initialized': { inferredPhase: FlightPhase; confidence: Confidence; reason: string };
  'phase.changed': { from: FlightPhase; to: FlightPhase; reason: string };
  'sim.paused': Record<string, never>;
  'sim.resumed': Record<string, never>;
  'telemetry.stale': { airborne: boolean };
  'telemetry.recovered': { staleMs: number };
  'aircraft.moving': { gsKt: number };
  'runway.entered': { airport: string; runway: string };
  'runway.exited': { airport: string; runway: string };
  airborne: { airport: string | null; runway: string | null };
  landed: { airport: string | null; runway: string | null };
  'waypoint.approaching': { index: number; ident: string; distNm: number; etaSec: number | null };
  'waypoint.crossed': { index: number; ident: string };
  'iaf.approaching': { ident: string; distNm: number };
  'approach.fix.crossed': { ident: string; role: ApproachFixRole };
  'faf.crossed': { ident: string; altFt: number };
  'missed_approach.initiated': { reason: string };
  'radio.com.changed': { radio: 'com1' | 'com2'; fromKhz: number | null; toKhz: number | null };
  'xpdr.code.changed': { from: string | null; to: string | null };
  'xpdr.mode.changed': { from: string; to: string };
}
export type FlightEventType = keyof FlightEventPayloads;

export type ApproachFixRole = 'IAF' | 'IF' | 'FACF' | 'FAF' | 'MAP' | 'other';

export interface FlightEvent<T extends FlightEventType = FlightEventType> {
  id: string;
  type: T;
  at: { simMs: number; monoMs: number; epochMs: number };
  priority: EventPriority;
  phase: FlightPhase;
  payload: FlightEventPayloads[T];
  /** Telemetry seq of the frame that produced it (for replay). */
  snapshotRef: number;
  dedupeKey: string;
}

export type AnyFlightEvent = { [K in FlightEventType]: FlightEvent<K> }[FlightEventType];
