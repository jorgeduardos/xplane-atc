import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageLedger } from '../core/ai/ledger';
import type { UsageRecord } from '../core/ai/usage';

/** usage_events in userData/usage.sqlite (OPENAI_INTEGRATION §10). */
export class SqliteUsageLedger implements UsageLedger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY,
        at_ms INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        pricing_version TEXT NOT NULL,
        tokens_json TEXT NOT NULL,
        seconds REAL NOT NULL,
        usd REAL NOT NULL,
        priced INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS usage_at ON usage_events(at_ms);
      CREATE INDEX IF NOT EXISTS usage_session ON usage_events(session_id);
    `);
  }

  add(r: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_events (at_ms, session_id, kind, model, pricing_version, tokens_json, seconds, usd, priced)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.atMs,
        r.sessionId,
        r.kind,
        r.model,
        r.pricingVersion,
        JSON.stringify(r.tokens),
        r.seconds,
        r.usd,
        r.priced ? 1 : 0,
      );
  }

  sumUsd(sinceMs: number, sessionId?: string): number {
    const row = (
      sessionId === undefined
        ? this.db
            .prepare('SELECT COALESCE(SUM(usd), 0) AS s FROM usage_events WHERE at_ms >= ?')
            .get(sinceMs)
        : this.db
            .prepare(
              'SELECT COALESCE(SUM(usd), 0) AS s FROM usage_events WHERE at_ms >= ? AND session_id = ?',
            )
            .get(sinceMs, sessionId)
    ) as { s: number } | undefined;
    return row?.s ?? 0;
  }

  recent(limit: number): UsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM usage_events ORDER BY at_ms DESC, id DESC LIMIT ?')
      .all(limit) as unknown as {
      at_ms: number;
      session_id: string;
      kind: 'response' | 'transcription';
      model: string;
      pricing_version: string;
      tokens_json: string;
      seconds: number;
      usd: number;
      priced: number;
    }[];
    return rows.map((r) => ({
      atMs: r.at_ms,
      sessionId: r.session_id,
      kind: r.kind,
      model: r.model,
      pricingVersion: r.pricing_version,
      tokens: JSON.parse(r.tokens_json) as UsageRecord['tokens'],
      seconds: r.seconds,
      usd: r.usd,
      priced: r.priced === 1,
    }));
  }

  close(): void {
    this.db.close();
  }
}
