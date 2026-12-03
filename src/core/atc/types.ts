import type { FlightPhase } from '../events/types';
import type { FlightPlan } from '../flightplan/types';
import type { FlightSnapshot } from '../flightstate/FlightStateEngine';
import type { NavDataRepository } from '../navdata/repository';
import type { NormalizedTelemetry } from '../../shared/telemetry';
export type { ActiveAssignments } from './view';

// ATC engine types (ATC_ENGINE §1, Phase 4 subset). The engine is the only
// owner of what ATC has assigned; the model reaches it only through tools.

/** Typed value inside a clearance. The renderer turns slots into speech. */
export type Slot =
  | { kind: 'altitude'; ft: number }
  | { kind: 'squawk'; code: string }
  | { kind: 'frequency'; khz: number; facility: string }
  | { kind: 'fix'; ident: string }
  | { kind: 'airport'; icao: string; spoken: string };

export type ClearanceKind = 'ifr_clearance' | 'altitude' | 'direct';

export type ClearanceStatus =
  'transmitted' | 'read_back_ok' | 'read_back_incorrect' | 'superseded' | 'cancelled';

/** Readback slots the model extracts from what the pilot said (OPENAI_INTEGRATION §5). */
export interface ReadbackSlots {
  altitudeFt: number | null;
  squawk: string | null;
  frequencyKhz: number | null;
  fix: string | null;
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
  name: string;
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
}

/** Engine-authored transmission for the AiSession scheduler. */
export interface AtcTaskDraft {
  reason: string;
  facilityKey: string;
  facilityName: string;
  say: string;
  expiresAtMs: number;
  expectReadback: boolean;
}

export type IssueOutcome =
  | { ok: true; clearance: Clearance; reissued: boolean }
  | { ok: false; code: 'rejected'; reasons: string[] };
