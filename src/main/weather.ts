import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseMetarFile, type Metar } from '../core/weather/metar';

/** A file older than this is ignored (X-Plane writes one every 15 min with real weather on). */
const MAX_FILE_AGE_MS = 90 * 60_000;
const RECHECK_MS = 60_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Latest METARs from X-Plane's real-weather download
 * (`<X-Plane>/Output/real weather/metar-*.txt`), read-only. Empty when the
 * folder is missing or the newest file is stale (real weather off). The
 * engine still checks each report against the sim's QNH (D-022).
 */
export class MetarStore {
  private cache: { file: string; mtimeMs: number; data: Map<string, Metar> } | null = null;
  private checkedAt = -Infinity;

  constructor(private readonly xplaneRoot: () => string | null) {}

  get(icao: string): Metar | null {
    this.refresh();
    return this.cache?.data.get(icao.toUpperCase()) ?? null;
  }

  private refresh(): void {
    const now = Date.now();
    if (now - this.checkedAt < RECHECK_MS) return;
    this.checkedAt = now;
    const root = this.xplaneRoot();
    if (!root) return void (this.cache = null);
    const dir = join(root, 'Output', 'real weather');
    try {
      const newest = readdirSync(dir)
        .filter((f) => /^metar-\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.txt$/.test(f))
        .sort()
        .at(-1);
      if (!newest) return void (this.cache = null);
      const path = join(dir, newest);
      const st = statSync(path);
      if (now - st.mtimeMs > MAX_FILE_AGE_MS || st.size > MAX_FILE_BYTES)
        return void (this.cache = null);
      if (this.cache?.file === path && this.cache.mtimeMs === st.mtimeMs) return;
      this.cache = {
        file: path,
        mtimeMs: st.mtimeMs,
        data: parseMetarFile(readFileSync(path, 'utf8')),
      };
    } catch {
      this.cache = null;
    }
  }
}
