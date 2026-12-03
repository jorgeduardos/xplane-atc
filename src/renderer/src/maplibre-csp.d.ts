// MapLibre's CSP build (no blob: workers) exposes the same API as the main entry.
declare module 'maplibre-gl/dist/maplibre-gl-csp.js' {
  import * as maplibre from 'maplibre-gl';
  const m: typeof maplibre;
  export default m;
}
