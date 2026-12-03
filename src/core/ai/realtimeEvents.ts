import { z } from 'zod';

// Server events consumed by OpenAIRealtimeProvider (field names verified,
// OPENAI_INTEGRATION §13). Validated at the boundary (CLAUDE.md rule 6);
// unknown event types are ignored, malformed known ones are reported.

const Tokens = z.number().int().nonnegative().optional();
const Usage = z
  .object({
    input_tokens: Tokens,
    output_tokens: Tokens,
    input_token_details: z
      .object({
        text_tokens: Tokens,
        audio_tokens: Tokens,
        image_tokens: Tokens,
        cached_tokens: Tokens,
        cached_tokens_details: z
          .object({ text_tokens: Tokens, audio_tokens: Tokens, image_tokens: Tokens })
          .partial()
          .optional(),
      })
      .partial()
      .optional(),
    output_token_details: z
      .object({ text_tokens: Tokens, audio_tokens: Tokens })
      .partial()
      .optional(),
  })
  .partial();

const Id = z.string().min(1).max(200);

export const ServerEventSchemas = {
  'session.created': z.object({ session: z.object({ id: Id.optional() }).loose() }),
  'session.updated': z.object({}).loose(),
  error: z.object({
    error: z
      .object({
        type: z.string().optional(),
        code: z.string().nullable().optional(),
        message: z.string().max(2000).optional(),
      })
      .loose(),
  }),
  'response.created': z.object({ response: z.object({ id: Id }).loose() }),
  'response.output_item.added': z.object({
    item: z.object({ id: Id.optional(), type: z.string(), role: z.string().optional() }).loose(),
  }),
  'response.output_audio.delta': z.object({ item_id: Id, delta: z.string().max(4_000_000) }),
  'response.output_audio_transcript.delta': z.object({
    item_id: Id,
    delta: z.string().max(20_000),
  }),
  'response.output_audio_transcript.done': z.object({
    item_id: Id,
    transcript: z.string().max(20_000),
  }),
  'response.output_text.done': z.object({ item_id: Id, text: z.string().max(20_000) }),
  'response.function_call_arguments.done': z.object({
    call_id: Id,
    name: z.string().max(128),
    arguments: z.string().max(20_000),
  }),
  'response.done': z.object({
    response: z
      .object({
        id: Id.optional(),
        status: z.string().optional(),
        usage: Usage.nullable().optional(),
      })
      .loose(),
  }),
  'conversation.item.input_audio_transcription.completed': z.object({
    item_id: Id,
    transcript: z.string().max(20_000),
    usage: z
      .union([
        z
          .object({ type: z.literal('tokens'), input_tokens: Tokens, output_tokens: Tokens })
          .loose(),
        z.object({ type: z.literal('duration'), seconds: z.number().nonnegative() }).loose(),
      ])
      .optional(),
  }),
  'conversation.item.input_audio_transcription.failed': z.object({ item_id: Id }).loose(),
  'input_audio_buffer.committed': z.object({ item_id: Id }).loose(),
} as const;

export type ServerEventType = keyof typeof ServerEventSchemas;
export type ServerEvent<K extends ServerEventType> = z.infer<(typeof ServerEventSchemas)[K]>;

export function isKnownEvent(t: string): t is ServerEventType {
  return Object.prototype.hasOwnProperty.call(ServerEventSchemas, t);
}
