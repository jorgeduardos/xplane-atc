import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiProvider, EndResult, TurnContext } from '../../../src/core/ai/provider';
import { MAX_TRANSMISSION_MS, PttStateMachine } from '../../../src/core/ai/ptt';
import { AiSession, POST_PTT_QUIET_MS, RADAR_LOST_AFTER_MS } from '../../../src/core/ai/session';
import type { ToolContext } from '../../../src/core/ai/tools/types';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import { Emitter } from '../../../src/core/util/emitter';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';

const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-sess-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeProvider implements AiProvider {
  readonly id = 'mock' as const;
  state = new Emitter<any>();
  transcript = new Emitter<any>();
  audio = new Emitter<any>();
  usage = new Emitter<any>();
  errors = new Emitter<string>();
  responseDone = new Emitter<any>();
  calls: [string, unknown][] = [];
  async connect() {}
  close() {}
  current() {
    return { kind: 'ready' } as const as any;
  }
  beginPilotTransmission(played: unknown) {
    this.calls.push(['begin', played]);
    return true;
  }
  appendPilotAudio(p: Int16Array) {
    this.calls.push(['append', p.length]);
  }
  endPilotTransmission(ctx: TurnContext): EndResult {
    this.calls.push(['end', ctx]);
    return ctx.respond ? 'sent' : 'note_only';
  }
  sendPilotText(_t: string, ctx: TurnContext): EndResult {
    this.calls.push(['text', ctx]);
    return 'sent';
  }
  requestControllerTransmission(text: string, ctx: TurnContext): EndResult {
    this.calls.push(['task', { text, ctx }]);
    return 'sent';
  }
}

function setup(atc?: object) {
  let now = 1_000_000;
  let tel: NormalizedTelemetry | null = null;
  const fresh = (com1 = 125000): NormalizedTelemetry => {
    const f = frame({
      seq: 1,
      mono: 0,
      pos: { lat: -30, lon: -20.05 },
      alt: 3000,
      agl: 2950,
      vs: 0,
      hdg: 90,
      gs: 100,
      onGround: false,
      paused: false,
      stale: false,
      com1,
      code: '4521',
      mode: 'alt',
    });
    return { ...f, t: { ...f.t, epochMs: now }, aircraft: { ...f.aircraft, tailNumber: 'N12345' } };
  };
  const ctx: ToolContext = {
    nowMs: () => now,
    telemetry: () => tel,
    flight: () => ({ phase: 'cruise', snapshot: null }),
    plan: () => null,
    nav: () => repo,
    ...(atc ? { atc: () => atc as never } : {}),
  };
  const p = new FakeProvider();
  let id = 0;
  const s = new AiSession(p, ctx, () => `t${++id}`);
  return {
    s,
    p,
    setTel: (t: NormalizedTelemetry | null) => (tel = t),
    fresh,
    advance: (ms: number) => (now += ms),
  };
}

describe('PttStateMachine', () => {
  it('keys on the first source down and unkeys on the last up', () => {
    const m = new PttStateMachine();
    expect(m.set('xplane', true, 0)).toBe('down');
    expect(m.set('app', true, 1)).toBeNull();
    expect(m.set('xplane', false, 2)).toBeNull();
    expect(m.set('app', false, 3)).toBe('up');
    expect(m.set('app', false, 4)).toBeNull();
  });
  it('releases a stuck key', () => {
    const m = new PttStateMachine();
    m.set('xplane', true, 0);
    expect(m.check(MAX_TRANSMISSION_MS)).toBeNull();
    expect(m.check(MAX_TRANSMISSION_MS + 1)).toBe('up');
    expect(m.isKeyed()).toBe(false);
  });
});

describe('AiSession', () => {
  it('a transmission carries [RADAR] and [FREQ] for the facility on frequency', () => {
    const k = setup();
    k.setTel(k.fresh());
    k.s.setPtt('xplane', true);
    k.s.audio(new Int16Array(960));
    k.advance(2000);
    k.s.setPtt('xplane', false);
    k.s.audio(new Int16Array(960)); // after unkey: dropped
    expect(k.p.calls.map((c) => c[0])).toEqual(['begin', 'append', 'end']);
    const ctx = k.p.calls[2]![1] as TurnContext;
    expect(ctx.facility).toBe('SYNTH APP');
    expect(ctx.respond).toBe(true);
    expect(ctx.items[0]).toMatch(/^\[RADAR\] N12345 /);
    expect(ctx.items[1]).toContain('[FREQ 125.000 → SYNTH APP (tracon)]');
  });

  it('no facility on the frequency: no reply requested', () => {
    const k = setup();
    k.setTel(k.fresh(133330));
    k.s.setPtt('app', true);
    k.advance(1000);
    k.s.setPtt('app', false);
    expect((k.p.calls.at(-1)![1] as TurnContext).respond).toBe(false);
  });

  it('keying over ATC truncates at the played position', () => {
    const k = setup();
    k.setTel(k.fresh());
    k.s.setPlayback({ itemId: 'a1', playedMs: 800, playing: true });
    k.s.setPtt('xplane', true);
    expect(k.p.calls[0]).toEqual(['begin', { itemId: 'a1', ms: 800 }]);
  });

  it('scheduler: waits for a clear channel and the right frequency', () => {
    const k = setup();
    k.setTel(k.fresh());
    const facilityKey = repo.facilitiesByFrequency(125000, { lat: -30, lon: -20 })[0]!.facility.id;
    k.s.enqueue({
      reason: 'test',
      facilityKey,
      facilityName: 'SYNTH APP',
      say: 'X',
      expiresAtMs: Infinity,
    });
    k.s.setPtt('app', true);
    k.s.tick();
    k.advance(500);
    k.s.setPtt('app', false);
    k.s.tick(); // within the post-PTT quiet time
    k.advance(POST_PTT_QUIET_MS);
    k.s.setPlayback({ itemId: 'a', playedMs: 0, playing: true });
    k.s.tick(); // ATC audio playing
    k.s.setPlayback({ itemId: 'a', playedMs: 0, playing: false });
    k.setTel(k.fresh(121000)); // pilot switched to another frequency
    k.s.tick();
    expect(k.p.calls.filter((c) => c[0] === 'task')).toEqual([]);
    k.setTel(k.fresh());
    k.s.tick();
    const task = k.p.calls.filter((c) => c[0] === 'task');
    expect(task).toHaveLength(1);
    expect((task[0]![1] as { text: string }).text).toBe(
      '[CONTROLLER TASK] facility=SYNTH APP; reason=test; say: "X"; expect_readback=false',
    );
    expect(k.s.pending()).toEqual([]);
  });

  it('a readback prompt queued while the pilot was talking is dropped when it answers', () => {
    const notes: string[] = [];
    const k = setup({
      notePilotTransmission: () => notes.push('pilot'),
      stateTag: () => '[ATC STATE] test',
      noteAtcSpeech: () => {},
      tick: () => [],
    });
    k.setTel(k.fresh());
    k.s.enqueue({
      reason: 'readback_prompt',
      facilityKey: 'k',
      facilityName: 'n',
      say: 'how do you read?',
      expiresAtMs: Infinity,
    });
    k.s.setPtt('app', true);
    k.s.audio(new Int16Array(960));
    k.advance(1500);
    k.s.setPtt('app', false);
    expect(notes).toEqual(['pilot']);
    expect(k.s.pending().map((t) => t.reason)).toEqual([]);
  });

  it('expired tasks are reported to the engine as never said', () => {
    const dropped: string[] = [];
    const k = setup({
      taskDropped: (t: { reason: string }) => dropped.push(t.reason),
      tick: () => [],
    });
    k.setTel(k.fresh());
    k.s.enqueue({
      reason: 'approach.vectors',
      facilityKey: 'other',
      facilityName: 'n',
      say: 'y',
      expiresAtMs: 0,
    });
    k.s.tick();
    expect(dropped).toEqual(['approach.vectors']);
  });

  it('rotation hands queued tasks to the next session; disconnect drops them', () => {
    const dropped: string[] = [];
    const k = setup({
      taskDropped: (t: { reason: string }) => dropped.push(t.reason),
      tick: () => [],
    });
    k.s.enqueue({
      reason: 'a',
      facilityKey: 'k',
      facilityName: 'n',
      say: 'y',
      expiresAtMs: Infinity,
    });
    expect(k.s.takeTasks().map((t) => t.reason)).toEqual(['a']);
    expect(k.s.pending()).toEqual([]);
    k.s.enqueue({
      reason: 'b',
      facilityKey: 'k',
      facilityName: 'n',
      say: 'y',
      expiresAtMs: Infinity,
    });
    k.s.dropTasks();
    expect(dropped).toEqual(['b']);
  });

  it('tells the engine when ATC audio starts and stops', () => {
    const speech: boolean[] = [];
    const k = setup({ noteAtcSpeech: (p: boolean) => speech.push(p), tick: () => [] });
    k.s.setPlayback({ itemId: 'a', playedMs: 0, playing: true });
    k.s.setPlayback({ itemId: 'a', playedMs: 100, playing: true });
    k.s.setPlayback({ itemId: 'a', playedMs: 900, playing: false });
    expect(speech).toEqual([true, false]);
  });

  it('drops expired tasks', () => {
    const k = setup();
    k.setTel(k.fresh());
    k.s.enqueue({ reason: 'x', facilityKey: 'k', facilityName: 'n', say: 'y', expiresAtMs: 0 });
    k.s.tick();
    expect(k.s.pending()).toEqual([]);
  });

  it('announces radar contact lost once, to the facility the pilot was working', () => {
    const k = setup();
    k.setTel(k.fresh());
    k.s.tick();
    k.s.setPtt('app', true);
    k.advance(1000);
    k.s.setPtt('app', false); // pilot talks to SYNTH APP
    const last = k.fresh();
    k.s.tick();
    // telemetry stops: the last frame stays, its timestamp ages
    k.setTel(last);
    k.advance(RADAR_LOST_AFTER_MS + 1);
    k.s.tick();
    k.s.tick();
    k.advance(5000);
    k.s.tick();
    const tasks = k.p.calls.filter((c) => c[0] === 'task');
    expect(tasks).toHaveLength(1);
    expect((tasks[0]![1] as { text: string }).text).toContain(
      'say: "November one two three four five, radar contact lost."',
    );
    const ctx = (tasks[0]![1] as { ctx: TurnContext }).ctx;
    expect(ctx.items[0]).toContain('Radar data stale');
    expect(ctx.items[0]).not.toMatch(/ft indicated/);
  });

  it('ATC engine: [ATC STATE] on every turn, pilot transmissions noted, engine tasks scheduled', () => {
    const facilityKey = repo.facilitiesByFrequency(125000, { lat: -30, lon: -20 })[0]!.facility.id;
    let noted = 0;
    let drafts = [
      {
        reason: 'altitude.deviation',
        facilityKey,
        facilityName: 'SYNTH APP',
        say: 'N, check altitude.',
        expiresAtMs: Infinity,
        expectReadback: true,
      },
    ];
    const delivered: string[] = [];
    const k = setup({
      stateTag: () => '[ATC STATE] test',
      notePilotTransmission: () => noted++,
      taskDelivered: (t: { reason: string }) => delivered.push(t.reason),
      taskDropped: () => {},
      tick: () => {
        const d = drafts;
        drafts = [];
        return d;
      },
    });
    k.setTel(k.fresh());
    k.s.setPtt('app', true);
    k.advance(1000);
    k.s.setPtt('app', false);
    expect(noted).toBe(1);
    expect((k.p.calls.at(-1)![1] as TurnContext).items[2]).toBe('[ATC STATE] test');
    k.advance(POST_PTT_QUIET_MS);
    k.s.tick();
    const task = k.p.calls.filter((c) => c[0] === 'task');
    expect((task[0]![1] as { text: string }).text).toContain('expect_readback=true');
    expect(delivered).toEqual(['altitude.deviation']);
  });
});
