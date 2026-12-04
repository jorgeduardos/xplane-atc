import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseMvaAixm } from '../core/mva/aixm';
import { MvaChartSchema, MvaIndex, type MvaChart } from '../core/mva/MvaIndex';
import { MAX_XML_BYTES } from '../core/util/xml';
import type { MvaChartView } from '../shared/ipc-contract';

/**
 * FAA MVA charts the user imported (D-008). Each chart is parsed once and kept
 * as validated JSON in `<userData>/mva/<id>.json`, separate from the navdata
 * cache (which is rebuilt from X-Plane and dropped on schema changes). The
 * source XML is read in place and never modified or copied.
 */
export class MvaStore {
  private charts: MvaChart[] = [];
  private idx = new MvaIndex([]);
  private readonly listeners = new Set<() => void>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.load();
  }

  index(): MvaIndex {
    return this.idx;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  list(): MvaChartView[] {
    return this.charts.map((c) => ({
      id: c.id,
      label: c.label,
      version: c.version,
      sourceFile: c.sourceFile,
      sectors: c.sectors.length,
      importedAtMs: c.importedAtMs,
    }));
  }

  /** Imports one FAA AIXM MVA file. Refuses the whole file if any sector is invalid. */
  importFile(path: string): { ok: true; chart: MvaChartView } | { ok: false; error: string } {
    try {
      const st = statSync(path);
      if (!st.isFile()) return { ok: false, error: 'not a file' };
      if (st.size > MAX_XML_BYTES) return { ok: false, error: 'file too large' };
      const buf = readFileSync(path);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const existing = this.charts.find((c) => c.sha256 === sha256);
      if (existing) return { ok: true, chart: this.list().find((v) => v.id === existing.id)! };
      const parsed = parseMvaAixm(buf.toString('utf8'));
      if (parsed.issues.length)
        return { ok: false, error: `rejected: ${parsed.issues.slice(0, 5).join('; ')}` };
      const chart = MvaChartSchema.parse({
        schema: 1,
        id: sha256.slice(0, 16),
        label:
          parsed.facility && parsed.chart
            ? `${parsed.facility} ${parsed.chart}`
            : basename(path).slice(0, 80),
        version: parsed.version,
        facility: parsed.facility,
        chart: parsed.chart,
        sourceFile: path,
        sha256,
        importedAtMs: Date.now(),
        sectors: parsed.sectors,
      });
      writeFileSync(join(this.dir, `${chart.id}.json`), JSON.stringify(chart));
      this.charts.push(chart);
      this.rebuild();
      return { ok: true, chart: this.list().find((v) => v.id === chart.id)! };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  remove(id: string): void {
    if (!/^[a-f0-9]{16}$/.test(id)) return;
    rmSync(join(this.dir, `${id}.json`), { force: true });
    this.charts = this.charts.filter((c) => c.id !== id);
    this.rebuild();
  }

  private load(): void {
    const out: MvaChart[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{16}\.json$/.test(f)) continue;
      try {
        const r = MvaChartSchema.safeParse(JSON.parse(readFileSync(join(this.dir, f), 'utf8')));
        if (r.success) out.push(r.data);
        else console.warn(`[mva] ignoring invalid ${f}`);
      } catch {
        console.warn(`[mva] ignoring unreadable ${f}`);
      }
    }
    this.charts = out.sort((a, b) => a.label.localeCompare(b.label));
    this.idx = new MvaIndex(this.charts);
  }

  private rebuild(): void {
    this.charts.sort((a, b) => a.label.localeCompare(b.label));
    this.idx = new MvaIndex(this.charts);
    for (const cb of this.listeners) cb();
  }
}
