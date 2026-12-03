import { z } from 'zod';
import { BudgetLimitsSchema } from './budget';

/** Voices listed in the Realtime docs (OPENAI_INTEGRATION §2). */
export const REALTIME_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar',
] as const;

const ModelId = z.string().regex(/^[a-z0-9.-]{3,64}$/);

export const AiSettingsSchema = z.object({
  /** 'off' never opens a connection; 'mock' runs fully offline. */
  provider: z.enum(['off', 'mock', 'openai']),
  model: ModelId,
  voice: z.enum(REALTIME_VOICES),
  /** null disables pilot transcription (D-014 keeps it on by default). */
  transcriptionModel: ModelId.nullable(),
  budget: BudgetLimitsSchema,
  /** KeyboardEvent.code for in-app push-to-talk. */
  pttKey: z.string().regex(/^[A-Za-z0-9]{1,24}$/),
});
export type AiSettings = z.infer<typeof AiSettingsSchema>;

export const DEFAULT_AI_SETTINGS: AiSettings = {
  provider: 'off',
  model: 'gpt-realtime-2.1-mini',
  voice: 'cedar',
  transcriptionModel: 'gpt-4o-mini-transcribe',
  budget: { sessionUsd: 1, dailyUsd: 3, monthlyUsd: 20, warnRatio: 0.8 },
  pttKey: 'Space',
};
