import { digits, spokenRunway } from './phraseology';

// Approach names: spoken form (FAA JO 7110.65 4-8-1 examples: "cleared ILS
// runway three six approach", "cleared RNAV runway two two approach") and
// matching a pilot's or the model's words ("RNAV 14", "ILS three five",
// "R14") to a CIFP approach. Names come from cifp.approachName(), e.g.
// "RNAV (GPS) Z RWY 14", "LOC BC RWY 35", "VOR-A".

/** Navigation family: RNAV (GPS) and GPS approaches are one family for matching. */
const FAMILIES: [RegExp, string, string][] = [
  // [pattern on the name, family, spoken]
  [/^RNAV \(RNP\)/, 'RNAV', 'RNAV RNP'],
  [/^RNAV \(GPS\)/, 'RNAV', 'RNAV'],
  [/^GPS/, 'RNAV', 'GPS'],
  [/^ILS/, 'ILS', 'ILS'],
  [/^LOC BC/, 'LOC', 'localizer back course'],
  [/^LOC/, 'LOC', 'localizer'],
  [/^LDA/, 'LDA', 'L D A'],
  [/^SDF/, 'SDF', 'S D F'],
  [/^VOR\/DME/, 'VOR', 'VOR DME'],
  [/^VOR/, 'VOR', 'VOR'],
  [/^NDB\/DME/, 'NDB', 'NDB DME'],
  [/^NDB/, 'NDB', 'NDB'],
  [/^TACAN/, 'TACAN', 'TACAN'],
];

export interface ApproachKey {
  family: string | null;
  runway: string | null;
  /** Variant ("Z") or circling letter ("A" in VOR-A). */
  letter: string | null;
}

/** Spoken approach: "RNAV (GPS) Z RWY 14" → "RNAV zulu runway one four", "VOR-A" → "VOR alfa". */
export function spokenApproach(name: string): string {
  const n = name.toUpperCase().trim();
  const fam = FAMILIES.find(([re]) => re.test(n));
  const k = keyOfName(n);
  const head = fam ? fam[2] : n.replace(/\s+RWY.*$/, '');
  const letter = k.letter ? ` ${digits(k.letter).toLowerCase()}` : '';
  const rwy = k.runway ? ` runway ${spokenRunway(k.runway)}` : '';
  return `${head}${letter}${rwy}`;
}

/** Key of a published approach name. */
export function keyOfName(name: string): ApproachKey {
  const n = name.toUpperCase().trim();
  const fam = FAMILIES.find(([re]) => re.test(n))?.[1] ?? null;
  const rwy = /RWY (\d{1,2}[LRC]?)$/.exec(n)?.[1] ?? null;
  const circ = /-([A-Z])$/.exec(n)?.[1] ?? null;
  const variant = /\)?\s([A-Z])\sRWY/.exec(n)?.[1] ?? null;
  return { family: fam, runway: rwy ? normRwy(rwy) : null, letter: circ ?? variant };
}

const WORD_DIGITS: Record<string, string> = {
  ZERO: '0',
  ONE: '1',
  TWO: '2',
  THREE: '3',
  FOUR: '4',
  FIVE: '5',
  SIX: '6',
  SEVEN: '7',
  EIGHT: '8',
  NINE: '9',
  NINER: '9',
};
const SIDE: Record<string, string> = { LEFT: 'L', RIGHT: 'R', CENTER: 'C' };
const normRwy = (r: string): string => r.replace(/^0+(?=\d)/, '');

/**
 * Key of free words: "RNAV 14", "rnav runway one four", "ILS 35",
 * "localizer back course 35", "VOR alfa". Spoken digits are folded.
 */
export function keyOfWords(text: string): ApproachKey {
  let t = ` ${text.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')} `;
  for (const [w, d] of Object.entries(WORD_DIGITS))
    t = t.replace(new RegExp(` ${w}(?= )`, 'g'), ` ${d}`);
  t = t.replace(/(\d) (?=\d)/g, '$1'); // "1 4" → "14"
  for (const [w, s] of Object.entries(SIDE))
    t = t.replace(new RegExp(`(\\d) ${w}(?= )`, 'g'), `$1${s}`);
  const family = /\bRNAV\b|\bGPS\b|\bRNP\b/.test(t)
    ? 'RNAV'
    : /\bILS\b/.test(t)
      ? 'ILS'
      : /\bLOC\b|\bLOCALIZER\b/.test(t)
        ? 'LOC'
        : /\bLDA\b/.test(t)
          ? 'LDA'
          : /\bSDF\b/.test(t)
            ? 'SDF'
            : /\bVOR\b/.test(t)
              ? 'VOR'
              : /\bNDB\b/.test(t)
                ? 'NDB'
                : /\bTACAN\b/.test(t)
                  ? 'TACAN'
                  : null;
  const rwy = /\b(\d{1,2}[LRC]?)\b/.exec(t)?.[1] ?? null;
  const phon =
    /\b(ALFA|ALPHA|BRAVO|CHARLIE|DELTA|ECHO|FOXTROT|GOLF|HOTEL|JULIETT?|KILO|LIMA|MIKE|NOVEMBER|OSCAR|PAPA|QUEBEC|ROMEO|SIERRA|TANGO|UNIFORM|VICTOR|WHISKEY|XRAY|YANKEE|ZULU)\b/.exec(
      t,
    )?.[1];
  const letter = phon
    ? phon[0]!
    : (/ ([A-Z]) /.exec(t.replace(/ (RNAV|GPS|ILS|LOC|VOR|NDB|RWY|RUNWAY) /g, ' '))?.[1] ?? null);
  return {
    family,
    runway: rwy && Number(rwy.replace(/\D/g, '')) <= 36 ? normRwy(rwy) : null,
    letter,
  };
}

/**
 * Does `heard` name the approach `name`? The runway must match when the
 * approach has one; a family or letter, when heard, must match too.
 */
export function wordsMatchApproach(heard: string, name: string): boolean {
  const h = keyOfWords(heard);
  const a = keyOfName(name);
  if (a.runway && h.runway !== a.runway) return false;
  if (!a.runway && (!h.letter || h.letter !== a.letter)) return false;
  if (h.family && a.family && h.family !== a.family) return false;
  if (a.runway && h.letter && a.letter && h.letter !== a.letter) return false;
  return true;
}
