import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { Emitter } from '../core/util/emitter';
import { candidateXPlaneRoots, resolveNavDataPaths } from '../core/navdata/paths';
import { NavDataRepository } from '../core/navdata/repository';
import type { AirportInfoView, NavDataStatus } from '../shared/ipc';
import type { WorkerIn, WorkerOut } from './navdata-worker';
import workerPath from './navdata-worker?modulePath';

const M_TO_FT = 3.28084;

/** Validates a folder as an X-Plane 12 install; returns an error message or null. */
export function checkXPlaneRoot(root: string): string | null {
  try {
    resolveNavDataPaths(root);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function detectXPlaneRoot(): string | null {
  return (
    candidateXPlaneRoots(homedir(), process.platform).find((r) => checkXPlaneRoot(r) === null) ??
    null
  );
}

/**
 * Owns the navdata cache in userData: imports in a worker thread, then serves
 * read-only queries in main. Never fabricates: no root or failed import means
 * the repository is null and lookups return null.
 */
export class NavDataManager {
  readonly changed = new Emitter<NavDataStatus>();
  private db: DatabaseSync | null = null;
  private repo: NavDataRepository | null = null;
  private worker: Worker | null = null;
  private value: NavDataStatus = {
    state: 'no-root',
    root: null,
    cycle: null,
    usingCustomData: false,
    progress: null,
    datasets: [],
    error: null,
  };

  constructor(private readonly dbPath: string) {}

  status(): NavDataStatus {
    return structuredClone(this.value);
  }

  repository(): NavDataRepository | null {
    return this.repo;
  }

  /** Import (skipping unchanged datasets) and open. Resolves when finished. */
  async load(root: string | null, force = false): Promise<NavDataStatus> {
    if (!root) {
      this.close();
      this.set({ state: 'no-root', root: null, error: null, progress: null });
      return this.status();
    }
    const invalid = checkXPlaneRoot(root);
    if (invalid) {
      this.close();
      this.set({ state: 'error', root, error: invalid, progress: null });
      return this.status();
    }
    if (this.worker) return this.status(); // import already running
    this.close(); // the worker may rebuild the schema
    this.set({ state: 'importing', root, error: null, progress: null });

    const result = await new Promise<WorkerOut>((resolve) => {
      const w = new Worker(workerPath, {
        workerData: { root, dbPath: this.dbPath, force } satisfies WorkerIn,
      });
      this.worker = w;
      let final: WorkerOut | null = null;
      w.on('message', (m: WorkerOut) => {
        if (m.type === 'progress') this.set({ progress: { dataset: m.dataset, rows: m.rows } });
        else final = m;
      });
      w.on('error', (err) => (final = { type: 'error', message: err.message }));
      w.on('exit', (code) => {
        this.worker = null;
        resolve(final ?? { type: 'error', message: `navdata worker exited with code ${code}` });
      });
    });

    if (result.type === 'error') {
      this.set({ state: 'error', error: result.message, progress: null });
      return this.status();
    }
    this.open(root);
    this.set({
      state: 'ready',
      usingCustomData: result.type === 'done' && result.usingCustomData,
      progress: null,
      cycle: this.repo?.navCycle() ?? null,
      datasets: (this.repo?.datasets() ?? []).map((d) => ({
        dataset: d.dataset,
        rows: d.rows,
        rejected: d.rejected,
        cycle: d.cycle,
        importedAt: d.importedAt,
      })),
    });
    return this.status();
  }

  airportInfo(ident: string): AirportInfoView | null {
    const repo = this.repo;
    if (!repo) return null;
    const a = repo.airport(ident);
    if (!a) return null;
    return {
      icao: a.icao,
      name: a.name,
      elevationFt: a.elevationFt,
      navElevationFt: a.navMeta?.elevationFt ?? null,
      lat: a.lat,
      lon: a.lon,
      transitionAltFt: a.navMeta?.transitionAltFt ?? a.transitionAltFt,
      transitionLevelFl: a.navMeta?.transitionLevelFl ?? null,
      source: a.source,
      cycle: this.value.cycle,
      runways: a.runways.map((r) => ({
        lengthFt: r.lengthM * M_TO_FT,
        widthFt: r.widthM * M_TO_FT,
        ends: r.ends.map((e) => ({
          ident: e.ident,
          headingTrueDeg: e.headingTrueDeg,
          displacedThresholdFt: e.displacedThresholdM * M_TO_FT,
        })),
      })),
      frequencies: a.frequencies.map((f) => ({ kind: f.kind, khz: f.khz, name: f.name })),
      approaches: repo.approaches(a.icao).map((p) => ({ ident: p.ident, name: p.name })),
    };
  }

  async shutdown(): Promise<void> {
    await this.worker?.terminate();
    this.close();
  }

  private open(root: string): void {
    if (!existsSync(this.dbPath)) return;
    this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    this.repo = new NavDataRepository(this.db, resolveNavDataPaths(root).cifpDir);
  }

  private close(): void {
    this.repo = null;
    this.db?.close();
    this.db = null;
  }

  private set(patch: Partial<NavDataStatus>): void {
    this.value = { ...this.value, ...patch };
    this.changed.emit(this.status());
  }
}
