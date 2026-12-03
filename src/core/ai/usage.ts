import type { PricingTable } from './pricing';

/** `response.done.response.usage` (verified field names, OPENAI_INTEGRATION §13). */
export interface RealtimeUsage {
  input_tokens?: number | undefined;
  output_tokens?: number | undefined;
  input_token_details?:
    | undefined
    | {
        text_tokens?: number | undefined;
        audio_tokens?: number | undefined;
        image_tokens?: number | undefined;
        cached_tokens?: number | undefined;
        cached_tokens_details?:
          | undefined
          | {
              text_tokens?: number | undefined;
              audio_tokens?: number | undefined;
              image_tokens?: number | undefined;
            };
      };
  output_token_details?:
    undefined | { text_tokens?: number | undefined; audio_tokens?: number | undefined };
}

/** `conversation.item.input_audio_transcription.completed.usage` */
export type TranscriptionUsage =
  | { type: 'tokens'; input_tokens?: number | undefined; output_tokens?: number | undefined }
  | { type: 'duration'; seconds: number };

export interface UsageTokens {
  textIn: number;
  textCached: number;
  audioIn: number;
  audioCached: number;
  textOut: number;
  audioOut: number;
}

export interface UsageRecord {
  atMs: number;
  sessionId: string;
  kind: 'response' | 'transcription';
  model: string;
  pricingVersion: string;
  tokens: UsageTokens;
  /** Seconds of transcribed audio when billed by duration. */
  seconds: number;
  usd: number;
  /** false when the model has no price entry: cost unknown, counted as 0 but flagged. */
  priced: boolean;
}

const n = (v: number | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

export function priceResponse(
  usage: RealtimeUsage,
  model: string,
  pricing: PricingTable,
  sessionId: string,
  atMs: number,
): UsageRecord {
  const d = usage.input_token_details ?? {};
  const c = d.cached_tokens_details ?? {};
  const o = usage.output_token_details ?? {};
  // Cached tokens are a subset of input tokens: bill them once, at the cached rate.
  const audioCached = n(c.audio_tokens);
  const textCached = n(c.text_tokens);
  const tokens: UsageTokens = {
    audioIn: Math.max(0, n(d.audio_tokens) - audioCached),
    audioCached,
    textIn: Math.max(0, n(d.text_tokens) - textCached),
    textCached,
    audioOut: n(o.audio_tokens),
    textOut: n(o.text_tokens),
  };
  const p = pricing.realtime[model];
  const usd = p
    ? (tokens.audioIn * p.audioIn +
        tokens.audioCached * p.audioCached +
        tokens.textIn * p.textIn +
        tokens.textCached * p.textCached +
        tokens.audioOut * p.audioOut +
        tokens.textOut * p.textOut) /
      1e6
    : 0;
  return {
    atMs,
    sessionId,
    kind: 'response',
    model,
    pricingVersion: pricing.version,
    tokens,
    seconds: 0,
    usd,
    priced: !!p,
  };
}

export function priceTranscription(
  usage: TranscriptionUsage | undefined,
  model: string,
  pricing: PricingTable,
  sessionId: string,
  atMs: number,
  fallbackSeconds: number,
): UsageRecord {
  const p = pricing.transcription[model];
  const tokens: UsageTokens = {
    audioIn: 0,
    audioCached: 0,
    textIn: 0,
    textCached: 0,
    audioOut: 0,
    textOut: 0,
  };
  let seconds = 0;
  let usd = 0;
  if (usage?.type === 'tokens' && p?.textIn !== undefined && p.textOut !== undefined) {
    tokens.audioIn = n(usage.input_tokens);
    tokens.textOut = n(usage.output_tokens);
    usd = (tokens.audioIn * p.textIn + tokens.textOut * p.textOut) / 1e6;
  } else {
    seconds = usage?.type === 'duration' ? n(usage.seconds) : n(fallbackSeconds);
    usd = p ? (seconds / 60) * p.perMinute : 0;
  }
  return {
    atMs,
    sessionId,
    kind: 'transcription',
    model,
    pricingVersion: pricing.version,
    tokens,
    seconds,
    usd,
    priced: !!p,
  };
}
