// Display formatting only. No unit conversion happens here (normalizer owns that).

export const dash = '—';

export function fixed(v: number | null | undefined, digits = 0): string {
  return v === null || v === undefined || !Number.isFinite(v) ? dash : v.toFixed(digits);
}

export function thousands(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v)
    ? dash
    : Math.round(v).toLocaleString('en-US');
}

export function heading(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return dash;
  const h = Math.round(v) % 360;
  return (h === 0 ? 360 : h).toString().padStart(3, '0');
}

export function signed(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return dash;
  const s = v.toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

/** 118400 kHz → "118.400" */
export function freqKhz(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return dash;
  return (v / 1000).toFixed(3);
}

export function latLon(lat: number, lon: number): string {
  const dm = (deg: number, pos: string, neg: string, w: number): string => {
    const a = Math.abs(deg);
    const d = Math.floor(a);
    const m = (a - d) * 60;
    return `${deg >= 0 ? pos : neg}${d.toString().padStart(w, '0')}°${m.toFixed(2).padStart(5, '0')}'`;
  };
  return `${dm(lat, 'N', 'S', 2)} ${dm(lon, 'E', 'W', 3)}`;
}

export function zulu(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return dash;
  const s = Math.floor(sec) % 86400;
  const hh = Math.floor(s / 3600)
    .toString()
    .padStart(2, '0');
  const mm = Math.floor((s % 3600) / 60)
    .toString()
    .padStart(2, '0');
  const ss = (s % 60).toString().padStart(2, '0');
  return `${hh}:${mm}:${ss}Z`;
}

/** 118400 → "118.400"; NDB-range kHz shown as kHz. */
export function formatFreqKhz(khz: number): string {
  return khz >= 100_000 ? (khz / 1000).toFixed(3) : `${khz} kHz`;
}

/**
 * Approximate age of an AIRAC cycle ("2406") in 28-day cycles relative to `now`.
 * Display-only heuristic (cycle boundaries are not exactly year/28), never used for data.
 */
export function airacAgeCycles(cycle: string, now: Date = new Date()): number | null {
  const m = /^(\d{2})(\d{2})$/.exec(cycle);
  if (!m) return null;
  const yy = Number(m[1]);
  const nn = Number(m[2]);
  const start = Date.UTC(now.getUTCFullYear(), 0, 1);
  const doy = Math.floor((now.getTime() - start) / 86_400_000);
  const currentNn = Math.min(13, Math.floor(doy / 28) + 1);
  return ((now.getUTCFullYear() % 100) - yy) * 13 + (currentNn - nn);
}

/** "approach_transition" → "Approach transition" */
export function phaseLabel(p: string | null): string {
  if (!p) return '—';
  const t = p.replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}
