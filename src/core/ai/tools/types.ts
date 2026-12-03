import type { z } from 'zod';
import type { FlightPhase } from '../../events/types';
import type { FlightPlan } from '../../flightplan/types';
import type { FlightSnapshot } from '../../flightstate/FlightStateEngine';
import type { NavDataRepository } from '../../navdata/repository';
import type { NormalizedTelemetry } from '../../../shared/telemetry';

export type DataSource = 'simulator' | 'navdata' | 'flight_plan' | 'flight_state' | 'engine';

export type UnavailableReason =
  'not_in_navdata' | 'sim_not_providing' | 'stale' | 'unknown_identifier';

/** Envelope for every tool result (ARCHITECTURE §8). */
export interface ToolResult<T = unknown> {
  ok: boolean;
  data?: T;
  unavailable?: { field: string; reason: UnavailableReason }[];
  error?: { code: string; message: string };
  meta: { at: string; sources: DataSource[]; navCycle?: string; units: Record<string, string> };
}

/** Read-only access to core services. Tools never write through this. */
export interface ToolContext {
  nowMs(): number;
  telemetry(): NormalizedTelemetry | null;
  flight(): { phase: FlightPhase | null; snapshot: FlightSnapshot | null };
  plan(): FlightPlan | null;
  nav(): NavDataRepository | null;
}

export type ToolClass = 'read' | 'mutation';

export interface ToolSpec<A extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  class: ToolClass;
  args: A;
  run(args: z.infer<A>, ctx: ToolContext): ToolResult;
}

/** Shape sent in `session.tools` (verified, OPENAI_INTEGRATION §13). */
export interface ToolDefinition {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
