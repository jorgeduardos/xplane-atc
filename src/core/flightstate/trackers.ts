import {
  angleDiffDeg,
  bearingTrueDeg,
  crossTrackNm,
  distanceNm,
  hasPassedFix,
  type LatLon,
} from '../geo/geo';
import type { RouteWaypoint } from '../flightplan/types';
import type { ApproachFix } from './context';

/** Follows the flight plan legs: which waypoint is next, when it's crossed. */
export class RouteTracker {
  /** Index of the waypoint being flown to (0 = departure airport, never active). */
  active = 1;
  private approachingNotified = -1;

  constructor(private readonly wps: readonly RouteWaypoint[]) {}

  /** Pick the leg the aircraft is on (mid-flight start). */
  init(p: LatLon): void {
    this.active = 1;
    while (this.active < this.wps.length - 1) {
      const from = this.wps[this.active - 1] as RouteWaypoint;
      const to = this.wps[this.active] as RouteWaypoint;
      if (!hasPassedFix(p, from, to)) break;
      this.active++;
    }
  }

  /** Returns crossed / approaching notifications for this tick. */
  update(
    p: LatLon,
    gsKt: number,
    approachingSec: number,
  ): {
    crossed: number[];
    approaching: { index: number; distNm: number; etaSec: number | null } | null;
  } {
    const crossed: number[] = [];
    // The destination airport (last) is never "crossed"; landing ends the route.
    while (this.active < this.wps.length - 1) {
      const from = this.wps[this.active - 1] as RouteWaypoint;
      const to = this.wps[this.active] as RouteWaypoint;
      if (!hasPassedFix(p, from, to)) break;
      crossed.push(this.active);
      this.active++;
    }
    const to = this.wps[this.active];
    let approaching: { index: number; distNm: number; etaSec: number | null } | null = null;
    if (to && this.approachingNotified !== this.active && this.active < this.wps.length - 1) {
      const d = distanceNm(p, to);
      const eta = gsKt > 20 ? (d / gsKt) * 3600 : null;
      if (eta !== null && eta <= approachingSec) {
        approaching = { index: this.active, distNm: d, etaSec: eta };
        this.approachingNotified = this.active;
      }
    }
    return { crossed, approaching };
  }
}

/**
 * Sequences approach fixes. A fix counts as crossed when the aircraft passes
 * the perpendicular at the fix on the inbound leg while within `captureNm`
 * of it (ATC_ENGINE §5: geometric crossing, not closest approach).
 */
export class ApproachTracker {
  /** Index of the next fix to cross. */
  next = 0;
  /** "Passed" state of the watched fix on the previous tick; undefined = not yet observed. */
  private seqWasPassed: boolean | undefined;
  private fafWasPassed: boolean | undefined;

  constructor(
    readonly fixes: readonly ApproachFix[],
    private readonly captureNm: number,
  ) {}

  /** Restart sequencing (missed approach, new context). Already-passed fixes won't fire. */
  reset(): void {
    this.next = 0;
    this.seqWasPassed = undefined;
    this.fafWasPassed = undefined;
  }

  /** Mark everything up to and including `index` as passed (mid-flight start). */
  skipTo(index: number): void {
    this.next = index;
    this.seqWasPassed = undefined;
    this.fafWasPassed = undefined;
  }

  /**
   * A crossing is the transition from "not passed" to "passed" between two
   * ticks, near the fix. Being beyond a fix when tracking starts is not a crossing.
   */
  update(p: LatLon, prev: LatLon, trackTrueDeg: number): ApproachFix[] {
    const crossed: ApproachFix[] = [];
    while (this.next < this.fixes.length) {
      const fix = this.fixes[this.next] as ApproachFix;
      const from = this.next > 0 ? (this.fixes[this.next - 1] as ApproachFix) : prev;
      const passed = distanceNm(p, fix) <= this.captureNm && hasPassedFix(p, from, fix);
      const was = this.seqWasPassed;
      this.seqWasPassed = passed;
      if (!(passed && was === false)) break;
      crossed.push(fix);
      this.next++;
      this.seqWasPassed = undefined;
      // The next fix is evaluated fresh on the following tick.
      break;
    }
    // Vectors to final: catch the FAF crossing on the final course even if earlier fixes were skipped.
    const fafIdx = this.fixes.findIndex((f) => f.role === 'FAF');
    if (fafIdx > 0 && this.next <= fafIdx) {
      const faf = this.fixes[fafIdx] as ApproachFix;
      const before = this.fixes[fafIdx - 1] as ApproachFix;
      const course = bearingTrueDeg(before, faf);
      const aligned =
        Math.abs(angleDiffDeg(trackTrueDeg, course)) < 30 &&
        Math.abs(crossTrackNm(p, before, faf)) < 1;
      const passed =
        aligned && distanceNm(p, faf) <= this.captureNm && hasPassedFix(p, before, faf);
      const was = this.fafWasPassed;
      this.fafWasPassed = passed;
      if (passed && was === false) {
        crossed.push(...this.fixes.slice(this.next, fafIdx + 1));
        this.next = fafIdx + 1;
        this.seqWasPassed = undefined;
      }
    } else this.fafWasPassed = undefined;
    return crossed;
  }

  passed(role: ApproachFix['role']): boolean {
    const i = this.fixes.findIndex((f) => f.role === role);
    return i >= 0 && this.next > i;
  }
}
