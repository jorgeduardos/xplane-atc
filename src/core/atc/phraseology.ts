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
