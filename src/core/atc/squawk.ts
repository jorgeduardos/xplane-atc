// Discrete transponder code allocation. Codes are 4 octal digits. Never
// assigned: the emergency codes 7500/7600/7700, VFR 1200, 0000 and 7777, and
// any code ending in "00" (non-discrete). ATC_ENGINE §3.

const NEVER = new Set(['0000', '1200', '7500', '7600', '7700', '7777']);

export function isAssignableSquawk(code: string): boolean {
  return /^[0-7]{4}$/.test(code) && !NEVER.has(code) && !code.endsWith('00');
}

/** `random` returns [0, 1). Injected so tests are deterministic. */
export function allocateSquawk(
  random: () => number,
  avoid: ReadonlySet<string> = new Set(),
): string {
  for (let i = 0; i < 200; i++) {
    // First digit 1-6 keeps clear of the 0xxx and 7xxx blocks.
    const code =
      String(1 + Math.floor(random() * 6)) +
      [0, 1, 2].map(() => String(Math.floor(random() * 8))).join('');
    if (isAssignableSquawk(code) && !avoid.has(code)) return code;
  }
  throw new Error('could not allocate a squawk code');
}
