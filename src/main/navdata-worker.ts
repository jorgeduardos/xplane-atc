// Worker thread: runs the navdata import off the main process event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { openNavDb } from '../core/navdata/db';
import { importNavData } from '../core/navdata/importer';
import { resolveNavDataPaths } from '../core/navdata/paths';

export type WorkerIn = { root: string; dbPath: string; force: boolean };
export type WorkerOut =
  | { type: 'progress'; dataset: string; rows: number | null }
  | { type: 'done'; usingCustomData: boolean }
  | { type: 'error'; message: string };

const post = (m: WorkerOut): void => parentPort?.postMessage(m);

async function run(): Promise<void> {
  const { root, dbPath, force } = workerData as WorkerIn;
  const paths = resolveNavDataPaths(root);
  const db = openNavDb(dbPath);
  try {
    await importNavData(
      db,
      paths,
      (p) => post({ type: 'progress', dataset: p.dataset, rows: p.rows ?? null }),
      force,
    );
  } finally {
    db.close();
  }
  post({ type: 'done', usingCustomData: paths.usingCustomData });
}

run().catch((err: unknown) =>
  post({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
);
