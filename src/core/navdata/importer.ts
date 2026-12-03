import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { bbox } from '../geo/geo';
import { tx } from './db';
import type { NavDataPaths } from './paths';
import { AptDatParser, type AptRecord } from './parsers/aptDat';
import { AtcDatParser } from './parsers/atcDat';
import { parseHeader } from './parsers/common';
import { parseAptMetaLine, parseAwyLine, parseFixLine, parseNavLine } from './parsers/earthDat';
import { OpenAirParser } from './parsers/openAir';

export interface ImportProgress {
  dataset: string;
  phase: 'checking' | 'importing' | 'skipped' | 'done';
  rows?: number;
}

export interface ImportResult {
  dataset: string;
  imported: boolean;
  rows: number;
  rejected: number;
  cycle: string | null;
  ms: number;
}

type Progress = (p: ImportProgress) => void;

function fingerprint(paths: string[]): string {
  return paths
    .map((p) => {
      const s = statSync(p);
      return `${p}:${s.size}:${Math.round(s.mtimeMs)}`;
    })
    .join('|');
}

function currentFingerprint(db: DatabaseSync, dataset: string): string | null {
  const r = db.prepare('SELECT fingerprint FROM datasets WHERE dataset = ?').get(dataset) as
    { fingerprint: string } | undefined;
  return r?.fingerprint ?? null;
}

async function* lines(path: string): AsyncGenerator<string> {
  const rl = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) yield line;
}

function readHeader(path: string): { header: string | null; cycle: string | null } {
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(400);
  const n = readSync(fd, buf, 0, 400, 0);
  closeSync(fd);
  const second = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[1] ?? null;
  return { header: second, cycle: second ? parseHeader(second).cycle : null };
}

function recordDataset(
  db: DatabaseSync,
  r: {
    dataset: string;
    path: string;
    cycle: string | null;
    header: string | null;
    fp: string;
    rows: number;
    rejected: number;
  },
): void {
  db.prepare(
    'INSERT OR REPLACE INTO datasets(dataset, path, cycle, header, fingerprint, imported_at, rows, rejected) VALUES (?,?,?,?,?,?,?,?)',
  ).run(r.dataset, r.path, r.cycle, r.header, r.fp, Date.now(), r.rows, r.rejected);
}

const BATCH = 5000;

/** Import (or skip if unchanged) all datasets. Re-running is cheap when nothing changed. */
export async function importNavData(
  db: DatabaseSync,
  paths: NavDataPaths,
  onProgress: Progress = () => {},
  force = false,
): Promise<ImportResult[]> {
  const results: ImportResult[] = [];
  results.push(await importAirports(db, paths, onProgress, force));
  results.push(await importFixes(db, paths, onProgress, force));
  results.push(await importNavaids(db, paths, onProgress, force));
  results.push(await importAirways(db, paths, onProgress, force));
  if (paths.aptMeta) results.push(await importAptMeta(db, paths.aptMeta, onProgress, force));
  if (paths.atcDat) results.push(await importAtc(db, paths.atcDat, onProgress, force));
  if (paths.airspace) results.push(await importAirspace(db, paths.airspace, onProgress, force));
  return results;
}

async function importAirports(
  db: DatabaseSync,
  paths: NavDataPaths,
  onProgress: Progress,
  force: boolean,
): Promise<ImportResult> {
  const dataset = 'airports';
  const t0 = Date.now();
  const files = [paths.aptDat, ...paths.customAptDats];
  const fp = fingerprint(files);
  if (!force && currentFingerprint(db, dataset) === fp) {
    onProgress({ dataset, phase: 'skipped' });
    return { dataset, imported: false, rows: 0, rejected: 0, cycle: null, ms: 0 };
  }
  onProgress({ dataset, phase: 'importing' });
  // Global first, then custom packs lowest → highest priority; later definitions replace earlier.
  const byIcao = new Map<string, AptRecord>();
  let rejected = 0;
  for (const file of files) {
    const parser = new AptDatParser(
      (r) => byIcao.set(r.airport.icao, r),
      file === paths.aptDat ? 'xp:apt.dat' : 'xp:custom-apt.dat',
    );
    let n = 0;
    for await (const line of lines(file)) {
      parser.line(line);
      if (++n % 500_000 === 0) onProgress({ dataset, phase: 'importing', rows: byIcao.size });
    }
    parser.end();
    rejected += parser.rejected;
  }

  tx(db, () => {
    db.exec(
      'DELETE FROM airports; DELETE FROM airports_rt; DELETE FROM runways; DELETE FROM airport_freqs;',
    );
    const insA = db.prepare(
      'INSERT INTO airports(icao,name,elevation_ft,lat,lon,icao_code,faa_code,region_code,transition_alt_ft,type,source) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    const insRt = db.prepare(
      'INSERT INTO airports_rt(id,min_lat,max_lat,min_lon,max_lon) VALUES (?,?,?,?,?)',
    );
    const insR = db.prepare('INSERT INTO runways VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?,?)');
    const insF = db.prepare('INSERT INTO airport_freqs(airport,kind,khz,name) VALUES (?,?,?,?)');
    for (const { airport: a, runways, frequencies } of byIcao.values()) {
      const info = insA.run(
        a.icao,
        a.name,
        a.elevationFt,
        a.lat,
        a.lon,
        a.icaoCode,
        a.faaCode,
        a.regionCode,
        a.transitionAltFt,
        a.type,
        a.source,
      );
      const id = Number(info.lastInsertRowid);
      insRt.run(id, a.lat, a.lat, a.lon, a.lon);
      for (const r of runways) {
        const [e1, e2] = r.ends;
        insR.run(
          a.icao,
          r.widthM,
          r.surface,
          r.lengthM,
          e1.ident,
          e1.lat,
          e1.lon,
          e1.displacedThresholdM,
          e1.headingTrueDeg,
          e2.ident,
          e2.lat,
          e2.lon,
          e2.displacedThresholdM,
          e2.headingTrueDeg,
        );
      }
      for (const f of frequencies) insF.run(a.icao, f.kind, f.khz, f.name);
    }
    const h = readHeader(paths.aptDat);
    recordDataset(db, {
      dataset,
      path: paths.aptDat,
      cycle: h.cycle,
      header: h.header,
      fp,
      rows: byIcao.size,
      rejected,
    });
  });
  onProgress({ dataset, phase: 'done', rows: byIcao.size });
  return {
    dataset,
    imported: true,
    rows: byIcao.size,
    rejected,
    cycle: readHeader(paths.aptDat).cycle,
    ms: Date.now() - t0,
  };
}

async function importSimple<T>(
  db: DatabaseSync,
  dataset: string,
  path: string,
  onProgress: Progress,
  force: boolean,
  clearSql: string,
  parse: (line: string) => T[] | T | null | undefined,
  insert: (rows: T[]) => void,
): Promise<ImportResult> {
  const t0 = Date.now();
  const fp = fingerprint([path]);
  if (!force && currentFingerprint(db, dataset) === fp) {
    onProgress({ dataset, phase: 'skipped' });
    return { dataset, imported: false, rows: 0, rejected: 0, cycle: null, ms: 0 };
  }
  onProgress({ dataset, phase: 'importing' });
  const h = readHeader(path);
  let rows = 0;
  let rejected = 0;
  let lineNo = 0;
  let batch: T[] = [];
  db.exec('BEGIN');
  try {
    db.exec(clearSql);
    for await (const line of lines(path)) {
      lineNo++;
      if (lineNo <= 2) continue; // "I"/"A" + version header
      const t = line.trim();
      if (!t) continue;
      if (t === '99') break;
      const r = parse(t);
      if (r === undefined) continue; // record type intentionally not imported
      if (r === null || (Array.isArray(r) && r.length === 0)) {
        rejected++;
        continue;
      }
      const arr = Array.isArray(r) ? r : [r];
      batch.push(...arr);
      rows += arr.length;
      if (batch.length >= BATCH) {
        insert(batch);
        batch = [];
      }
    }
    if (batch.length) insert(batch);
    recordDataset(db, { dataset, path, cycle: h.cycle, header: h.header, fp, rows, rejected });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  onProgress({ dataset, phase: 'done', rows });
  return { dataset, imported: true, rows, rejected, cycle: h.cycle, ms: Date.now() - t0 };
}

function importFixes(
  db: DatabaseSync,
  paths: NavDataPaths,
  p: Progress,
  force: boolean,
): Promise<ImportResult> {
  const ins = db.prepare('INSERT INTO fixes(ident,lat,lon,terminal,region) VALUES (?,?,?,?,?)');
  const rt = db.prepare(
    'INSERT INTO fixes_rt(id,min_lat,max_lat,min_lon,max_lon) VALUES (?,?,?,?,?)',
  );
  return importSimple(
    db,
    'fixes',
    paths.fixDat,
    p,
    force,
    'DELETE FROM fixes; DELETE FROM fixes_rt;',
    parseFixLine,
    (rows) => {
      for (const f of rows) {
        const id = Number(ins.run(f.ident, f.lat, f.lon, f.terminal, f.region).lastInsertRowid);
        rt.run(id, f.lat, f.lat, f.lon, f.lon);
      }
    },
  );
}

function importNavaids(
  db: DatabaseSync,
  paths: NavDataPaths,
  p: Progress,
  force: boolean,
): Promise<ImportResult> {
  const ins = db.prepare(
    'INSERT INTO navaids(ident,type,lat,lon,elevation_ft,khz,range_nm,terminal,region,name,aux,runway) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const rt = db.prepare(
    'INSERT INTO navaids_rt(id,min_lat,max_lat,min_lon,max_lon) VALUES (?,?,?,?,?)',
  );
  // Skip record types we don't import (markers, GS, FPAP, ...) without counting them as rejected.
  const parse = (line: string) => {
    const code = Number(line.slice(0, line.indexOf(' ')));
    if (![2, 3, 4, 5, 12, 13].includes(code)) return undefined;
    return parseNavLine(line);
  };
  return importSimple(
    db,
    'navaids',
    paths.navDat,
    p,
    force,
    'DELETE FROM navaids; DELETE FROM navaids_rt;',
    parse,
    (rows) => {
      for (const n of rows) {
        const id = Number(
          ins.run(
            n.ident,
            n.type,
            n.lat,
            n.lon,
            n.elevationFt,
            n.khz,
            n.rangeNm,
            n.terminal,
            n.region,
            n.name,
            n.aux,
            n.runway,
          ).lastInsertRowid,
        );
        rt.run(id, n.lat, n.lat, n.lon, n.lon);
      }
    },
  );
}

function importAirways(
  db: DatabaseSync,
  paths: NavDataPaths,
  p: Progress,
  force: boolean,
): Promise<ImportResult> {
  const ins = db.prepare(
    'INSERT INTO airways(name,from_ident,from_region,to_ident,to_region,direction,level,base_fl,top_fl) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  return importSimple(
    db,
    'airways',
    paths.awyDat,
    p,
    force,
    'DELETE FROM airways;',
    parseAwyLine,
    (rows) => {
      for (const a of rows)
        ins.run(
          a.name,
          a.from,
          a.fromRegion,
          a.to,
          a.toRegion,
          a.direction,
          a.level,
          a.baseFl,
          a.topFl,
        );
    },
  );
}

function importAptMeta(
  db: DatabaseSync,
  path: string,
  p: Progress,
  force: boolean,
): Promise<ImportResult> {
  const ins = db.prepare(
    'INSERT OR REPLACE INTO aptmeta(ident,region,lat,lon,elevation_ft,transition_alt_ft,transition_level_fl) VALUES (?,?,?,?,?,?,?)',
  );
  return importSimple(
    db,
    'aptmeta',
    path,
    p,
    force,
    'DELETE FROM aptmeta;',
    parseAptMetaLine,
    (rows) => {
      for (const m of rows)
        ins.run(
          m.ident,
          m.region,
          m.lat,
          m.lon,
          m.elevationFt,
          m.transitionAltFt,
          m.transitionLevelFl,
        );
    },
  );
}

async function importAtc(
  db: DatabaseSync,
  path: string,
  onProgress: Progress,
  force: boolean,
): Promise<ImportResult> {
  const dataset = 'atc';
  const t0 = Date.now();
  const fp = fingerprint([path]);
  if (!force && currentFingerprint(db, dataset) === fp) {
    onProgress({ dataset, phase: 'skipped' });
    return { dataset, imported: false, rows: 0, rejected: 0, cycle: null, ms: 0 };
  }
  onProgress({ dataset, phase: 'importing' });
  const facilities: Parameters<ConstructorParameters<typeof AtcDatParser>[0]>[0][] = [];
  const parser = new AtcDatParser((f) => facilities.push(f));
  for await (const line of lines(path)) parser.line(line);
  tx(db, () => {
    db.exec(
      'DELETE FROM atc_facilities; DELETE FROM atc_freqs; DELETE FROM atc_polygons; DELETE FROM atc_polygons_rt;',
    );
    const insF = db.prepare('INSERT INTO atc_facilities VALUES (?,?,?,?,?,?,?,?)');
    const insQ = db.prepare('INSERT INTO atc_freqs(facility,khz) VALUES (?,?)');
    const insP = db.prepare(
      'INSERT INTO atc_polygons(facility,floor_ft,ceiling_ft,ring_json) VALUES (?,?,?,?)',
    );
    const insRt = db.prepare('INSERT INTO atc_polygons_rt VALUES (?,?,?,?,?)');
    for (const f of facilities) {
      insF.run(
        f.id,
        f.name,
        f.facilityId,
        f.role,
        f.airportIcao,
        f.airspaceClass,
        f.transitionAltFt,
        JSON.stringify(f.frequenciesKhz),
      );
      for (const k of f.frequenciesKhz) insQ.run(f.id, k);
      for (const p of f.polygons) {
        const id = Number(
          insP.run(f.id, p.floorFt, p.ceilingFt, JSON.stringify(p.ring)).lastInsertRowid,
        );
        const b = bbox(p.ring);
        insRt.run(id, b.minLat, b.maxLat, b.minLon, b.maxLon);
      }
    }
    recordDataset(db, {
      dataset,
      path,
      cycle: null,
      header: null,
      fp,
      rows: facilities.length,
      rejected: parser.rejected,
    });
  });
  onProgress({ dataset, phase: 'done', rows: facilities.length });
  return {
    dataset,
    imported: true,
    rows: facilities.length,
    rejected: parser.rejected,
    cycle: null,
    ms: Date.now() - t0,
  };
}

async function importAirspace(
  db: DatabaseSync,
  path: string,
  onProgress: Progress,
  force: boolean,
): Promise<ImportResult> {
  const dataset = 'airspace';
  const t0 = Date.now();
  const fp = fingerprint([path]);
  if (!force && currentFingerprint(db, dataset) === fp) {
    onProgress({ dataset, phase: 'skipped' });
    return { dataset, imported: false, rows: 0, rejected: 0, cycle: null, ms: 0 };
  }
  onProgress({ dataset, phase: 'importing' });
  let rows = 0;
  let parser: OpenAirParser | null = null;
  tx(db, () => {
    db.exec('DELETE FROM airspaces; DELETE FROM airspaces_rt;');
  });
  const ins = db.prepare(
    'INSERT INTO airspaces(id,cls,name,floor_json,ceiling_json,ring_json) VALUES (?,?,?,?,?,?)',
  );
  const insRt = db.prepare('INSERT INTO airspaces_rt VALUES (?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    parser = new OpenAirParser((a) => {
      ins.run(
        a.id,
        a.cls,
        a.name,
        JSON.stringify(a.floor),
        JSON.stringify(a.ceiling),
        JSON.stringify(a.ring),
      );
      const b = bbox(a.ring);
      insRt.run(a.id, b.minLat, b.maxLat, b.minLon, b.maxLon);
      rows++;
    });
    for await (const line of lines(path)) parser.line(line);
    parser.end();
    recordDataset(db, {
      dataset,
      path,
      cycle: null,
      header: null,
      fp,
      rows,
      rejected: parser.rejected,
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  onProgress({ dataset, phase: 'done', rows });
  return {
    dataset,
    imported: true,
    rows,
    rejected: parser.rejected,
    cycle: null,
    ms: Date.now() - t0,
  };
}
