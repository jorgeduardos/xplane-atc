import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  buildFlightPlan,
  describeIssue,
  fmsToPlan,
  FlightPlanRequestSchema,
  FlightPlanSchema,
  parseFms,
  routeLookup,
  writeFms,
  type BuildIssue,
  type FlightPlanRequest,
} from '../core/flightplan';
import type { FlightPlanState } from '../shared/ipc';
import type { NavDataManager } from './navdata';
import { Emitter } from '../core/util/emitter';
import type { FlightPlan } from '../core/flightplan/types';

const StoredSchema = z.object({
  request: FlightPlanRequestSchema.nullable(),
  plan: FlightPlanSchema.nullable(),
});

function issueText(i: BuildIssue): string {
  switch (i.kind) {
    case 'unknown_procedure':
      return i.choices?.length
        ? `${i.procedure}: no such approach at ${i.airport}. Published: ${i.choices.join(', ')}`
        : `${i.procedure}: no such procedure at ${i.airport} in the installed navdata`;
    case 'ambiguous_procedure':
      return `${i.procedure} matches several approaches at ${i.airport}: ${i.matches.join(', ')}. Enter one of the idents.`;
    case 'unknown_transition':
      return `${i.transition}: not a transition of ${i.procedure}`;
    case 'unknown_runway':
      return `Runway ${i.runway} not found at ${i.airport}`;
    default:
      return describeIssue(i);
  }
}

/** Active flight plan, persisted in userData. All building goes through navdata. */
export class FlightPlanStore {
  /** Fires when the active plan changes. */
  readonly changed = new Emitter<FlightPlan | null>();
  private state: FlightPlanState = { request: null, plan: null, issues: [], warnings: [] };

  constructor(
    private readonly path: string,
    private readonly navdata: NavDataManager,
  ) {
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
      const parsed = StoredSchema.safeParse(raw);
      if (parsed.success) this.state = { ...parsed.data, issues: [], warnings: [] };
    } catch {
      /* none saved yet */
    }
  }

  get(): FlightPlanState {
    return structuredClone(this.state);
  }

  build(
    input: unknown,
    warnings: string[] = [],
    draft: FlightPlanRequest | null = null,
  ): FlightPlanState {
    const req = FlightPlanRequestSchema.safeParse(input);
    if (!req.success) {
      // Keep the caller's typed draft (e.g. a .fms import) so the form can show it; nothing is saved.
      return {
        request: draft ?? this.state.request,
        plan: this.state.plan,
        issues: req.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`),
        warnings,
      };
    }
    const repo = this.navdata.repository();
    if (!repo)
      return { ...this.get(), request: req.data, issues: ['Navigation data is not ready'] };
    const lookup = routeLookup(repo);
    const r = buildFlightPlan(lookup, lookup, req.data, repo.navCycle());
    const issues = r.issues.map(issueText);
    if (!r.plan) return { request: req.data, plan: this.state.plan, issues, warnings };
    this.state = { request: req.data, plan: r.plan, issues, warnings };
    this.save();
    this.changed.emit(r.plan);
    return this.get();
  }

  /** Import a .fms file; callsign/aircraft/altitude come from the current request (not in .fms). */
  importFms(path: string, defaults: FlightPlanRequest): FlightPlanState {
    if (statSync(path).size > 256 * 1024)
      return { ...this.get(), issues: ['File too large for a flight plan'] };
    const parsed = parseFms(readFileSync(path, 'utf8'));
    if (!parsed.file) return { ...this.get(), issues: parsed.errors, warnings: parsed.warnings };
    const repo = this.navdata.repository();
    const imp = fmsToPlan(parsed.file, repo ? routeLookup(repo) : null);
    const req: FlightPlanRequest = {
      ...defaults,
      departure: imp.plan.departure,
      departureRunway: imp.plan.departureRunway,
      sid: imp.plan.sid,
      destination: imp.plan.destination,
      arrivalRunway: imp.plan.arrivalRunway,
      star: imp.plan.star,
      approach: imp.plan.approach,
      routeText: imp.plan.routeText,
    };
    const fileCycle = imp.plan.cycle && repo?.navCycle() && imp.plan.cycle !== repo.navCycle();
    const warnings = [
      ...parsed.warnings,
      ...imp.warnings,
      ...(fileCycle
        ? [`File was made with AIRAC ${imp.plan.cycle}; installed data is ${repo?.navCycle()}`]
        : []),
    ];
    return this.build(req, warnings, req);
  }

  fms(): string | null {
    return this.state.plan ? writeFms(this.state.plan) : null;
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ request: this.state.request, plan: this.state.plan }, null, 2),
    );
    renameSync(tmp, this.path);
  }
}

/** Empty form: intentionally fails validation until the pilot fills it in. */
export const DEFAULT_REQUEST: FlightPlanRequest = {
  callsign: '',
  aircraftIcao: '',
  flightRules: 'IFR',
  departure: '',
  departureRunway: null,
  sid: null,
  destination: '',
  arrivalRunway: null,
  star: null,
  approach: null,
  alternate: null,
  cruiseAltFt: 3000,
  cruiseTasKt: null,
  routeText: '',
  remarks: '',
};
