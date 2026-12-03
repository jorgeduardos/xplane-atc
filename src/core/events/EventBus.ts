import { Emitter } from '../util/emitter';
import type { AnyFlightEvent } from './types';

export interface EventBusOptions {
  /** Same dedupeKey within this sim-time window is dropped. */
  defaultCooldownMs?: number;
  cooldownMs?: Partial<Record<AnyFlightEvent['type'], number>>;
  historySize?: number;
}

/**
 * Orders each tick's candidates by priority, drops duplicates within a
 * cooldown (sim time) and fans out to subscribers. Keeps a short history.
 */
export class EventBus {
  private readonly emitter = new Emitter<AnyFlightEvent>();
  private readonly lastByKey = new Map<string, number>();
  private readonly history: AnyFlightEvent[] = [];
  private readonly defaultCooldownMs: number;
  private readonly cooldownMs: EventBusOptions['cooldownMs'];
  private readonly historySize: number;

  constructor(opts: EventBusOptions = {}) {
    this.defaultCooldownMs = opts.defaultCooldownMs ?? 1000;
    this.cooldownMs = opts.cooldownMs ?? {};
    this.historySize = opts.historySize ?? 500;
  }

  subscribe(cb: (e: AnyFlightEvent) => void): () => void {
    return this.emitter.on(cb);
  }

  /** Publish one tick's candidates. Returns what was actually emitted. */
  publish(candidates: AnyFlightEvent[]): AnyFlightEvent[] {
    const out: AnyFlightEvent[] = [];
    const sorted = [...candidates].sort((a, b) => a.priority - b.priority);
    for (const e of sorted) {
      const cd = this.cooldownMs?.[e.type] ?? this.defaultCooldownMs;
      const last = this.lastByKey.get(e.dedupeKey);
      if (last !== undefined && e.at.simMs - last < cd) continue;
      this.lastByKey.set(e.dedupeKey, e.at.simMs);
      this.history.push(e);
      if (this.history.length > this.historySize) this.history.shift();
      out.push(e);
      this.emitter.emit(e);
    }
    return out;
  }

  recent(): AnyFlightEvent[] {
    return [...this.history];
  }

  reset(): void {
    this.lastByKey.clear();
    this.history.length = 0;
  }
}
