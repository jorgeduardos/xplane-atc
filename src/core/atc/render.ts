import {
  spokenAltitude,
  spokenCallsign,
  spokenFrequency,
  spokenHeading,
  spokenMiles,
  spokenRunway,
  spokenSquawk,
} from './phraseology';
import { spokenApproach } from './approach';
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
    case 'approach':
      return spokenApproach(s.name);
    case 'heading':
      return spokenHeading(s.deg);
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
    case 'approach':
      return s.name;
    case 'heading':
      return `heading ${String(s.deg).padStart(3, '0')}`;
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
    case 'altitude': {
      const until = all['until'];
      if (name === 'altitude' && until?.kind === 'fix')
        return `maintain ${spokenSlot(s)} until ${until.ident}`;
      if (name === 'altitude' && all['approach'] && all['heading'])
        return `maintain ${spokenSlot(s)} until established on the final approach course`;
      return `${name === 'expect' ? 'expect' : 'maintain'} ${spokenSlot(s)}`;
    }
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
    case 'approach':
      return `cleared ${spokenSlot(s)} approach`;
    case 'heading':
      return headingPhrase(s);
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

/**
 * Approach clearance from a published fix on the route (7110.65 4-8-1):
 * "November three one six three four, maintain three thousand until FOMAH,
 * cleared RNAV runway one four approach." Without an altitude (re-clearance
 * from a published missed-approach hold): "…, cleared RNAV runway one four approach."
 */
export function renderApproachClearance(
  callsign: string,
  approach: Extract<Slot, { kind: 'approach' }>,
  maintain: {
    alt: Extract<Slot, { kind: 'altitude' }>;
    until: Extract<Slot, { kind: 'fix' }>;
  } | null,
): string {
  const m = maintain ? `maintain ${spokenSlot(maintain.alt)} until ${maintain.until.ident}, ` : '';
  return `${spokenCallsign(callsign)}, ${m}cleared ${spokenSlot(approach)} approach.`;
}

/** Missed approach acknowledgement; tower adds the handoff back to approach. */
export function renderMissedApproach(
  callsign: string,
  handoff: {
    contact: Extract<Slot, { kind: 'contact' }>;
    frequency: Extract<Slot, { kind: 'frequency' }>;
  } | null,
): string {
  const h = handoff ? `, contact ${handoff.contact.spoken} ${spokenSlot(handoff.frequency)}` : '';
  return `${spokenCallsign(callsign)}, roger, fly the published missed approach${h}.`;
}

/** Non-towered destination (7110.65 4-8-8): "radar service terminated, change to advisory frequency approved." */
export function renderAdvisory(callsign: string): string {
  return `${spokenCallsign(callsign)}, radar service terminated, change to advisory frequency approved.`;
}

/** "turn left heading two seven zero" / "fly heading two seven zero". */
export function headingPhrase(h: Extract<Slot, { kind: 'heading' }>): string {
  return `${h.turn ? `turn ${h.turn}` : 'fly'} heading ${spokenSlot(h)}`;
}

const altitudeVerb = (ft: number, currentFt: number | null): string =>
  currentFt === null || Math.abs(currentFt - ft) < 200
    ? 'maintain'
    : currentFt < ft
      ? 'climb and maintain'
      : 'descend and maintain';

/**
 * Positioning vector (7110.65 5-6-2, 5-9-1): "turn left heading two seven
 * zero, descend and maintain two thousand, vectors for RNAV runway one four
 * approach."
 */
export function renderVector(
  callsign: string,
  heading: Extract<Slot, { kind: 'heading' }>,
  alt: Extract<Slot, { kind: 'altitude' }> | null,
  currentFt: number | null,
  approach: Extract<Slot, { kind: 'approach' }>,
): string {
  const parts = [`${spokenCallsign(callsign)}, ${headingPhrase(heading)}`];
  if (alt) parts.push(`${altitudeVerb(alt.ft, currentFt)} ${spokenSlot(alt)}`);
  parts.push(`vectors for ${spokenSlot(approach)} approach`);
  return `${parts.join(', ')}.`;
}

/**
 * Intercept and approach clearance (7110.65 4-8-1): "four miles from SWANE,
 * turn left heading one two zero, maintain two thousand until established on
 * the final approach course, cleared RNAV runway one four approach."
 */
export function renderVectorApproach(
  callsign: string,
  from: { fix: string; distNm: number },
  heading: Extract<Slot, { kind: 'heading' }>,
  alt: Extract<Slot, { kind: 'altitude' }>,
  currentFt: number | null,
  approach: Extract<Slot, { kind: 'approach' }>,
): string {
  return `${spokenCallsign(callsign)}, ${spokenMiles(from.distNm)} from ${from.fix}, ${headingPhrase(heading)}, ${altitudeVerb(alt.ft, currentFt)} ${spokenSlot(alt)} until established on the final approach course, cleared ${spokenSlot(approach)} approach.`;
}
