// Push-to-talk state machine (D-003): any source down = keyed. Sources:
// the X-Plane command (intercom_ptt / contact_atc_ptt) and the in-app key.

export type PttSource = 'xplane' | 'app';
export type PttEdge = 'down' | 'up' | null;

/** A stuck key or button must not stream audio forever. */
export const MAX_TRANSMISSION_MS = 60_000;

export class PttStateMachine {
  private readonly down = new Set<PttSource>();
  private keyedAtMs: number | null = null;

  isKeyed(): boolean {
    return this.keyedAtMs !== null;
  }

  keyedSinceMs(): number | null {
    return this.keyedAtMs;
  }

  set(source: PttSource, active: boolean, nowMs: number): PttEdge {
    const was = this.isKeyed();
    if (active) this.down.add(source);
    else this.down.delete(source);
    const now = this.down.size > 0;
    if (now && !was) {
      this.keyedAtMs = nowMs;
      return 'down';
    }
    if (!now && was) {
      this.keyedAtMs = null;
      return 'up';
    }
    return null;
  }

  /** Forces release after MAX_TRANSMISSION_MS (stuck button). */
  check(nowMs: number): PttEdge {
    if (this.keyedAtMs !== null && nowMs - this.keyedAtMs > MAX_TRANSMISSION_MS) {
      this.down.clear();
      this.keyedAtMs = null;
      return 'up';
    }
    return null;
  }
}
