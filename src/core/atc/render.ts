import {
  spokenAltitude,
  spokenCallsign,
  spokenFrequency,
  spokenRunway,
  spokenSquawk,
} from './phraseology';
import type { Clearance, ReadbackResult, Slot } from './types';

// Clearance phraseology (ATC_ENGINE §6). The engine renders every number; the
// model is told to speak the text as given. FAA JO 7110.65 forms: clearance
// items in CRAFT order (4-2-1, 4-3-3), "climb and maintain", "squawk",
// "cleared direct".

/** Spoken form of one slot. */
export function spokenSlot(s: Slot): string {
  switch (s.kind) {
    case 'altitude':
      return spokenAltitude(s.ft);
    case 'squawk':
      return spokenSquawk(s.code);
    case 'frequency':
      return spokenFrequency(s.khz);
    case 'fix':
      return s.ident;
    case 'airport':
      return s.spoken;
    case 'runway':
      return spokenRunway(s.ident);
    case 'contact':
      return s.spoken;
  }
}

/** Slot as plain text for logs, tags and readback comparisons. */
export function slotText(s: Slot): string {
  switch (s.kind) {
    case 'altitude':
      return `${s.ft} ft`;
    case 'squawk':
      return s.code;
    case 'frequency':
      return (s.khz / 1000).toFixed(3);
    case 'fix':
      return s.ident;
    case 'airport':
      return s.icao;
    case 'runway':
      return s.ident;
    case 'contact':
      return s.spoken;
  }
}

export interface IfrClearanceParts {
  callsign: string;
  limit: Extract<Slot, { kind: 'airport' }>;
  /** Route words, e.g. "as filed". */
  route: string;
  altitude: Extract<Slot, { kind: 'altitude' }>;
  /** Expected cruise when higher than the initial altitude. */
  expect: Extract<Slot, { kind: 'altitude' }> | null;
  departure: Extract<Slot, { kind: 'frequency' }> | null;
  squawk: Extract<Slot, { kind: 'squawk' }>;
}

/**
 * "November three one six three four, cleared to Scholes International At
 * Galveston airport as filed, climb and maintain three thousand, departure
 * frequency one one niner point seven, squawk four five two one."
 */
export function renderIfrClearance(p: IfrClearanceParts): string {
  const parts = [
    `${spokenCallsign(p.callsign)}, cleared to ${p.limit.spoken} airport ${p.route}`,
    `climb and maintain ${spokenSlot(p.altitude)}`,
  ];
  if (p.expect) parts.push(`expect ${spokenSlot(p.expect)} one zero minutes after departure`);
  if (p.departure) parts.push(`departure frequency ${spokenSlot(p.departure)}`);
  parts.push(`squawk ${spokenSlot(p.squawk)}`);
  return `${parts.join(', ')}.`;
}

/** Climb/descend wording from the current altitude; "maintain" when level or unknown. */
export function renderAltitude(
  callsign: string,
  alt: Extract<Slot, { kind: 'altitude' }>,
  currentFt: number | null,
): string {
  const verb =
    currentFt === null || Math.abs(currentFt - alt.ft) < 200
      ? 'maintain'
      : currentFt < alt.ft
        ? 'climb and maintain'
        : 'descend and maintain';
  return `${spokenCallsign(callsign)}, ${verb} ${spokenSlot(alt)}.`;
}

export function renderDirect(callsign: string, fix: Extract<Slot, { kind: 'fix' }>): string {
  return `${spokenCallsign(callsign)}, cleared direct ${fix.ident}.`;
}

/** Correction phrase for one slot, e.g. "squawk four five two one". */
export function correctionPhrase(name: string, s: Slot, all: Record<string, Slot> = {}): string {
  switch (s.kind) {
    case 'altitude':
      return `${name === 'expect' ? 'expect' : 'maintain'} ${spokenSlot(s)}`;
    case 'squawk':
      return `squawk ${spokenSlot(s)}`;
    case 'frequency': {
      const c = all['contact'];
      return c?.kind === 'contact'
        ? `contact ${c.spoken} ${spokenSlot(s)}`
        : `departure frequency ${spokenSlot(s)}`;
    }
    case 'fix':
      return `cleared direct ${s.ident}`;
    case 'airport':
      return `cleared to ${s.spoken} airport`;
    case 'runway':
      return `runway ${spokenSlot(s)}`;
    case 'contact':
      return `contact ${s.spoken}`;
  }
}

/** What ATC says after evaluating a readback; null means no reply is needed. */
export function renderReadbackReply(
  callsign: string,
  kind: Clearance['kind'],
  result: ReadbackResult,
  slots: Record<string, Slot>,
): string | null {
  const cs = spokenCallsign(callsign);
  if (result.kind === 'correct')
    return kind === 'ifr_clearance' ? `${cs}, readback correct.` : null;
  const fix = [...result.wrong.map((w) => w.slot), ...result.missing]
    .map((n) => (slots[n] ? correctionPhrase(n, slots[n], slots) : null))
    .filter((x): x is string => x !== null);
  return `${cs}, ${result.wrong.length ? 'negative, ' : ''}${fix.join(', ')}.`;
}

/** "November three one six three four, wind one six zero at eight, runway one seven right, cleared for takeoff." */
export function renderTakeoff(
  callsign: string,
  runway: Extract<Slot, { kind: 'runway' }>,
  wind: string | null,
): string {
  return `${spokenCallsign(callsign)}, ${wind ? `${wind}, ` : ''}runway ${spokenSlot(runway)}, cleared for takeoff.`;
}

export function renderLanding(
  callsign: string,
  runway: Extract<Slot, { kind: 'runway' }>,
  wind: string | null,
): string {
  return `${spokenCallsign(callsign)}, ${wind ? `${wind}, ` : ''}runway ${spokenSlot(runway)}, cleared to land.`;
}

/** "November three one six three four, contact Houston Departure one one niner point seven." */
export function renderContact(
  callsign: string,
  contact: Extract<Slot, { kind: 'contact' }>,
  freq: Extract<Slot, { kind: 'frequency' }>,
): string {
  return `${spokenCallsign(callsign)}, contact ${contact.spoken} ${spokenSlot(freq)}.`;
}
