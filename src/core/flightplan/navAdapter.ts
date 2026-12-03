import { approachParts } from '../navdata/parsers/cifp';
import type { NavDataRepository } from '../navdata/repository';
import type { ProcedureLookup } from './build';
import type { RouteNavLookup } from './types';

/** Adapts the navdata repository to the flight plan lookups. */
export function routeLookup(repo: NavDataRepository): RouteNavLookup & ProcedureLookup {
  return {
    resolveWaypoint: (ident, near, opts) =>
      repo.resolveWaypoint(ident, near, opts?.maxNm !== undefined ? { maxNm: opts.maxNm } : {}),
    airwaySegments: (name) => repo.airwaySegments(name),
    airport: (ident) => repo.airport(ident),
    runwayIdents: (icao) =>
      (repo.airport(icao)?.runways ?? []).flatMap((r) => r.ends.map((e) => e.ident)),
    procedures: (icao) =>
      repo.procedures(icao).map((p) => ({
        kind: p.kind,
        ident: p.ident,
        transitions:
          p.kind === 'APPCH'
            ? approachParts(p).transitions.map((t) => t.name)
            : p.segments
                .map((s) => s.transition)
                .filter((t): t is string => !!t && !t.startsWith('RW')),
      })),
  };
}
