import { z } from 'zod';
import type { SimSettings, SimSource } from './ipc-contract';

// IPC contract between main and renderer. Every renderer → main payload is
// validated in main with these schemas (renderer is untrusted).

export const SimSourceSchema = z.enum([
  'xplane-web',
  'mock',
  'replay',
]) satisfies z.ZodType<SimSource>;

export const SimSettingsSchema = z.object({
  source: SimSourceSchema,
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9.-]+$/),
  port: z.number().int().min(1).max(65535),
  staleAfterMs: z.number().int().min(300).max(10_000),
  replayPath: z.string().max(4096).nullable(),
  replaySpeed: z.number().min(0.25).max(16),
  mockSpeed: z.number().min(0.25).max(16),
  mockScenario: z.enum(['kdwh-departure', 'kdwh-kgls-rnav14']),
  xplaneRoot: z.string().min(1).max(4096).nullable(),
}) satisfies z.ZodType<SimSettings>;

export const DEFAULT_SIM_SETTINGS: SimSettings = {
  source: 'xplane-web',
  host: 'localhost',
  port: 8086,
  staleAfterMs: 1500,
  replayPath: null,
  replaySpeed: 1,
  mockSpeed: 1,
  mockScenario: 'kdwh-departure',
  xplaneRoot: null,
};

/** Airport identifier typed by the user: X-Plane idents are 3–7 alphanumerics. */
export const AirportIdentSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{2,7}$/);

/** Map viewport request: bounded so one query can't scan the world at high detail. */
export const MapFeaturesRequestSchema = z
  .object({
    minLat: z.number().min(-90).max(90),
    maxLat: z.number().min(-90).max(90),
    minLon: z.number().min(-180).max(180),
    maxLon: z.number().min(-180).max(180),
    zoom: z.number().min(0).max(24),
  })
  .refine(
    (b) => b.minLat <= b.maxLat && b.minLon <= b.maxLon,
    'invalid box (antimeridian boxes must be split)',
  )
  .refine((b) => b.maxLat - b.minLat <= 30 && b.maxLon - b.minLon <= 40, 'box too large');

export const AiTextSchema = z.string().trim().min(1).max(500);
export const PttSchema = z.boolean();
/** 24 kHz mono PCM16; chunks are ~40 ms, cap at 1 s. */
export const PilotAudioSchema = z
  .instanceof(Int16Array)
  .refine((a) => a.length > 0 && a.length <= 24000, 'bad audio chunk');
export const PlaybackSchema = z.object({
  itemId: z.string().max(200).nullable(),
  playedMs: z.number().min(0).max(600_000),
  playing: z.boolean(),
});

export * from './ipc-contract';
