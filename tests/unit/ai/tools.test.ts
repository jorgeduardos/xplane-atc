import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { READ_TOOLS } from '../../../src/core/ai/tools/read';
import { MAX_TOOL_OUTPUT_CHARS, ToolRouter } from '../../../src/core/ai/tools/router';
import type { ToolContext, ToolResult, ToolSpec } from '../../../src/core/ai/tools/types';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';
import { z } from 'zod';

// Synthetic navdata only (fixtures/navdata-synthetic, invented ZZ* world).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-tools-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function telemetry(over: { stale?: boolean; magVarDeg?: number | null } = {}): NormalizedTelemetry {
  const t = frame({
    seq: 1,
    mono: 1000,
    pos: { lat: -30, lon: -20.05 },
    alt: 2040,
    agl: 2000,
    vs: 512,
    hdg: 90,
    gs: 110,
    onGround: false,
    paused: false,
    stale: over.stale ?? false,
    com1: 125000,
    code: '4521',
    mode: 'alt',
  });
  return {
    ...t,
    motion: { ...t.motion, magVarDeg: over.magVarDeg === undefined ? 5 : over.magVarDeg },
  };
}

function router(t: NormalizedTelemetry | null, withNav = true): ToolRouter {
  const ctx: ToolContext = {
    nowMs: () => Date.UTC(2026, 11, 3, 12),
    telemetry: () => t,
    flight: () => ({ phase: 'enroute_climb', snapshot: null }),
    plan: () => PLAN,
    nav: () => (withNav ? repo : null),
  };
  return new ToolRouter(READ_TOOLS, ctx);
}
const call = (r: ToolRouter, name: string, args: unknown = {}): ToolResult & { data: any } =>
  JSON.parse(r.execute(name, JSON.stringify(args)));

describe('ToolRouter', () => {
  it('offers JSON-schema definitions for read tools only', () => {
    const defs = router(null).definitions();
    expect(defs.map((d) => d.name)).toContain('get_aircraft_state');
    for (const d of defs) {
      expect(d.type).toBe('function');
      expect(d.parameters['type']).toBe('object');
      expect(d.parameters['$schema']).toBeUndefined();
    }
    const wp = defs.find((d) => d.name === 'get_waypoint_information')!;
    expect(wp.parameters['required']).toEqual(['ident']);
  });

  it('rejects untrusted calls with an envelope, never throws', () => {
    const r = router(telemetry());
    expect(JSON.parse(r.execute('fly_the_airplane', '{}')).error?.code).toBe('unknown_tool');
    expect(JSON.parse(r.execute('get_waypoint_information', '{not json')).error?.code).toBe(
      'invalid_arguments',
    );
    expect(
      JSON.parse(r.execute('get_waypoint_information', '{"ident":"ZZ FIX; drop"}')).error?.code,
    ).toBe('invalid_arguments');
    expect(JSON.parse(r.execute('get_aircraft_state', '{"extra":1}')).error?.code).toBe(
      'invalid_arguments',
    );
    expect(JSON.parse(r.execute('get_aircraft_state', 'x'.repeat(5000))).error?.code).toBe(
      'invalid_arguments',
    );
    expect(r.calls.at(-1)).toMatchObject({ name: 'get_aircraft_state', ok: false });
  });

  it('does not offer or run mutation tools when only reads are allowed', () => {
    const mut: ToolSpec = {
      name: 'issue_clearance',
      description: 'x',
      class: 'mutation',
      args: z.object({}),
      run: () => {
        throw new Error('must not run');
      },
    };
    const r = new ToolRouter([mut], {
      nowMs: () => 0,
      telemetry: () => null,
      flight: () => ({ phase: null, snapshot: null }),
      plan: () => null,
      nav: () => null,
    });
    expect(r.definitions()).toEqual([]);
    expect(JSON.parse(r.execute('issue_clearance', '{}')).error?.code).toBe('unknown_tool');
  });

  it('caps oversized output', () => {
    const big: ToolSpec = {
      name: 'big',
      description: 'x',
      class: 'read',
      args: z.object({}),
      run: () => ({
        ok: true,
        data: 'x'.repeat(MAX_TOOL_OUTPUT_CHARS),
        meta: { at: '', sources: [], units: {} },
      }),
    };
    const r = new ToolRouter([big], {
      nowMs: () => 0,
      telemetry: () => null,
      flight: () => ({ phase: null, snapshot: null }),
      plan: () => null,
      nav: () => null,
    });
    expect(JSON.parse(r.execute('big', '{}')).error?.code).toBe('output_too_large');
  });
});

describe('read tools', () => {
  it('get_aircraft_state reports sim values and flags what the sim lacks', () => {
    const r = call(router(telemetry()), 'get_aircraft_state');
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      indicated_altitude_ft: 2040,
      vertical_speed_fpm: 510,
      squawk: '4521',
      transmit_frequency_mhz: '125.000',
      flight_phase: 'enroute_climb',
    });
    expect(r.data.heading_mag_deg).toBeNull();
    expect(r.unavailable).toContainEqual({ field: 'heading_mag_deg', reason: 'sim_not_providing' });
    expect(r.meta.sources).toEqual(['simulator', 'flight_state']);
  });

  it('refuses position answers on stale or missing telemetry (rule 9)', () => {
    expect(call(router(telemetry({ stale: true })), 'get_aircraft_state').error?.code).toBe(
      'telemetry_stale',
    );
    expect(call(router(null), 'get_aircraft_state').error?.code).toBe('no_telemetry');
    const wp = call(router(telemetry({ stale: true })), 'get_airport_information', {
      airport: 'ZZAA',
    });
    expect(wp.ok).toBe(true);
    expect(wp.data.distance_nm).toBeUndefined();
    expect(wp.unavailable).toContainEqual({ field: 'from_aircraft', reason: 'stale' });
  });

  it('get_waypoint_information gives distance and magnetic bearing from the aircraft', () => {
    const r = call(router(telemetry({ magVarDeg: 5 })), 'get_waypoint_information', {
      ident: 'zzv',
    });
    expect(r.data).toMatchObject({ ident: 'ZZV', kind: 'VOR', frequency: '110.300 MHz' });
    expect(r.data.bearing_mag_deg).toBe((r.data.bearing_true_deg - 5 + 360) % 360);
    expect(r.data.distance_nm).toBeGreaterThan(20);
    expect(r.meta.navCycle).toBeDefined();
    const none = call(router(telemetry({ magVarDeg: null })), 'get_waypoint_information', {
      ident: 'ZZV',
    });
    expect(none.data.bearing_mag_deg).toBeNull();
    expect(
      call(router(telemetry()), 'get_waypoint_information', { ident: 'NOSUCH' }).error?.code,
    ).toBe('unknown_identifier');
  });

  it('airport, frequency and approach lookups come from navdata', () => {
    const r = router(telemetry());
    const apt = call(r, 'get_airport_information', { airport: 'ZZAA' });
    expect(apt.data).toMatchObject({ ident: 'ZZAA', name: 'Synthetic Field One' });
    expect(apt.data.runways[0].ends.map((e: { ident: string }) => e.ident)).toEqual(['09', '27']);
    const f = call(r, 'get_airport_frequencies', { airport: 'ZZAA' });
    expect(f.data.frequencies).toContainEqual({ kind: 'tower', name: 'SYN TWR', mhz: '118.000' });
    const ap = call(r, 'get_available_approaches', { airport: 'ZZAA' });
    expect(ap.data.approaches[0]).toMatchObject({ ident: 'R09', transitions: ['ZZIAF'] });
    expect(call(r, 'get_available_approaches', { airport: 'ZZBB' }).unavailable).toEqual([
      { field: 'approaches', reason: 'not_in_navdata' },
    ]);
  });

  it('get_controlling_facility maps position and transmit frequency to facilities', () => {
    const r = call(router(telemetry()), 'get_controlling_facility');
    expect(r.data.airspace_owners.map((o: { name: string }) => o.name)).toEqual([
      'SYNTH TWR',
      'SYNTH APP',
    ]);
    expect(r.data.facility_on_transmit_frequency).toEqual([{ name: 'SYNTH APP', role: 'tracon' }]);
  });

  it('fails cleanly without navdata', () => {
    expect(
      call(router(telemetry(), false), 'get_airport_information', { airport: 'ZZAA' }).error?.code,
    ).toBe('navdata_unavailable');
  });
});
