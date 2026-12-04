import { describe, expect, it } from 'vitest';
import { OpenAIRealtimeProvider } from '../../../src/core/ai/OpenAIRealtimeProvider';
import { PricingTableSchema } from '../../../src/core/ai/pricing';
import type { RealtimeSocket, TranscriptEntry } from '../../../src/core/ai/provider';
import { READ_TOOLS } from '../../../src/core/ai/tools/read';
import { ToolRouter } from '../../../src/core/ai/tools/router';
import type { ToolSpec } from '../../../src/core/ai/tools/types';
import { z } from 'zod';
import type { UsageRecord } from '../../../src/core/ai/usage';

// Scripted fake server: no network. Event shapes follow the verified API
// reference (OPENAI_INTEGRATION §13).

class FakeSocket implements RealtimeSocket {
  sent: Record<string, any>[] = [];
  closed = false;
  private msg: (d: string) => void = () => {};
  private cls: (c: number, r: string) => void = () => {};
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(d: string): void {
    this.sent.push(JSON.parse(d));
  }
  close(): void {
    this.closed = true;
    this.cls(1000, '');
  }
  onOpen(): void {}
  onMessage(cb: (d: string) => void): void {
    this.msg = cb;
  }
  onClose(cb: (c: number, r: string) => void): void {
    this.cls = cb;
  }
  onError(): void {}
  server(ev: Record<string, unknown>): void {
    this.msg(JSON.stringify(ev));
  }
  types(): string[] {
    return this.sent.map((e) => e['type']);
  }
}

const PRICING = PricingTableSchema.parse({
  version: 'test',
  realtime: {
    m: { audioIn: 10, audioCached: 1, audioOut: 20, textIn: 2, textCached: 0.5, textOut: 4 },
  },
  transcription: { tr: { perMinute: 0.6 } },
});

async function setup(opts: { allow?: () => boolean; tools?: ToolSpec[] } = {}) {
  let now = 1_000;
  let id = 0;
  let sock!: FakeSocket;
  const router = new ToolRouter(opts.tools ?? READ_TOOLS, {
    nowMs: () => now,
    telemetry: () => null,
    flight: () => ({ phase: null, snapshot: null }),
    plan: () => null,
    nav: () => null,
  });
  const p = new OpenAIRealtimeProvider({
    socket: (url, headers) => (sock = new FakeSocket(url, headers)),
    apiKey: async () => 'sk-test-0000000000000000000000',
    model: 'm',
    voice: 'cedar',
    transcriptionModel: 'tr',
    instructions: 'INSTR',
    router,
    pricing: () => PRICING,
    gate: { allows: opts.allow ?? (() => true) },
    nowMs: () => now,
    newId: () => `id${++id}`,
  });
  const transcripts: TranscriptEntry[] = [];
  const usage: UsageRecord[] = [];
  const errors: string[] = [];
  p.transcript.on((t) => transcripts.push(t));
  p.usage.on((u) => usage.push(u));
  p.errors.on((e) => errors.push(e));
  const connected = p.connect();
  await flush(); // key is read asynchronously before the socket opens
  sock.server({ type: 'session.created', session: { id: 'sess_1' } });
  sock.server({ type: 'session.updated', session: {} });
  return {
    p,
    sock: () => sock,
    connected,
    transcripts,
    usage,
    errors,
    advance: (ms: number) => (now += ms),
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const CTX = { items: ['[RADAR] r', '[FREQ 125.000 → X (tracon)]'], facility: 'X', respond: true };

describe('OpenAIRealtimeProvider', () => {
  it('connects with the key header and configures a push-to-talk session', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    expect(sock.url).toBe('wss://api.openai.com/v1/realtime?model=m');
    expect(sock.headers).toEqual({ Authorization: 'Bearer sk-test-0000000000000000000000' });
    expect(sock.headers['OpenAI-Beta']).toBeUndefined();
    const upd = sock.sent[0]!;
    expect(upd['type']).toBe('session.update');
    expect(upd['session']).toMatchObject({
      type: 'realtime',
      output_modalities: ['audio'],
      instructions: 'INSTR',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: null,
          transcription: { model: 'tr' },
        },
        output: { voice: 'cedar' },
      },
    });
    expect(upd['session'].model).toBeUndefined();
    expect(upd['session'].tools.length).toBe(READ_TOOLS.length);
    expect(s.p.current()).toMatchObject({ kind: 'ready', model: 'm' });
  });

  it('pilot turn: context items before the audio commit, then one response', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    sock.sent = [];
    expect(s.p.beginPilotTransmission(null)).toBe(true);
    const pcm = new Int16Array(2400);
    pcm.set([1, -2, 3]);
    s.p.appendPilotAudio(pcm);
    s.advance(1200);
    expect(s.p.endPilotTransmission(CTX)).toBe('sent');
    expect(sock.types()).toEqual([
      'input_audio_buffer.clear',
      'input_audio_buffer.append',
      'conversation.item.create',
      'conversation.item.create',
      'input_audio_buffer.commit',
      'response.create',
    ]);
    expect(sock.sent[1]!['audio']).toBe(Buffer.from(pcm.buffer).toString('base64'));
    expect(sock.sent[2]!['item']).toEqual({
      type: 'message',
      role: 'system',
      content: [{ type: 'input_text', text: '[RADAR] r' }],
    });
  });

  it('discards key clicks and sends nothing outside a transmission', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    sock.sent = [];
    s.p.appendPilotAudio(new Int16Array([1]));
    expect(sock.sent).toEqual([]);
    s.p.beginPilotTransmission(null);
    s.advance(100);
    expect(s.p.endPilotTransmission(CTX)).toBe('too_short');
    expect(sock.types()).toEqual(['input_audio_buffer.clear', 'input_audio_buffer.clear']);
  });

  it('PTT held with no microphone audio: clears the buffer, never commits (API needs 100 ms)', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    sock.sent = [];
    s.p.beginPilotTransmission(null);
    s.p.appendPilotAudio(new Int16Array(2399)); // 99.96 ms
    s.advance(1500);
    expect(s.p.endPilotTransmission(CTX)).toBe('no_audio');
    expect(sock.types()).not.toContain('input_audio_buffer.commit');
    expect(sock.types()).not.toContain('response.create');
    expect(sock.types().at(-1)).toBe('input_audio_buffer.clear');
  });

  it('no facility on frequency: commit as a note, no response', async () => {
    const s = await setup();
    await s.connected;
    s.sock().sent = [];
    s.p.beginPilotTransmission(null);
    s.p.appendPilotAudio(new Int16Array(4800));
    s.advance(800);
    expect(s.p.endPilotTransmission({ ...CTX, respond: false })).toBe('note_only');
    expect(s.sock().types()).not.toContain('response.create');
  });

  it('interrupting ATC cancels and truncates to what was heard', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    s.p.sendPilotText('say altitude', CTX);
    sock.server({ type: 'response.created', response: { id: 'r1' } });
    sock.sent = [];
    s.p.beginPilotTransmission({ itemId: 'item_atc', ms: 1234.4 });
    expect(sock.sent.slice(0, 2)).toEqual([
      { type: 'response.cancel' },
      {
        type: 'conversation.item.truncate',
        item_id: 'item_atc',
        content_index: 0,
        audio_end_ms: 1234,
      },
    ]);
  });

  it('runs tool calls through the router and asks for one follow-up response', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    s.p.sendPilotText('say altitude', CTX);
    sock.server({ type: 'response.created', response: { id: 'r1' } });
    sock.sent = [];
    sock.server({
      type: 'response.function_call_arguments.done',
      call_id: 'c1',
      name: 'get_aircraft_state',
      arguments: '{}',
      item_id: 'fc1',
      output_index: 0,
      response_id: 'r1',
    });
    const out = sock.sent[0]!;
    expect(out['item']).toMatchObject({ type: 'function_call_output', call_id: 'c1' });
    expect(JSON.parse(out['item'].output).error.code).toBe('no_telemetry');
    expect(sock.types()).not.toContain('response.create'); // not while r1 is active
    sock.server({
      type: 'response.done',
      response: { id: 'r1', status: 'completed', usage: null },
    });
    expect(sock.types()).toEqual(['conversation.item.create', 'response.create']);
  });

  it('a tool result with end_turn (correct readback) gets no follow-up response', async () => {
    const quiet: ToolSpec = {
      name: 'quiet',
      class: 'read',
      description: 'test',
      args: z.object({}).strict(),
      run: () => ({
        ok: true,
        data: { say: null },
        end_turn: true,
        meta: { at: '', sources: [], units: {} },
      }),
    } as never;
    const s = await setup({ tools: [quiet] });
    await s.connected;
    const sock = s.sock();
    s.p.sendPilotText('maintain 3000', CTX);
    sock.server({ type: 'response.created', response: { id: 'r1' } });
    sock.sent = [];
    sock.server({
      type: 'response.function_call_arguments.done',
      call_id: 'c1',
      name: 'quiet',
      arguments: '{}',
    });
    sock.server({ type: 'response.done', response: { id: 'r1', usage: null } });
    expect(sock.types()).toEqual(['conversation.item.create']); // output recorded, nothing spoken
  });

  it('caps tool rounds per turn', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    s.p.sendPilotText('loop', CTX);
    for (let i = 0; i < 6; i++) {
      sock.server({ type: 'response.created', response: { id: `r${i}` } });
      sock.server({
        type: 'response.function_call_arguments.done',
        call_id: `c${i}`,
        name: 'get_flight_plan',
        arguments: '{}',
      });
      sock.server({ type: 'response.done', response: { id: `r${i}`, usage: null } });
    }
    expect(sock.types().filter((t) => t === 'response.create').length).toBe(4); // 1 + 3 rounds
    expect(s.errors.some((e) => e.includes('tool-call limit'))).toBe(true);
  });

  it('streams ATC audio and transcript; prices usage from response.done', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    const chunks: Int16Array[] = [];
    s.p.audio.on((c) => chunks.push(c.pcm16));
    s.p.sendPilotText('hi', CTX);
    sock.server({ type: 'response.created', response: { id: 'r1' } });
    sock.server({
      type: 'response.output_audio.delta',
      item_id: 'a1',
      delta: Buffer.from(new Int16Array([5, -6]).buffer).toString('base64'),
    });
    sock.server({
      type: 'response.output_audio_transcript.delta',
      item_id: 'a1',
      delta: 'November ',
    });
    sock.server({
      type: 'response.output_audio_transcript.done',
      item_id: 'a1',
      transcript: 'November one',
    });
    sock.server({
      type: 'response.done',
      response: {
        id: 'r1',
        usage: {
          input_token_details: { text_tokens: 1000 },
          output_token_details: { audio_tokens: 100 },
        },
      },
    });
    expect([...chunks[0]!]).toEqual([5, -6]);
    expect(s.transcripts.filter((t) => t.role === 'atc').map((t) => [t.text, t.final])).toEqual([
      ['November ', false],
      ['November one', true],
    ]);
    expect(s.usage[0]!.usd).toBeCloseTo((1000 * 2 + 100 * 20) / 1e6, 12);
  });

  it('transcribes the pilot and prices transcription by measured duration when usage is absent', async () => {
    const s = await setup();
    await s.connected;
    const sock = s.sock();
    s.p.beginPilotTransmission(null);
    s.p.appendPilotAudio(new Int16Array(24000));
    s.advance(3000);
    s.p.endPilotTransmission(CTX);
    sock.server({ type: 'input_audio_buffer.committed', item_id: 'u1' });
    sock.server({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u1',
      transcript: ' say altitude ',
    });
    const pilot = s.transcripts.filter((t) => t.role === 'pilot');
    expect(pilot.at(-1)).toMatchObject({
      id: 'u1',
      text: 'say altitude',
      final: true,
      facility: 'X',
    });
    expect(s.usage.at(-1)).toMatchObject({ kind: 'transcription', seconds: 3 });
    expect(s.usage.at(-1)!.usd).toBeCloseTo(0.03);
  });

  it('budget gate blocks audio and responses', async () => {
    let allow = true;
    const s = await setup({ allow: () => allow });
    await s.connected;
    const sock = s.sock();
    allow = false;
    sock.sent = [];
    expect(s.p.beginPilotTransmission(null)).toBe(false);
    s.p.appendPilotAudio(new Int16Array([1, 2]));
    s.advance(1000);
    expect(s.p.endPilotTransmission(CTX)).toBe('blocked');
    expect(s.p.sendPilotText('x', CTX)).toBe('blocked');
    expect(s.p.requestControllerTransmission('[CONTROLLER TASK] x', CTX)).toBe('blocked');
    expect(sock.types()).not.toContain('input_audio_buffer.append');
    expect(sock.types()).not.toContain('response.create');
  });

  it('a setup error (bad key) is fatal; malformed and unknown events are not', async () => {
    let sock!: FakeSocket;
    const p = new OpenAIRealtimeProvider({
      socket: (u, h) => (sock = new FakeSocket(u, h)),
      apiKey: async () => 'k',
      model: 'm',
      voice: 'cedar',
      transcriptionModel: null,
      instructions: '',
      router: new ToolRouter([], {
        nowMs: () => 0,
        telemetry: () => null,
        flight: () => ({ phase: null, snapshot: null }),
        plan: () => null,
        nav: () => null,
      }),
      pricing: () => PRICING,
      gate: { allows: () => true },
      nowMs: () => 0,
      newId: () => 'x',
    });
    const errs: string[] = [];
    p.errors.on((e) => errs.push(e));
    const c = p.connect();
    await flush();
    sock.server({ type: 'something.new' });
    sock.server({ type: 'response.output_audio.delta' });
    sock.server({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'bad' },
    });
    await c;
    expect(errs).toEqual(['malformed response.output_audio.delta', 'invalid_api_key: bad']);
    expect(p.current()).toMatchObject({ kind: 'error', message: 'invalid_api_key: bad' });
    expect(sock.closed).toBe(true);
  });
});
