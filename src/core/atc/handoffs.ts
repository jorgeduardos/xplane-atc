import type { LatLon } from '../geo/geo';
import type { NavDataRepository } from '../navdata/repository';
import type { AtcFacility, FrequencyKind } from '../navdata/types';

// Frequency selection for handoffs (D-021). atc.dat lists every frequency a
// facility uses but not which sector each one serves (Houston Center has 55).
// The engine only names a frequency that navdata ties to a place:
//   - a facility with exactly one frequency, or
//   - an APP/DEP frequency published by an airport near the point (apt.dat)
//     that also belongs to that facility.
// Otherwise there is no handoff: ATC never picks a frequency at random.

const NEAR_AIRPORT_NM = 40;

/** Published APP/DEP (or other kinds) frequency of an airport, preferring the first kind listed. */
export function airportFrequency(
  nav: NavDataRepository,
  icao: string,
  kinds: FrequencyKind[],
): { khz: number; name: string } | null {
  const freqs = nav.frequencies(icao);
  for (const k of kinds) {
    const f = freqs.find((x) => x.kind === k);
    if (f) return { khz: f.khz, name: f.name };
  }
  return null;
}

/** A frequency of `facility` that navdata ties to the area around `p`, or null. */
export function facilityFrequencyNear(
  nav: NavDataRepository,
  facility: AtcFacility,
  p: LatLon,
): number | null {
  if (facility.frequenciesKhz.length === 1) return facility.frequenciesKhz[0]!;
  const own = new Set(facility.frequenciesKhz);
  for (const a of nav.airportsNear(p, NEAR_AIRPORT_NM, 30)) {
    for (const f of nav.frequencies(a.icao))
      if ((f.kind === 'approach' || f.kind === 'departure') && own.has(f.khz)) return f.khz;
  }
  return null;
}
