// Minimal GeoJSON types (RFC 7946) shared by main and renderer. Type-only.
export type Position = [number, number]; // [lon, lat]

export type Geometry =
  | { type: 'Point'; coordinates: Position }
  | { type: 'LineString'; coordinates: Position[] }
  | { type: 'Polygon'; coordinates: Position[][] };

export interface Feature<P = Record<string, string | number | boolean | null>> {
  type: 'Feature';
  geometry: Geometry;
  properties: P;
}

export interface FeatureCollection<P = Record<string, string | number | boolean | null>> {
  type: 'FeatureCollection';
  features: Feature<P>[];
}

export interface MapNavFeatures {
  airspaces: FeatureCollection;
  airports: FeatureCollection;
  runways: FeatureCollection;
  navaids: FeatureCollection;
  fixes: FeatureCollection;
  /** Imported FAA MVA sectors (D-008): chart, sector, floorFt, label (hundreds of feet). */
  mva: FeatureCollection;
  /** Some layers were thinned to their limit at this zoom. */
  truncated: boolean;
}

export interface MapPlanFeatures {
  route: FeatureCollection;
  approach: FeatureCollection;
  /** Labelled points: route waypoints and approach fixes. */
  points: {
    ident: string;
    lat: number;
    lon: number;
    kind: 'route' | 'approach';
    role: string | null;
  }[];
}
