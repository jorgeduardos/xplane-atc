import { describe, expect, it } from 'vitest';
import {
  angleDiffDeg,
  formatSquawk,
  metersToFeet,
  mpsToKnots,
  normalizeDeg,
  pascalsToInHg,
} from '../../src/shared/units';

describe('units', () => {
  it('converts', () => {
    expect(metersToFeet(1000)).toBeCloseTo(3280.84, 2);
    expect(mpsToKnots(51.4444)).toBeCloseTo(100, 2);
    expect(pascalsToInHg(101325)).toBeCloseTo(29.92, 2);
  });
  it('normalizes angles', () => {
    expect(normalizeDeg(-10)).toBe(350);
    expect(normalizeDeg(720)).toBe(0);
    expect(angleDiffDeg(10, 350)).toBe(20);
    expect(angleDiffDeg(350, 10)).toBe(-20);
    expect(angleDiffDeg(180, 0)).toBe(180);
  });
  it('formats squawk codes as octal digits', () => {
    expect(formatSquawk(1200)).toBe('1200');
    expect(formatSquawk(21)).toBe('0021');
    expect(formatSquawk(7700)).toBe('7700');
    expect(formatSquawk(1280)).toBeNull(); // 8 is not octal
    expect(formatSquawk(10000)).toBeNull();
    expect(formatSquawk(12.5)).toBeNull();
  });
});
