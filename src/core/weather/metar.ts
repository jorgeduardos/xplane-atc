import { z } from 'zod';

// METAR reports from X-Plane's real-weather download
// (Output/real weather/metar-YYYY-MM-DD-HH.MM.txt). Format, verified on the
// installed files 2026-12-03: blocks of a "YYYY/MM/DD HH:MM" line followed by
// one report line ("KCLL 022253Z 13012KT 10SM FEW040 23/16 A2994 RMK ...").
// Only wind and altimeter are extracted. METAR winds are TRUE north.

export const MetarSchema = z.object({
  icao: z.string().regex(/^[A-Z0-9]{3,4}$/),
  /** Observation time from the block header, UTC epoch ms. */
  observedAtMs: z.number(),
  /** null = variable (VRB). */
  windDirTrueDeg: z.number().min(0).max(360).nullable(),
  windKt: z.number().min(0).max(250),
  gustKt: z.number().min(0).max(300).nullable(),
  altimeterInHg: z.number().min(25).max(33).nullable(),
  raw: z.string().max(300),
});
export type Metar = z.infer<typeof MetarSchema>;

const HPA_PER_INHG = 33.8639;
const WIND = /^(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)$/;

/** Parses one report line; null if it has no usable wind group. Untrusted input. */
export function parseMetarLine(line: string, observedAtMs: number): Metar | null {
  const raw = line.trim().slice(0, 300);
  const tokens = raw.split(/\s+/);
  const icao = tokens[0];
  if (!icao || !/^[A-Z0-9]{3,4}$/.test(icao)) return null;
  let dir: number | null | undefined;
  let kt = 0;
  let gust: number | null = null;
  let alt: number | null = null;
  // Stop at remarks: RMK content is free text.
  for (const t of tokens.slice(1)) {
    if (t === 'RMK') break;
    const w = WIND.exec(t);
    if (w && dir === undefined) {
      const k = w[4] === 'MPS' ? 1.943844 : 1;
      dir = w[1] === 'VRB' ? null : Number(w[1]);
      kt = Number(w[2]) * k;
      gust = w[3] ? Number(w[3]) * k : null;
      continue;
    }
    const a = /^A(\d{4})$/.exec(t);
    if (a && alt === null) alt = Number(a[1]) / 100;
    const q = /^Q(\d{4})$/.exec(t);
    if (q && alt === null) alt = Math.round((Number(q[1]) / HPA_PER_INHG) * 100) / 100;
  }
  if (dir === undefined) return null;
  const r = MetarSchema.safeParse({
    icao,
    observedAtMs,
    windDirTrueDeg: dir,
    windKt: Math.round(kt),
    gustKt: gust === null ? null : Math.round(gust),
    altimeterInHg: alt,
    raw,
  });
  return r.success ? r.data : null;
}

/** Latest report per station from a whole file. Malformed blocks are skipped. */
export function parseMetarFile(text: string): Map<string, Metar> {
  const out = new Map<string, Metar>();
  let at: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const h = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(line.trim());
    if (h) {
      at = Date.UTC(+h[1]!, +h[2]! - 1, +h[3]!, +h[4]!, +h[5]!);
      continue;
    }
    if (at === null || !line.trim()) continue;
    const m = parseMetarLine(line, at);
    if (m && (out.get(m.icao)?.observedAtMs ?? -Infinity) <= m.observedAtMs) out.set(m.icao, m);
    at = null;
  }
  return out;
}
