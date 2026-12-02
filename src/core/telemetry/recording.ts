import { createWriteStream, readFileSync, type WriteStream } from 'node:fs';
import { createGzip, gunzipSync, type Gzip } from 'node:zlib';
import { z } from 'zod';
import { RAW_KEYS, type RawKey } from '../sim/datarefs';
import type { CommandEvent, RawFrame, RawValue, SimSourceId } from '../sim/SimAdapter';

// Recording format v1: gzipped NDJSON.
//   line 1: header
//   then:   frame lines carrying only values that changed since the previous frame
//           (dt = ms since recording start, monotonic), and command lines.

export const RECORDING_FORMAT_VERSION = 1;

const RawValueSchema = z.union([z.number(), z.array(z.number()), z.string()]);
const RawKeySchema = z.enum(RAW_KEYS);

export const RecordingHeaderSchema = z.object({
  type: z.literal('header'),
  version: z.literal(RECORDING_FORMAT_VERSION),
  source: z.enum(['xplane-web', 'mock', 'replay']),
  simVersion: z.string().nullable(),
  appVersion: z.string(),
  startedEpochMs: z.number(),
  note: z.string().optional(),
});
export type RecordingHeader = z.infer<typeof RecordingHeaderSchema>;

const FrameLineSchema = z.object({
  type: z.literal('frame'),
  dt: z.number().nonnegative(),
  e: z.number(),
  v: z.partialRecord(RawKeySchema, RawValueSchema.nullable()),
});
const CmdLineSchema = z.object({
  type: z.literal('cmd'),
  dt: z.number().nonnegative(),
  name: z.string(),
  active: z.boolean(),
});
const BodyLineSchema = z.discriminatedUnion('type', [FrameLineSchema, CmdLineSchema]);

export type RecordingEntry =
  | { kind: 'frame'; dt: number; frame: Omit<RawFrame, 'monoMs'> }
  | { kind: 'cmd'; dt: number; name: string; active: boolean };

export interface ParsedRecording {
  header: RecordingHeader;
  entries: RecordingEntry[];
  /** Number of malformed lines skipped. */
  rejected: number;
}

function sameValue(a: RawValue | undefined, b: RawValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

/** Encodes frames as delta lines. Pure; IO lives in TelemetryRecorder. */
export class DeltaEncoder {
  private prev: Partial<Record<RawKey, RawValue>> = {};
  private t0: number | null = null;

  encodeFrame(frame: RawFrame): string {
    if (this.t0 === null) this.t0 = frame.monoMs;
    const v: Partial<Record<RawKey, RawValue | null>> = {};
    for (const key of RAW_KEYS) {
      const cur = frame.values[key];
      const old = this.prev[key];
      if (!sameValue(cur, old)) v[key] = cur ?? null;
    }
    this.prev = { ...frame.values };
    return JSON.stringify({
      type: 'frame',
      dt: round(frame.monoMs - this.t0),
      e: frame.epochMs,
      v,
    });
  }

  encodeCommand(c: CommandEvent): string {
    if (this.t0 === null) this.t0 = c.monoMs;
    return JSON.stringify({
      type: 'cmd',
      dt: round(c.monoMs - this.t0),
      name: c.name,
      active: c.active,
    });
  }
}

const round = (n: number): number => Math.round(n * 10) / 10;

export class TelemetryRecorder {
  private readonly encoder = new DeltaEncoder();
  private readonly gzip: Gzip;
  private readonly file: WriteStream;
  private lines = 0;
  private closed = false;

  constructor(
    readonly path: string,
    header: Omit<RecordingHeader, 'type' | 'version'>,
  ) {
    this.gzip = createGzip();
    this.file = createWriteStream(path);
    this.gzip.pipe(this.file);
    this.write(JSON.stringify({ type: 'header', version: RECORDING_FORMAT_VERSION, ...header }));
  }

  get lineCount(): number {
    return this.lines;
  }

  addFrame(frame: RawFrame): void {
    if (!this.closed) this.write(this.encoder.encodeFrame(frame));
  }

  addCommand(c: CommandEvent): void {
    if (!this.closed) this.write(this.encoder.encodeCommand(c));
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise((resolve, reject) => {
      this.file.on('finish', () => resolve());
      this.file.on('error', reject);
      this.gzip.end();
    });
  }

  private write(line: string): void {
    this.lines += 1;
    this.gzip.write(line + '\n');
  }
}

/** Parse a recording (gzipped or plain NDJSON). Recordings are untrusted input. */
export function parseRecording(buf: Buffer): ParsedRecording {
  const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const text = (isGzip ? gunzipSync(buf) : buf).toString('utf8');
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  const first = lines.shift();
  if (!first) throw new Error('empty recording');
  const header = RecordingHeaderSchema.parse(JSON.parse(first));

  const entries: RecordingEntry[] = [];
  let rejected = 0;
  let state: Partial<Record<RawKey, RawValue>> = {};
  for (const line of lines) {
    let parsed;
    try {
      parsed = BodyLineSchema.safeParse(JSON.parse(line));
    } catch {
      rejected++;
      continue;
    }
    if (!parsed.success) {
      rejected++;
      continue;
    }
    const l = parsed.data;
    if (l.type === 'cmd') {
      entries.push({ kind: 'cmd', dt: l.dt, name: l.name, active: l.active });
      continue;
    }
    const next = { ...state };
    for (const [k, val] of Object.entries(l.v) as [RawKey, RawValue | null][]) {
      if (val === null) delete next[k];
      else next[k] = val;
    }
    state = next;
    entries.push({ kind: 'frame', dt: l.dt, frame: { epochMs: l.e, values: next } });
  }
  return { header, entries, rejected };
}

export function readRecording(path: string): ParsedRecording {
  return parseRecording(readFileSync(path));
}

export type { SimSourceId };
