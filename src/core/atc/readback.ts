import { wordsMatchApproach } from './approach';
import { slotText } from './render';
import type { ReadbackResult, ReadbackSlots, Slot } from './types';

// Readback evaluation (ATC_ENGINE §4). Compares structured slots the model
// heard against the transmitted clearance. Never fuzzy text matching.

/** Half a 25 kHz channel: 119.7 heard for 119.700 matches, 119.75 does not. */
const FREQ_TOLERANCE_KHZ = 3;

/** "17 R", "17r", "017R" → "17R"; "09" → "9". */
const normRunway = (r: string): string =>
  r
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^0+(?=\d)/, '');

function heardFor(slot: Slot, heard: ReadbackSlots): string | number | null {
  switch (slot.kind) {
    case 'altitude':
      return heard.altitudeFt;
    case 'squawk':
      return heard.squawk;
    case 'frequency':
      return heard.frequencyKhz;
    case 'fix':
      return heard.fix;
    case 'runway':
      return heard.runway;
    case 'approach':
      return heard.approach ?? null;
    case 'heading':
      return heard.headingDeg ?? null;
    case 'airport':
    case 'contact':
      return null; // limit and facility name are not compared
  }
}

function matches(slot: Slot, v: string | number): boolean {
  switch (slot.kind) {
    case 'altitude':
      return typeof v === 'number' && Math.round(v) === slot.ft;
    case 'squawk':
      return String(v) === slot.code;
    case 'frequency':
      return typeof v === 'number' && Math.abs(v - slot.khz) <= FREQ_TOLERANCE_KHZ;
    case 'fix':
      return String(v).toUpperCase() === slot.ident;
    case 'runway':
      return normRunway(String(v)) === normRunway(slot.ident);
    case 'approach':
      return wordsMatchApproach(String(v), slot.name);
    case 'heading':
      return typeof v === 'number' && (Math.round(v) % 360 || 360) === (slot.deg % 360 || 360);
    case 'airport':
    case 'contact':
      return true;
  }
}

export function evaluateReadback(
  slots: Record<string, Slot>,
  required: string[],
  heard: ReadbackSlots,
): ReadbackResult {
  const wrong: { slot: string; heard: string; expected: string }[] = [];
  const missing: string[] = [];
  // Each heard value can satisfy only one slot kind; an altitude readback
  // where two altitude slots exist (initial + expect) checks the initial one.
  for (const name of required) {
    const slot = slots[name];
    if (!slot) continue;
    const v = heardFor(slot, heard);
    if (v === null) missing.push(name);
    else if (!matches(slot, v))
      wrong.push({ slot: name, heard: String(v), expected: slotText(slot) });
  }
  return wrong.length || missing.length
    ? { kind: 'incorrect', wrong, missing }
    : { kind: 'correct' };
}
