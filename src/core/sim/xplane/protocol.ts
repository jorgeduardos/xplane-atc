import { z } from 'zod';

// X-Plane local Web API message shapes (docs: developer.x-plane.com/article/x-plane-web-api/).
// Inbound payloads are untrusted and validated here.

export const CapabilitiesSchema = z.object({
  api: z.object({ versions: z.array(z.string()) }),
  'x-plane': z.object({ version: z.string() }).partial().optional(),
});

export const DataRefInfoSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  value_type: z.string(),
});
export const DataRefListSchema = z.object({ data: z.array(DataRefInfoSchema) });
export const CountSchema = z.object({ data: z.number().int() });

export const CommandInfoSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().optional(),
});
export const CommandListSchema = z.object({ data: z.array(CommandInfoSchema) });

export const ApiErrorSchema = z.object({
  error_code: z.string(),
  error_message: z.string().optional(),
});

// Verified live: X-Plane sends `null` for non-finite floats (NaN), and arrays may
// contain nulls. Accept them so one bad value never drops the whole update.
const WsValue = z.union([z.number(), z.array(z.number().nullable()), z.string(), z.null()]);

export const WsInboundSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('result'),
    req_id: z.number().int().optional(),
    success: z.boolean(),
    error_code: z.string().optional(),
    error_message: z.string().optional(),
  }),
  z.object({
    type: z.literal('dataref_update_values'),
    data: z.record(z.string(), WsValue),
  }),
  z.object({
    type: z.literal('command_update_is_active'),
    data: z.record(z.string(), z.boolean()),
  }),
]);
export type WsInbound = z.infer<typeof WsInboundSchema>;

/**
 * The ONLY message types this application may send to X-Plane. Writing
 * datarefs, activating commands or starting flights is deliberately absent
 * (DECISIONS D-011). Enforced in XPlaneWebAdapter and covered by a test.
 */
export const OUTBOUND_WS_ALLOWLIST = new Set([
  'dataref_subscribe_values',
  'dataref_unsubscribe_values',
  'command_subscribe_is_active',
  'command_unsubscribe_is_active',
]);

export interface WsOutbound {
  req_id: number;
  type: string;
  params: Record<string, unknown>;
}

/** Decode a `data`-typed dataref (base64 per docs, or a byte array) into a trimmed string. */
export function decodeDataString(value: unknown): string | null {
  let bytes: Uint8Array | null = null;
  if (typeof value === 'string') {
    try {
      bytes = Uint8Array.from(Buffer.from(value, 'base64'));
    } catch {
      return null;
    }
  } else if (Array.isArray(value) && value.every((v) => typeof v === 'number')) {
    bytes = Uint8Array.from(value as number[]);
  }
  if (!bytes) return null;
  const nul = bytes.indexOf(0);
  const slice = nul >= 0 ? bytes.subarray(0, nul) : bytes;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(slice).trim();
  return text.length > 0 ? text : null;
}
