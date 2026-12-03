import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agedTelemetry, freqTag, frequencyOwner, radarTag } from '../../../src/core/ai/context';
import { ATC_INSTRUCTIONS } from '../../../src/core/ai/prompt';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-ctx-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function tel(
  com1: number,
  o: Partial<{ stale: boolean; lat: number; lon: number }> = {},
): NormalizedTelemetry {
  const t = frame({
    seq: 1,
    mono: 1000,
    pos: { lat: o.lat ?? -30, lon: o.lon ?? -20.05 },
    alt: 3012,
    agl: 2950,
    vs: -480,
    hdg: 270,
    gs: 105,
    onGround: false,
    paused: false,
    stale: o.stale ?? false,
    com1,
    code: '4521',
    mode: 'alt',
  });
  return {
    ...t,
    t: { ...t.t, simZuluSec: 13 * 3600 + 5 * 60 },
    motion: { ...t.motion, headingMagDeg: 275, magVarDeg: -5 },
    radios: { ...t.radios, altimeterInHg: 30.01 },
  };
}

describe('[FREQ]', () => {
  it('maps the transmit frequency to an atc.dat facility, then airport services, else nobody', () => {
    expect(frequencyOwner(repo, tel(125000)).owner).toMatchObject({
      name: 'SYNTH APP',
      role: 'tracon',
    });
    // 121.000 is only ZZAA ground in apt.dat
    expect(frequencyOwner(repo, tel(121000)).owner).toMatchObject({
      name: 'SYN GND',
      kind: 'airport',
    });
    expect(frequencyOwner(repo, tel(133330)).owner).toBeNull();
    // far away: the facility is out of range
    expect(frequencyOwner(repo, tel(125000, { lat: -40, lon: -20 })).owner).toBeNull();
  });

  it('renders the tag', () => {
    const { khz, owner } = frequencyOwner(repo, tel(125000));
    expect(freqTag(khz, owner)).toBe(
      '[FREQ 125.000 → SYNTH APP (tracon)] Answer only as this facility.',
    );
    expect(freqTag(133330, null)).toContain('Stay silent');
  });
});

describe('[RADAR]', () => {
  it('is a compact one-line picture from sim, plan and flight state', () => {
    const s = radarTag({
      t: tel(125000),
      phase: 'cruise',
      plan: PLAN,
      snapshot: {
        phase: 'cruise',
        simMs: 0,
        pos: { lat: -30, lon: -20.05 },
        altFt: 3012,
        aglFt: 2950,
        vsFpm: -480,
        gsKt: 105,
        trackTrueDeg: 270,
        onGround: false,
        runway: null,
        distDepNm: 3,
        distDestNm: 60.2,
        nextWaypoint: 'QQMID',
        nextApproachFix: null,
      },
    });
    expect(s).toMatch(/^\[RADAR 1305Z\] /);
    expect(s).toContain('3010 ft indicated (altimeter set 30.01)');
    expect(s).toContain('hdg 275° mag');
    expect(s).toContain('vs −500 fpm');
    expect(s).toContain('squawk 4521 alt');
    expect(s).toMatch(/next QQMID \d+\.\d nm bearing \d{3}° mag/);
    expect(s).toContain('ZZBB 60.2 nm');
    expect(s.length).toBeLessThan(400);
  });

  it('withholds position when stale or missing (rule 9)', () => {
    const s = radarTag({
      t: tel(125000, { stale: true }),
      phase: null,
      plan: PLAN,
      snapshot: null,
    });
    expect(s).toContain('stale');
    expect(s).not.toMatch(/ft indicated/);
    expect(radarTag({ t: null, phase: null, plan: null, snapshot: null })).toContain(
      'No radar data',
    );
  });
});

describe('agedTelemetry', () => {
  it('marks a frame stale once it is older than the limit', () => {
    const t = tel(125000);
    const at = t.t.epochMs;
    expect(agedTelemetry(t, at + 3000, 3000)).toBe(t);
    const old = agedTelemetry(t, at + 3001, 3000)!;
    expect(old.quality).toMatchObject({ stale: true, ageMs: 3001 });
    expect(t.quality.stale).toBe(false); // input not mutated
    expect(agedTelemetry(null, 0, 3000)).toBeNull();
  });
});

describe('prompt', () => {
  it('contains no real-world frequencies (examples use invented values)', () => {
    // Any "nnn.n" style frequency in the static prompt would be data from memory.
    expect(ATC_INSTRUCTIONS).not.toMatch(/\b1[1-3]\d\.\d{1,3}\b/);
  });
});
