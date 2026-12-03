import { EventBus } from '../core/events/EventBus';
import type { AnyFlightEvent } from '../core/events/types';
import {
  airportGeom,
  buildFlightContext,
  FlightStateEngine,
  type FlightContext,
} from '../core/flightstate';
import type { FlightPlan } from '../core/flightplan/types';
import { Emitter } from '../core/util/emitter';
import type { FlightStateView } from '../shared/ipc';
import type { NormalizedTelemetry } from '../shared/telemetry';
import type { NavDataManager } from './navdata';
import { mapPlanFeatures } from '../core/map/features';
import type { MapPlanFeatures } from '../shared/geojson';

const NEARBY_REFRESH_MS = 30_000;
const NEARBY_RADIUS_NM = 15;

/**
 * Runs the deterministic flight-state engine on live telemetry in main.
 * Context (plan geometry, nearby runways) comes from navdata; the engine
 * itself never touches navdata or the clock.
 */
export class FlightStateService {
  readonly events = new Emitter<AnyFlightEvent>();
  readonly view = new Emitter<FlightStateView>();
  readonly mapPlan = new Emitter<MapPlanFeatures>();
  private engine = new FlightStateEngine();
  private readonly bus = new EventBus({
    cooldownMs: { 'runway.entered': 30_000, 'runway.exited': 30_000, 'aircraft.moving': 60_000 },
  });
  private ctx: FlightContext = buildEmpty();
  private plan: FlightPlan | null = null;
  private lastNearbyAt = -Infinity;
  private lastViewAt = -Infinity;

  constructor(private readonly navdata: NavDataManager) {
    this.bus.subscribe((e) => this.events.emit(e));
  }

  /** Rebuild context for a new plan or after navdata (re)loads. Restarts phase inference. */
  setPlan(plan: FlightPlan | null): void {
    this.plan = plan;
    this.rebuild(true);
  }

  navdataChanged(): void {
    this.rebuild(true);
  }

  /** Telemetry source switched (new flight): forget the inferred phase. */
  resetSession(): void {
    this.rebuild(true);
  }

  planFeatures(): MapPlanFeatures {
    return mapPlanFeatures(this.ctx);
  }

  recent(): AnyFlightEvent[] {
    return this.bus.recent();
  }

  onTelemetry(t: NormalizedTelemetry): void {
    if (!t.quality.stale && t.t.monoMs - this.lastNearbyAt > NEARBY_REFRESH_MS) {
      this.lastNearbyAt = t.t.monoMs;
      this.refreshNearby(t);
    }
    this.bus.publish(this.engine.tick(t));
    if (t.t.monoMs - this.lastViewAt >= 500) {
      this.lastViewAt = t.t.monoMs;
      this.view.emit(this.currentView());
    }
  }

  /** Phase and snapshot for AI context and tools (read-only). */
  aiView(): {
    phase: ReturnType<FlightStateEngine['currentPhase']>;
    snapshot: ReturnType<FlightStateEngine['snapshot']>;
  } {
    return { phase: this.engine.currentPhase(), snapshot: this.engine.snapshot() };
  }

  currentView(): FlightStateView {
    const s = this.engine.snapshot();
    return {
      phase: this.engine.currentPhase(),
      nextWaypoint: s?.nextWaypoint ?? null,
      nextApproachFix: s?.nextApproachFix ?? null,
      distDestNm: s?.distDestNm ?? null,
      runway: s?.runway ? `${s.runway.airport} ${s.runway.runway}` : null,
      approach: this.ctx.approach
        ? `${this.ctx.approach.ident}${this.ctx.approach.transition ? ` via ${this.ctx.approach.transition}` : ''}`
        : null,
      contextIssues: this.ctx.issues,
    };
  }

  private rebuild(resetEngine: boolean): void {
    const repo = this.navdata.repository();
    this.ctx = repo
      ? buildFlightContext(repo, this.plan)
      : {
          ...buildEmpty(),
          plan: this.plan,
          issues: this.plan ? ['Navigation data is not ready'] : [],
        };
    if (resetEngine) {
      this.engine = new FlightStateEngine();
      this.bus.reset();
    }
    this.engine.setContext(this.ctx);
    this.lastNearbyAt = -Infinity;
    this.view.emit(this.currentView());
    this.mapPlan.emit(this.planFeatures());
  }

  private refreshNearby(t: NormalizedTelemetry): void {
    const repo = this.navdata.repository();
    if (!repo) return;
    const skip = new Set([this.ctx.departure?.icao, this.ctx.destination?.icao]);
    const others = repo
      .airportsNear({ lat: t.position.latDeg, lon: t.position.lonDeg }, NEARBY_RADIUS_NM, 12)
      .filter((a) => !skip.has(a.icao))
      .flatMap((a) => {
        const d = repo.airport(a.icao);
        return d ? [airportGeom(d)] : [];
      });
    this.ctx = { ...this.ctx, others };
    this.engine.updateOthers(others);
  }
}

function buildEmpty(): FlightContext {
  return { plan: null, departure: null, destination: null, others: [], approach: null, issues: [] };
}
