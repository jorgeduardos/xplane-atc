import { describe, expect, it } from 'vitest';
import { BudgetGuard } from '../../../src/core/ai/budget';
import { MemoryLedger, spendTotals } from '../../../src/core/ai/ledger';
import { PricingTableSchema } from '../../../src/core/ai/pricing';
import defaults from '../../../src/core/ai/pricing.default.json';
import { priceResponse, priceTranscription, type UsageRecord } from '../../../src/core/ai/usage';

// Synthetic prices: tests must not depend on the real price list.
const PRICING = PricingTableSchema.parse({
  version: 'test',
  realtime: {
    m: { audioIn: 10, audioCached: 1, audioOut: 20, textIn: 2, textCached: 0.5, textOut: 4 },
  },
  transcription: {
    t: { perMinute: 0.6 },
    tt: { perMinute: 1, textIn: 3, textOut: 6 },
  },
});

describe('pricing', () => {
  it('the bundled default table validates', () => {
    expect(PricingTableSchema.safeParse(defaults).success).toBe(true);
  });

  it('bills cached tokens once, at the cached rate', () => {
    const r = priceResponse(
      {
        input_tokens: 1500,
        output_tokens: 300,
        input_token_details: {
          text_tokens: 1000,
          audio_tokens: 500,
          cached_tokens: 900,
          cached_tokens_details: { text_tokens: 800, audio_tokens: 100 },
        },
        output_token_details: { text_tokens: 100, audio_tokens: 200 },
      },
      'm',
      PRICING,
      's1',
      0,
    );
    expect(r.tokens).toEqual({
      textIn: 200,
      textCached: 800,
      audioIn: 400,
      audioCached: 100,
      textOut: 100,
      audioOut: 200,
    });
    // 200*2 + 800*0.5 + 400*10 + 100*1 + 100*4 + 200*20 = 9300 per 1M
    expect(r.usd).toBeCloseTo(0.0093, 10);
    expect(r.priced).toBe(true);
  });

  it('flags an unpriced model instead of guessing', () => {
    const r = priceResponse(
      { output_token_details: { audio_tokens: 100 } },
      'nope',
      PRICING,
      's',
      0,
    );
    expect(r).toMatchObject({ usd: 0, priced: false });
  });

  it('prices transcription by tokens or duration', () => {
    expect(
      priceTranscription(
        { type: 'tokens', input_tokens: 1000, output_tokens: 100 },
        'tt',
        PRICING,
        's',
        0,
        9,
      ).usd,
    ).toBeCloseTo((1000 * 3 + 100 * 6) / 1e6, 12);
    expect(
      priceTranscription({ type: 'duration', seconds: 30 }, 't', PRICING, 's', 0, 9).usd,
    ).toBeCloseTo(0.3);
    // no usage reported: falls back to measured PTT seconds
    expect(priceTranscription(undefined, 't', PRICING, 's', 0, 6).usd).toBeCloseTo(0.06);
  });
});

describe('BudgetGuard', () => {
  const rec = (atMs: number, usd: number, sessionId = 's1'): UsageRecord => ({
    atMs,
    sessionId,
    kind: 'response',
    model: 'm',
    pricingVersion: 'test',
    tokens: { textIn: 0, textCached: 0, audioIn: 0, audioCached: 0, textOut: 0, audioOut: 0 },
    seconds: 0,
    usd,
    priced: true,
  });
  const NOW = new Date(2026, 11, 3, 15, 0).getTime();
  const YESTERDAY = new Date(2026, 11, 2, 15, 0).getTime();
  const LAST_MONTH = new Date(2026, 10, 20).getTime();

  it('sums session, day and month in local time', () => {
    const l = new MemoryLedger();
    l.add(rec(LAST_MONTH, 5, 'old'));
    l.add(rec(YESTERDAY, 1, 'y'));
    l.add(rec(NOW - 1000, 0.25));
    l.add(rec(NOW, 0.5));
    expect(spendTotals(l, 's1', NOW)).toEqual({
      sessionUsd: 0.75,
      dailyUsd: 0.75,
      monthlyUsd: 1.75,
    });
  });

  it('warns, then blocks at the first limit reached', () => {
    let totals = { sessionUsd: 0, dailyUsd: 0, monthlyUsd: 0 };
    const g = new BudgetGuard(
      { sessionUsd: 1, dailyUsd: 3, monthlyUsd: 20, warnRatio: 0.8 },
      () => totals,
    );
    expect(g.status().level).toBe('ok');
    totals = { sessionUsd: 0.85, dailyUsd: 0.85, monthlyUsd: 0.85 };
    expect(g.status()).toMatchObject({ level: 'warn', limit: 'session' });
    totals = { sessionUsd: 0.2, dailyUsd: 3, monthlyUsd: 10 };
    expect(g.status()).toMatchObject({ level: 'blocked', limit: 'daily' });
    expect(g.allows()).toBe(false);
  });

  it('a zero limit blocks all paid requests', () => {
    const g = new BudgetGuard(
      { sessionUsd: 0, dailyUsd: 3, monthlyUsd: 20, warnRatio: 0.8 },
      () => ({
        sessionUsd: 0,
        dailyUsd: 0,
        monthlyUsd: 0,
      }),
    );
    expect(g.allows()).toBe(false);
  });
});
