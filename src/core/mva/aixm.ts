import { z } from 'zod';
import { bbox, type LatLon } from '../geo/geo';
import { childrenNamed, find, findAll, parseXml, XmlError, type XmlElement } from '../util/xml';

// FAA Minimum Vectoring Altitude charts, AIXM 5.1 (D-008). Format verified on
// the Houston TRACON files I90_MVA_FUS3.xml / I90_MVA_FUS5.xml (2026-12-03):
//   AIXMBasicMessage > hasMember > Airspace > timeSlice > AirspaceTimeSlice
//     name                    sector letter ("A", "AA")
//     minimumLimit uom="FT"   MVA, feet
//     minimumLimitReference   MSL
//     geometryComponent > … > Surface srsName=CRS84 > patches > PolygonPatch
//       exterior > LinearRing > posList   "lon lat lon lat …" (CRS84 order)
//       interior > LinearRing > posList   holes (0..n)
// Anything else (other units, references, CRS, open rings) rejects the
// sector or the file. Values are never repaired or guessed.

const CRS84 = new Set(['urn:ogc:def:crs:OGC:1.3:CRS84', 'urn:ogc:def:crs:OGC::CRS84']);
const MAX_SECTORS = 2000;
const MAX_RING_POINTS = 50_000;

const PointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});
const RingSchema = z.array(PointSchema).min(4).max(MAX_RING_POINTS);

export const MvaSectorSchema = z.object({
  name: z.string().min(1).max(16),
  floorFt: z.number().int().min(0).max(30_000),
  exterior: RingSchema,
  holes: z.array(RingSchema).max(500),
});
export type MvaSector = z.infer<typeof MvaSectorSchema>;

export interface ParsedMvaChart {
  /** Message description, e.g. "I90_MVA_FUS3_2025_v1". */
  version: string | null;
  /** From the version: facility "I90", chart "FUS3"; null when the pattern does not match. */
  facility: string | null;
  chart: string | null;
  sectors: MvaSector[];
  /** Sectors rejected and why. A file with any rejection is refused by the importer. */
  issues: string[];
}

function ring(posList: XmlElement | null, where: string): LatLon[] {
  if (!posList) throw new Error(`${where}: no posList`);
  const dim = posList.attrs['srsDimension'];
  if (dim !== undefined && dim !== '2')
    throw new Error(`${where}: srsDimension ${dim} not supported`);
  const nums = posList.text.trim().split(/\s+/).map(Number);
  if (nums.length % 2 !== 0 || nums.some((x) => !Number.isFinite(x)))
    throw new Error(`${where}: malformed coordinates`);
  const pts: LatLon[] = [];
  for (let k = 0; k < nums.length; k += 2) pts.push({ lon: nums[k]!, lat: nums[k + 1]! });
  const a = pts[0];
  const b = pts[pts.length - 1];
  if (!a || !b || a.lat !== b.lat || a.lon !== b.lon)
    throw new Error(`${where}: ring is not closed`);
  return pts;
}

export function parseMvaAixm(xml: string): ParsedMvaChart {
  let doc: XmlElement;
  try {
    doc = parseXml(xml);
  } catch (e) {
    throw new Error(`not readable XML: ${e instanceof XmlError ? e.message : String(e)}`);
  }
  if (doc.name !== 'AIXMBasicMessage') throw new Error(`not an AIXM message (root <${doc.name}>)`);
  const version = childrenNamed(doc, 'description')[0]?.text.trim() || null;
  const m = version ? /^([A-Z0-9]{2,4})_MVA_([A-Z0-9]+)/.exec(version) : null;
  const airspaces = findAll(doc, 'Airspace');
  if (!airspaces.length) throw new Error('no Airspace features');
  if (airspaces.length > MAX_SECTORS) throw new Error('too many sectors');
  const sectors: MvaSector[] = [];
  const issues: string[] = [];
  for (const [idx, asp] of airspaces.entries()) {
    const name = find(asp, 'name')?.text.trim() || `#${idx + 1}`;
    try {
      const lim = find(asp, 'minimumLimit');
      if (!lim) throw new Error('no minimumLimit');
      if (lim.attrs['uom'] !== 'FT')
        throw new Error(`minimumLimit in ${lim.attrs['uom'] ?? '?'}, expected FT`);
      const ref = find(asp, 'minimumLimitReference')?.text.trim();
      if (ref !== 'MSL') throw new Error(`minimumLimitReference ${ref ?? 'missing'}, expected MSL`);
      const surfaces = findAll(asp, 'Surface');
      if (surfaces.length !== 1) throw new Error(`${surfaces.length} surfaces, expected 1`);
      const srs = surfaces[0]!.attrs['srsName'];
      if (!srs || !CRS84.has(srs))
        throw new Error(`CRS ${srs ?? 'missing'}, expected CRS84 (lon lat)`);
      const patches = findAll(surfaces[0]!, 'PolygonPatch');
      if (patches.length !== 1) throw new Error(`${patches.length} polygon patches, expected 1`);
      const p = patches[0]!;
      const ext = childrenNamed(p, 'exterior');
      if (ext.length !== 1) throw new Error('expected one exterior ring');
      const r = MvaSectorSchema.safeParse({
        name,
        floorFt: Number(lim.text.trim()),
        exterior: ring(find(ext[0]!, 'posList'), 'exterior'),
        holes: childrenNamed(p, 'interior').map((h, k) =>
          ring(find(h, 'posList'), `interior ${k + 1}`),
        ),
      });
      if (!r.success) throw new Error(r.error.issues[0]?.message ?? 'invalid');
      sectors.push(r.data);
    } catch (e) {
      issues.push(`sector ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { version, facility: m?.[1] ?? null, chart: m?.[2] ?? null, sectors, issues };
}

/** Bounding box of a sector's exterior ring. */
export const sectorBox = (s: MvaSector) => bbox(s.exterior);
