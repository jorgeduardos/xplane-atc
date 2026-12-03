import { z } from 'zod';

export const BudgetLimitsSchema = z.object({
  sessionUsd: z.number().min(0).max(1000),
  dailyUsd: z.number().min(0).max(1000),
  monthlyUsd: z.number().min(0).max(10000),
  /** Fraction of a limit at which the UI warns. */
  warnRatio: z.number().min(0.1).max(1),
});
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

export interface SpendTotals {
  sessionUsd: number;
  dailyUsd: number;
  monthlyUsd: number;
}

export type BudgetLevel = 'ok' | 'warn' | 'blocked';

export interface BudgetStatus {
  level: BudgetLevel;
  /** Which limit drives the level. */
  limit: 'session' | 'daily' | 'monthly' | null;
  message: string | null;
  totals: SpendTotals;
  limits: BudgetLimits;
}

/**
 * Gate in front of every billable send (CLAUDE.md rule 8). Totals come from
 * the usage ledger; callers ask before each send. A limit of 0 blocks all
 * paid requests (an explicit "no AI spend").
 */
export class BudgetGuard {
  constructor(
    private limits: BudgetLimits,
    private readonly totals: () => SpendTotals,
  ) {}

  setLimits(l: BudgetLimits): void {
    this.limits = l;
  }

  status(): BudgetStatus {
    const t = this.totals();
    const rows = [
      ['session', t.sessionUsd, this.limits.sessionUsd],
      ['daily', t.dailyUsd, this.limits.dailyUsd],
      ['monthly', t.monthlyUsd, this.limits.monthlyUsd],
    ] as const;
    for (const [name, spent, cap] of rows)
      if (spent >= cap)
        return {
          level: 'blocked',
          limit: name,
          message: `The ${name} AI budget is used up ($${spent.toFixed(2)} of $${cap.toFixed(2)}). ATC is silent; telemetry continues.`,
          totals: t,
          limits: this.limits,
        };
    for (const [name, spent, cap] of rows)
      if (spent >= cap * this.limits.warnRatio)
        return {
          level: 'warn',
          limit: name,
          message: `${name[0]?.toUpperCase()}${name.slice(1)} AI spend is $${spent.toFixed(2)} of $${cap.toFixed(2)}.`,
          totals: t,
          limits: this.limits,
        };
    return { level: 'ok', limit: null, message: null, totals: t, limits: this.limits };
  }

  /** True when a paid request may be sent now. */
  allows(): boolean {
    return this.status().level !== 'blocked';
  }
}
