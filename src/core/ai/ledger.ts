import type { SpendTotals } from './budget';
import type { UsageRecord } from './usage';

/** Persistent record of AI usage. main stores it in SQLite; tests use the memory one. */
export interface UsageLedger {
  add(r: UsageRecord): void;
  /** Sum of usd since `sinceMs` (optionally for one session). */
  sumUsd(sinceMs: number, sessionId?: string): number;
  /** Most recent records, newest first. */
  recent(limit: number): UsageRecord[];
}

/** Local-time start of the day and month containing `nowMs`. */
export function periodStarts(nowMs: number): { dayMs: number; monthMs: number } {
  const d = new Date(nowMs);
  return {
    dayMs: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(),
    monthMs: new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
  };
}

export function spendTotals(
  ledger: UsageLedger,
  sessionId: string | null,
  nowMs: number,
): SpendTotals {
  const { dayMs, monthMs } = periodStarts(nowMs);
  return {
    sessionUsd: sessionId ? ledger.sumUsd(0, sessionId) : 0,
    dailyUsd: ledger.sumUsd(dayMs),
    monthlyUsd: ledger.sumUsd(monthMs),
  };
}

export class MemoryLedger implements UsageLedger {
  private rows: UsageRecord[] = [];
  add(r: UsageRecord): void {
    this.rows.push(r);
  }
  sumUsd(sinceMs: number, sessionId?: string): number {
    return this.rows
      .filter((r) => r.atMs >= sinceMs && (sessionId === undefined || r.sessionId === sessionId))
      .reduce((a, r) => a + r.usd, 0);
  }
  recent(limit: number): UsageRecord[] {
    return this.rows.slice(-limit).reverse();
  }
}
