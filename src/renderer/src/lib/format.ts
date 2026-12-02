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
