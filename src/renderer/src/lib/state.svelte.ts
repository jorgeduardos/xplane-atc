import type { NormalizedTelemetry } from '../../../shared/telemetry';
import type {
  AnyFlightEvent,
  FlightStateView,
  NavDataStatus,
  RawFrameView,
  SimSettings,
  SimStatus,
} from '../../../shared/ipc';

class AppState {
  telemetry = $state<NormalizedTelemetry | null>(null);
  status = $state<SimStatus | null>(null);
  raw = $state<RawFrameView | null>(null);
  settings = $state<SimSettings | null>(null);
  lastTelemetryAt = $state<number>(0);
  navdata = $state<NavDataStatus | null>(null);
  flight = $state<FlightStateView | null>(null);
  /** Most recent first, capped. */
  events = $state<AnyFlightEvent[]>([]);

  init(): () => void {
    void window.atc.getSettings().then((s) => (this.settings = s));
    void window.atc.getNavDataStatus().then((s) => (this.navdata = s));
    void window.atc.getFlightState().then((r) => {
      this.flight = r.view;
      this.events = [...r.recent].reverse().slice(0, 200);
    });
    const offs = [
      window.atc.onTelemetry((t) => {
        this.telemetry = t;
        this.lastTelemetryAt = performance.now();
      }),
      window.atc.onStatus((s) => {
        this.status = s;
      }),
      window.atc.onRawFrame((f) => {
        this.raw = f;
      }),
      // Callbacks must return nothing: contextBridge clones return values (Svelte proxies can't be).
      window.atc.onFlightState((v) => {
        this.flight = v;
      }),
      window.atc.onFlightEvent((e) => {
        this.events = [e, ...this.events].slice(0, 200);
      }),
      window.atc.onNavDataStatus((s) => {
        this.navdata = s;
        if (s.root && this.settings) this.settings = { ...this.settings, xplaneRoot: s.root };
      }),
    ];
    return () => offs.forEach((off) => off());
  }

  async update(patch: Partial<SimSettings>): Promise<void> {
    this.settings = await window.atc.updateSettings(patch);
    if (patch.source !== undefined) {
      this.telemetry = null;
      this.raw = null;
    }
  }
}

export const app = new AppState();
