import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Locations of X-Plane 12 navigation data inside an installation. Custom Data
// (e.g. a Navigraph update) overrides Resources/default data file by file.

export interface NavDataPaths {
  root: string;
  aptDat: string;
  customAptDats: string[]; // enabled Custom Scenery packs, LOWEST priority first
  fixDat: string;
  navDat: string;
  awyDat: string;
  cifpDir: string;
  aptMeta: string | null;
  atcDat: string | null;
  airspace: string | null;
  usingCustomData: boolean;
}

export function resolveNavDataPaths(root: string): NavDataPaths {
  const def = join(root, 'Resources', 'default data');
  const custom = join(root, 'Custom Data');
  const pick = (file: string): string =>
    existsSync(join(custom, file)) ? join(custom, file) : join(def, file);
  const fixDat = pick('earth_fix.dat');
  const aptDat = join(root, 'Global Scenery', 'Global Airports', 'Earth nav data', 'apt.dat');
  if (!existsSync(aptDat) || !existsSync(fixDat)) {
    throw new Error(`not an X-Plane 12 folder (missing apt.dat or earth_fix.dat): ${root}`);
  }
  const atc = join(
    root,
    'Resources',
    'default scenery',
    '1200 atc data',
    'Earth nav data',
    'atc.dat',
  );
  const airspace = join(def, 'airspaces', 'airspace.txt');
  return {
    root,
    aptDat,
    customAptDats: customSceneryAptDats(root),
    fixDat,
    navDat: pick('earth_nav.dat'),
    aptMeta: existsSync(pick('earth_aptmeta.dat')) ? pick('earth_aptmeta.dat') : null,
    awyDat: pick('earth_awy.dat'),
    cifpDir: existsSync(join(custom, 'CIFP')) ? join(custom, 'CIFP') : join(def, 'CIFP'),
    atcDat: existsSync(atc) ? atc : null,
    airspace: existsSync(airspace) ? airspace : null,
    usingCustomData: fixDat.startsWith(custom),
  };
}

/** Enabled scenery packs with their own apt.dat, ordered lowest priority first. */
export function customSceneryAptDats(root: string): string[] {
  const ini = join(root, 'Custom Scenery', 'scenery_packs.ini');
  if (!existsSync(ini)) return [];
  const packs: string[] = [];
  for (const line of readFileSync(ini, 'utf8').split(/\r?\n/)) {
    const m = /^SCENERY_PACK\s+(.+?)\/?\s*$/.exec(line);
    if (!m || !m[1] || m[1].startsWith('*')) continue; // *GLOBAL_AIRPORTS* marker etc.
    const dir = m[1].startsWith('/') || /^[A-Za-z]:/.test(m[1]) ? m[1] : join(root, m[1]);
    const apt = join(dir, 'Earth nav data', 'apt.dat');
    if (existsSync(apt)) packs.push(apt);
  }
  return packs.reverse(); // ini lists highest priority first
}

/** Known default install locations, for first-run discovery. */
export function candidateXPlaneRoots(home: string, platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    return [
      join(home, 'Library/Application Support/Steam/steamapps/common/X-Plane 12'),
      join(home, 'X-Plane 12'),
      join(home, 'Desktop/X-Plane 12'),
      '/Applications/X-Plane 12',
    ];
  }
  if (platform === 'win32') {
    return [
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\X-Plane 12',
      'C:\\X-Plane 12',
      join(home, 'Desktop', 'X-Plane 12'),
    ];
  }
  return [join(home, '.steam/steam/steamapps/common/X-Plane 12'), join(home, 'X-Plane 12')];
}
