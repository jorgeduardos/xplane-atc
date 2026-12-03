import { z } from 'zod';

// Prices are data (userData/pricing.json, seeded from pricing.default.json), never code.

const Rate = z.number().min(0).max(1000);

export const RealtimePriceSchema = z.object({
  audioIn: Rate,
  audioCached: Rate,
  audioOut: Rate,
  textIn: Rate,
  textCached: Rate,
  textOut: Rate,
});
export type RealtimePrice = z.infer<typeof RealtimePriceSchema>;

export const TranscriptionPriceSchema = z.object({
  perMinute: Rate,
  textIn: Rate.optional(),
  textOut: Rate.optional(),
});
export type TranscriptionPrice = z.infer<typeof TranscriptionPriceSchema>;

export const PricingTableSchema = z.object({
  version: z.string().min(1).max(64),
  _source: z.string().max(1000).optional(),
  realtime: z.record(z.string().min(1).max(64), RealtimePriceSchema),
  transcription: z.record(z.string().min(1).max(64), TranscriptionPriceSchema),
});
export type PricingTable = z.infer<typeof PricingTableSchema>;
