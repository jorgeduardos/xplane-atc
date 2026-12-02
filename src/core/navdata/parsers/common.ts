/** Split a whitespace-delimited record line. */
export function fields(line: string): string[] {
  return line.trim().split(/\s+/);
}

export function num(s: string | undefined): number | null {
  if (s === undefined || s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * X-Plane header: line 1 "I"/"A", line 2 "<version> Version - data cycle 2406, ...".
 */
export function parseHeader(line2: string): { version: number | null; cycle: string | null } {
  const v = /^(\d{3,4})\s/.exec(line2);
  const c = /data cycle (\d{4})/.exec(line2);
  return { version: v ? Number(v[1]) : null, cycle: c ? (c[1] ?? null) : null };
}

/**
 * Frequencies stored in 10 kHz units (e.g. atc.dat FREQ 12667, legacy apt.dat
 * 50-56 rows) drop the last digit of 25 kHz channels: 126.67 means 126.675.
 * Converts to kHz on the nearest valid 25 kHz channel.
 */
export function tenKhzToKhz(v: number): number {
  const khz = v * 10;
  return khz % 25 === 0 ? khz : khz + 5;
}
