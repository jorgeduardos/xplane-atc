import type { FlightPhase } from '../events/types';
import type { FlightPlan } from '../flightplan/types';
import type { FlightSnapshot } from '../flightstate/FlightStateEngine';
import type { NavDataRepository } from '../navdata/repository';
import type { NormalizedTelemetry } from '../../shared/telemetry';
import type { Metar } from '../weather/metar';
import type { MvaIndex } from '../mva/MvaIndex';
export type { ActiveAssignments } from './view';

// ATC engine types (ATC_ENGINE §1, Phase 4 subset). The engine is the only
// owner of what ATC has assigned; the model reaches it only through tools.

/** Typed value inside a clearance. The renderer turns slots into speech. */
export type Slot =
  | { kind: 'altitude'; ft: number }
  | { kind: 'squawk'; code: string }
  | { kind: 'frequency'; khz: number; facility: string }
  | { kind: 'fix'; ident: string }
  | { kind: 'airport'; icao: string; spoken: string }
  | { kind: 'runway'; airport: string; ident: string }
  /** Facility the pilot must contact, with the spoken name. */
  | { kind: 'contact'; facilityKey: string; spoken: string }
  /** CIFP approach at an airport; `name` as cifp.approachName() gives it. */
  | { kind: 'approach'; airport: string; ident: string; name: string }
  /** Magnetic heading, 1..360 in 5° steps; `turn` null = "fly heading". */
  | { kind: 'heading'; deg: number; turn: 'left' | 'right' | null };

export type ClearanceKind =
  | 'ifr_clearance'
  | 'altitude'
  | 'direct'
  | 'frequency'
  | 'takeoff'
  | 'landing'
  | 'approach'
  | 'missed_approach'
  /** Radar vector (heading, maybe altitude), D-025. */
  | 'heading';

export type ClearanceStatus =
  | 'transmitted'
  | 'read_back_ok'
  | 'read_back_incorrect'
  /** Frequency change: the pilot checked in with the new facility. */
  | 'complied'
  | 'superseded'
  | 'cancelled';

/** Readback slots the model extracts from what the pilot said (OPENAI_INTEGRATION §5). */
export interface ReadbackSlots {
  altitudeFt: number | null;
  squawk: string | null;
  frequencyKhz: number | null;
  fix: string | null;
  runway: string | null;
  /** Approach as the pilot said it ("RNAV 14"); matched by wordsMatchApproach. */
  approach?: string | null;
  /** Heading the pilot read back, degrees magnetic. */
  headingDeg?: number | null;
}

export type ReadbackResult =
  | { kind: 'correct' }
  | {
      kind: 'incorrect';
      wrong: { slot: string; heard: string; expected: string }[];
      missing: string[];
    };

export interface IssuedBy {
  facilityKey: string;
  /** Name as navdata gives it ("HOUSTON", "HOOKS TWR"). */
  name: string;
  /** atc.dat role or apt.dat frequency kind; absent in older callers/tests. */
  role?: string;
  airport?: string | null;
}

export interface Clearance {
  id: string;
  kind: ClearanceKind;
  issuedBy: IssuedBy;
  issuedAtMs: number;
  /** Named slots; `required` lists the ones the pilot must read back. */
  slots: Record<string, Slot>;
  required: string[];
  /** Canonical spoken text, rendered by the engine. */
  say: string;
  status: ClearanceStatus;
  readbacks: { atMs: number; result: ReadbackResult; transcript: string | null }[];
  /** Validation notes that did not block (e.g. data the engine could not check). */
  notes: string[];
}

/** Inputs the engine reads. Telemetry must already be aged (agedTelemetry). */
export interface AtcWorld {
  nowMs(): number;
  telemetry(): NormalizedTelemetry | null;
  flight(): { phase: FlightPhase | null; snapshot: FlightSnapshot | null };
  plan(): FlightPlan | null;
  nav(): NavDataRepository | null;
  /** Facility answering on the pilot's transmit frequency, or null. */
  owner(): IssuedBy | null;
  /** Facility that would answer on `khz` near a point (same rule as owner()). */
  ownerOf(khz: number, near: { lat: number; lon: number }): IssuedBy | null;
  /** Imported FAA MVA charts (D-024); null or empty = no vectors. */
  mva?: () => MvaIndex | null;
  /** Latest METAR for an airport from a recent X-Plane real-weather file, or null. */
  metar?: (icao: string) => Metar | null;
}

/** Engine-authored transmission for the AiSession scheduler. */
export interface AtcTaskDraft {
  reason: string;
  facilityKey: string;
  facilityName: string;
  say: string;
  expiresAtMs: number;
  expectReadback: boolean;
  /** Clearance this transmission delivers: its readback timer starts on delivery, and it is cancelled if never said. */
  clearanceId?: string;
  /** Engine trigger to re-arm when the transmission is never said (e.g. "handoff:arrival"). */
  retryKey?: string;
}

export type IssueOutcome =
  | { ok: true; clearance: Clearance; reissued: boolean }
  /** `say`: engine-rendered words for the pilot (e.g. "no flight plan on file"); absent = plain "unable". */
  | { ok: false; code: 'rejected'; reasons: string[]; say?: string };
