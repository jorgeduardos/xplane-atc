import type { NormalizedTelemetry } from '../../../shared/telemetry';
import type { RawFrameView, SimSettings, SimStatus } from '../../../shared/ipc';

class AppState {
  telemetry = $state<NormalizedTelemetry | null>(null);
  status = $state<SimStatus | null>(null);
  raw = $state<RawFrameView | null>(null);
  settings = $state<SimSettings | null>(null);
  lastTelemetryAt = $state<number>(0);

  init(): () => void {
    void window.atc.getSettings().then((s) => (this.settings = s));
    const offs = [
      window.atc.onTelemetry((t) => {
        this.telemetry = t;
        this.lastTelemetryAt = performance.now();
      }),
      window.atc.onStatus((s) => (this.status = s)),
      window.atc.onRawFrame((f) => (this.raw = f)),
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
