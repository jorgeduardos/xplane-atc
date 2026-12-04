import { describe, expect, it } from 'vitest';
import {
  alongTrackNm,
  bearingTrueDeg,
  crossTrackNm,
  descentDistanceNm,
  descentRateFpm,
  destination,
  distanceNm,
  hasPassedFix,
  interceptHeadingTrueDeg,
  pointInPolygon,
  solveWind,
  turnAnticipationNm,
  turnRadiusNm,
} from '../../src/core/geo/geo';
import { angleDiffDeg } from '../../src/shared/units';

const A = { lat: 0, lon: 0 };

describe('great-circle basics', () => {
  it('one degree of latitude ≈ 60 nm, due north', () => {
    const B = { lat: 1, lon: 0 };
    expect(distanceNm(A, B)).toBeCloseTo(60.04, 1);
    expect(bearingTrueDeg(A, B)).toBeCloseTo(0, 6);
    expect(bearingTrueDeg(B, A)).toBeCloseTo(180, 6);
  });

  it('destination is the inverse of distance/bearing', () => {
    const start = { lat: 30.07, lon: -95.55 };
    for (const brg of [0, 45, 137, 222, 359]) {
      const d = destination(start, brg, 25);
      expect(distanceNm(start, d)).toBeCloseTo(25, 6);
      expect(Math.abs(angleDiffDeg(bearingTrueDeg(start, d), brg))).toBeLessThan(1e-4);
    }
  });

  it('handles the antimeridian', () => {
    const p = destination({ lat: 0, lon: 179.9 }, 90, 12);
    expect(p.lon).toBeLessThan(-179.9);
    expect(distanceNm({ lat: 0, lon: 179.9 }, p)).toBeCloseTo(12, 6);
  });
});

describe('cross/along track', () => {
  const start = { lat: 30, lon: -95 };
  const end = destination(start, 90, 20);
  it('signs cross-track right positive, left negative', () => {
    const right = destination(destination(start, 90, 10), 180, 2);
    const left = destination(destination(start, 90, 10), 0, 2);
    expect(crossTrackNm(right, start, end)).toBeCloseTo(2, 2);
    expect(crossTrackNm(left, start, end)).toBeCloseTo(-2, 2);
    expect(alongTrackNm(right, start, end)).toBeCloseTo(10, 2);
  });
  it('detects passing a fix geometrically', () => {
    expect(hasPassedFix(destination(start, 90, 19.5), start, end)).toBe(false);
    expect(hasPassedFix(destination(start, 90, 20.2), start, end)).toBe(true);
    // abeam but offset 3 nm still counts as passed (perpendicular test)
    expect(hasPassedFix(destination(destination(start, 90, 20.2), 0, 3), start, end)).toBe(true);
  });
  it('reports negative along-track when behind the start', () => {
    expect(alongTrackNm(destination(start, 270, 3), start, end)).toBeCloseTo(-3, 2);
  });
});

describe('wind triangle', () => {
  it('no wind → heading = track, gs = tas', () => {
    const s = solveWind(90, 100, 0, 0)!;
    expect(s.headingTrueDeg).toBeCloseTo(90);
    expect(s.groundSpeedKt).toBeCloseTo(100);
  });
  it('direct crosswind from the left needs a left correction', () => {
    const s = solveWind(90, 100, 0, 20)!; // wind from north, track east
    expect(s.wcaDeg).toBeCloseTo(-11.54, 1);
    expect(s.groundSpeedKt).toBeCloseTo(97.98, 1);
  });
  it('headwind reduces groundspeed', () => {
    expect(solveWind(90, 100, 90, 30)!.groundSpeedKt).toBeCloseTo(70);
  });
  it('impossible wind → null', () => {
    expect(solveWind(90, 50, 0, 60)).toBeNull();
  });
});

describe('turns, intercepts, descent', () => {
  it('standard-rate radius ≈ TAS / (60π) nm for light GA (2-minute circle)', () => {
    expect(turnRadiusNm(100)).toBeCloseTo(100 / (60 * Math.PI), 3);
  });
  it('bank-limited at high speed', () => {
    expect(turnRadiusNm(450)).toBeGreaterThan(450 / (60 * Math.PI));
  });
  it('turn anticipation for a 90° course change ≈ radius', () => {
    expect(turnAnticipationNm(100, 90)).toBeCloseTo(turnRadiusNm(100), 6);
  });
  it('intercepts toward the course with a capped angle', () => {
    expect(interceptHeadingTrueDeg(90, 3)).toBe(60); // right of course → turn left
    expect(interceptHeadingTrueDeg(90, -3)).toBe(120);
    expect(interceptHeadingTrueDeg(90, 0.2)).toBeCloseTo(84, 6);
  });
  it('3° path ≈ 318 ft/nm, ≈ 5 × GS fpm', () => {
    expect(descentDistanceNm(318)).toBeCloseTo(1, 1);
    expect(descentRateFpm(90)).toBeCloseTo(478, 0);
  });
});

describe('point in polygon', () => {
  const square = [
    { lat: 0, lon: 0 },
    { lat: 0, lon: 1 },
    { lat: 1, lon: 1 },
    { lat: 1, lon: 0 },
  ];
  it('inside/outside', () => {
    expect(pointInPolygon({ lat: 0.5, lon: 0.5 }, square)).toBe(true);
    expect(pointInPolygon({ lat: 1.5, lon: 0.5 }, square)).toBe(false);
  });
  it('across the antimeridian', () => {
    const ring = [
      { lat: -1, lon: 179 },
      { lat: -1, lon: -179 },
      { lat: 1, lon: -179 },
      { lat: 1, lon: 179 },
    ];
    expect(pointInPolygon({ lat: 0, lon: 179.9 }, ring)).toBe(true);
    expect(pointInPolygon({ lat: 0, lon: -179.5 }, ring)).toBe(true);
    expect(pointInPolygon({ lat: 0, lon: 178 }, ring)).toBe(false);
  });
  it('a wide polygon on the far side of the globe does not contain the point', () => {
    // Regression: unwrapping relative to the point made this ring (spanning
    // 80°E–110°E) straddle ±180° from a point near 95°W and "contain" it.
    const ring = [
      { lat: 21, lon: 82 },
      { lat: 36, lon: 82 },
      { lat: 36, lon: 109 },
      { lat: 21, lon: 109 },
    ];
    expect(pointInPolygon({ lat: 29.3, lon: -94.9 }, ring)).toBe(false);
    expect(pointInPolygon({ lat: 29.3, lon: 95 }, ring)).toBe(true);
  });
  it('a ring that crosses the antimeridian with a point given on either side', () => {
    const ring = [
      { lat: 50, lon: 170 },
      { lat: 50, lon: -170 },
      { lat: 60, lon: -170 },
      { lat: 60, lon: 170 },
    ];
    expect(pointInPolygon({ lat: 55, lon: -175 }, ring)).toBe(true);
    expect(pointInPolygon({ lat: 55, lon: 175 }, ring)).toBe(true);
    expect(pointInPolygon({ lat: 55, lon: 0 }, ring)).toBe(false);
  });
});
