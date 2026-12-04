// FAA spoken forms (ATC_ENGINE §6). Deterministic: the engine renders
// numbers; the model may only adjust filler around them.

const DIGIT = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'niner'];

const PHONETIC: Record<string, string> = {
  A: 'Alfa',
  B: 'Bravo',
  C: 'Charlie',
  D: 'Delta',
  E: 'Echo',
  F: 'Foxtrot',
  G: 'Golf',
  H: 'Hotel',
  I: 'India',
  J: 'Juliett',
  K: 'Kilo',
  L: 'Lima',
  M: 'Mike',
  N: 'November',
  O: 'Oscar',
  P: 'Papa',
  Q: 'Quebec',
  R: 'Romeo',
  S: 'Sierra',
  T: 'Tango',
  U: 'Uniform',
  V: 'Victor',
  W: 'Whiskey',
  X: 'X-ray',
  Y: 'Yankee',
  Z: 'Zulu',
};

/** "4521" → "four five two one". Letters spelled phonetically. */
export function digits(s: string): string {
  return [...s.toUpperCase()]
    .filter((c) => /[A-Z0-9]/.test(c))
    .map((c) => (/[0-9]/.test(c) ? DIGIT[Number(c)] : PHONETIC[c]))
    .join(' ');
}

/** "N31634" → "November three one six three four". */
export function spokenCallsign(callsign: string): string {
  return digits(callsign);
}

/**
 * Altitudes: 3000 → "three thousand", 3500 → "three thousand five hundred",
 * 10000 → "one zero thousand", 12500 → "one two thousand five hundred",
 * 800 → "eight hundred". At or above 18,000 ft use spokenFlightLevel.
 */
export function spokenAltitude(ft: number): string {
  const r = Math.round(ft / 100) * 100;
  if (r <= 0) return 'surface';
  const th = Math.floor(r / 1000);
  const hu = (r % 1000) / 100;
  const parts: string[] = [];
  if (th > 0) parts.push(`${th >= 10 ? digits(String(th)) : DIGIT[th]} thousand`);
  if (hu > 0) parts.push(`${DIGIT[hu]} hundred`);
  return parts.join(' ');
}

/** 180 → "flight level one eight zero". */
export function spokenFlightLevel(fl: number): string {
  return `flight level ${digits(String(Math.round(fl)).padStart(3, '0'))}`;
}

/** Heading/bearing/course: 90 → "zero niner zero", 0 or 360 → "three six zero". */
export function spokenHeading(deg: number): string {
  const d = Math.round(((deg % 360) + 360) % 360) || 360;
  return digits(String(d).padStart(3, '0'));
}

/** 119700 kHz → "one one niner point seven"; 125025 → "one two five point zero two five". */
export function spokenFrequency(khz: number): string {
  const mhz = Math.floor(khz / 1000);
  let frac = String(khz % 1000).padStart(3, '0');
  frac = frac.replace(/0+$/, '') || '0';
  return `${digits(String(mhz))} point ${digits(frac)}`;
}

/** 30.01 → "three zero zero one". */
export function spokenAltimeter(inHg: number): string {
  return digits(
    Math.round(inHg * 100)
      .toString()
      .padStart(4, '0'),
  );
}

/** Whole miles: 12.4 → "one two miles"; 1 → "one mile". */
export function spokenMiles(nm: number): string {
  const n = Math.max(0, Math.round(nm));
  return `${digits(String(n))} mile${n === 1 ? '' : 's'}`;
}

/** Squawk codes digit by digit: "4521" → "four five two one". */
export function spokenSquawk(code: string): string {
  return digits(code);
}

const NAME_WORDS: Record<string, string> = {
  INTL: 'International',
  RGNL: 'Regional',
  MUNI: 'Municipal',
  FLD: 'Field',
  ARPT: 'Airport',
  CO: 'County',
  EXEC: 'Executive',
  MEM: 'Memorial',
};

/**
 * Airport name as navdata gives it, made sayable: abbreviations expanded,
 * title case, a trailing "Airport" dropped (the template adds it).
 * "Scholes Intl At Galveston" → "Scholes International At Galveston".
 */
export function spokenAirportName(name: string): string {
  const words = name
    .replace(/[^A-Za-z0-9' -]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const up = w.toUpperCase();
      if (NAME_WORDS[up]) return NAME_WORDS[up];
      return w.length <= 1 ? up : up[0] + up.slice(1).toLowerCase();
    });
  while (words.length > 1 && words[words.length - 1] === 'Airport') words.pop();
  return words.join(' ');
}

/** Runway: "17R" → "one seven right", "09" → "niner", "36C" → "three six center". */
export function spokenRunway(ident: string): string {
  const m = /^0?(\d{1,2})([LRC]?)$/.exec(ident.trim().toUpperCase());
  if (!m) return digits(ident);
  const side = { L: ' left', R: ' right', C: ' center', '': '' }[m[2] as 'L' | 'R' | 'C' | ''];
  return `${digits(m[1]!)}${side}`;
}

/**
 * Wind (magnetic, knots): "wind one six zero at eight", "wind variable at
 * four", "wind one three zero at one two gusts two zero"; calm below 3 kt.
 */
export function spokenWind(
  dirMagDeg: number | null,
  kt: number,
  gustKt: number | null = null,
): string {
  const k = Math.round(kt);
  if (k < 3) return 'wind calm';
  const dir = dirMagDeg === null ? 'variable' : spokenHeading(Math.round(dirMagDeg / 10) * 10);
  const g =
    gustKt !== null && Math.round(gustKt) > k ? ` gusts ${digits(String(Math.round(gustKt)))}` : '';
  return `wind ${dir} at ${digits(String(k))}${g}`;
}

const ROLE_WORDS: Record<string, string> = {
  TWR: 'Tower',
  GND: 'Ground',
  DEL: 'Clearance',
  CLNC: 'Clearance',
  CD: 'Clearance',
  APP: 'Approach',
  DEP: 'Departure',
  CTR: 'Center',
  CTAF: 'Traffic',
  UNICOM: 'Unicom',
  TOWER: 'Tower',
  GROUND: 'Ground',
  CLEARANCE: 'Clearance',
  DELIVERY: 'Delivery',
  APPROACH: 'Approach',
  DEPARTURE: 'Departure',
  CENTER: 'Center',
  // Abbreviations seen in the installed apt.dat (surveyed 2026-12-03).
  APCH: 'Approach',
  APPR: 'Approach',
  ARR: 'Approach',
  ARRIVAL: 'Approach',
  CNTR: 'Center',
  CENTRE: 'Center',
  ARTCC: 'Center',
  GRD: 'Ground',
  CLD: 'Clearance',
  RADAR: 'Radar',
  CONTROL: 'Control',
  DIRECTOR: 'Director',
};

/** Tokens that name a function, not a place. */
const NON_PLACE = new Set([
  ...Object.keys(ROLE_WORDS),
  'DEV',
  'ATIS',
  'AWOS',
  'ASOS',
  'INFO',
  'INFORMATION',
  'RADIO',
  'RDO',
  'FREQ',
  'FREQUENCY',
  'STBY',
  'AFIS',
]);
/** Sector numbers ("01", "2") are neither a place nor a function. */
const isFiller = (t: string): boolean => NON_PLACE.has(t) || /^\d+$/.test(t);

/**
 * Cleans an apt.dat frequency name ("HOUSTON APP/ DEP" → "HOUSTON APP/DEP")
 * and puts `place` in front when the name has no place word ("TWR" →
 * "EASTERWOOD TWR", "GND/ CLNC DEV" → "EASTERWOOD GND/CLNC DEV").
 */
export function facilityLabel(raw: string, place: string | null): string {
  const s = raw
    .toUpperCase()
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  const hasPlace = s.split(' ').some((t) => t.split('/').some((p) => p && !isFiller(p)));
  return hasPlace || !place ? s : `${place.toUpperCase()} ${s}`;
}

/**
 * Spoken facility name. atc.dat names carry no role ("HOUSTON", role tracon);
 * apt.dat names usually do ("HOOKS TWR", "HOUSTON APP/DEP", "GND/CLNC").
 * `purpose` picks Departure or Approach for a TRACON or a combined APP/DEP
 * frequency. Only the first function word is spoken ("GND/CLNC DEV" → "Ground").
 */
export function spokenFacility(
  name: string,
  role: string,
  purpose: 'departure' | 'approach' = 'approach',
): string {
  const pd = purpose === 'departure' ? 'Departure' : 'Approach';
  const roleWord: Record<string, string> = {
    tracon: pd,
    approach: pd,
    departure: pd,
    ctr: 'Center',
    twr: 'Tower',
    tower: 'Tower',
    ground: 'Ground',
    delivery: 'Clearance',
  };
  const tokens = name
    .toUpperCase()
    .replace(/\s*\/\s*/g, '/')
    .split(/\s+/)
    .filter(Boolean);
  const out: string[] = [];
  let spokenRole: string | null = null;
  for (const tok of tokens) {
    const parts = tok.split('/').filter(Boolean);
    const funcs = parts.map((p) => ROLE_WORDS[p]).filter((x): x is string => !!x);
    if (funcs.length && funcs.length === parts.length) {
      if (spokenRole) continue; // "GND/CLNC DEV": first function only
      const isAppDep = funcs.includes('Approach') && funcs.includes('Departure');
      spokenRole = isAppDep ? pd : (funcs.find((f) => f === roleWord[role]) ?? funcs[0]!);
      out.push(spokenRole);
    } else if (isFiller(tok)) {
      continue; // e.g. "DEV"
    } else {
      out.push(tok.length <= 1 ? tok : tok[0] + tok.slice(1).toLowerCase());
    }
  }
  if (!spokenRole && roleWord[role]) out.push(roleWord[role]);
  return out.join(' ');
}
