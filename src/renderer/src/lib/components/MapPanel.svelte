<script lang="ts" module>
  import type { Position as Pos } from '../../../../shared/geojson';
  // Survives the component being unmounted when another tab is shown, so the
  // map comes back where the pilot left it (view, follow, MVA chart, trail).
  const kept: {
    view: { center: [number, number]; zoom: number } | null;
    follow: boolean;
    mvaChart: string | null;
    trail: Pos[];
  } = { view: null, follow: true, mvaChart: null, trail: [] };
</script>

<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import maplibregl from 'maplibre-gl/dist/maplibre-gl-csp.js';
  import workerUrl from 'maplibre-gl/dist/maplibre-gl-csp-worker.js?url';
  import 'maplibre-gl/dist/maplibre-gl.css';
  import type { Map as MlMap, Marker, GeoJSONSource } from 'maplibre-gl';
  import type { FeatureCollection, MapPlanFeatures, Position } from '../../../../shared/geojson';
  import { app } from '../state.svelte';

  // Offline map: no tiles, no glyph server. Everything drawn comes from the
  // installed navdata; labels are DOM markers (symbol text needs glyph PBFs).
  maplibregl.setWorkerUrl(workerUrl);
  // Zoom limits: out to a few states (~1000 nm across), in to a runway.
  const MIN_ZOOM = 5;
  const MAX_ZOOM = 15;

  const C = {
    bg: '#0b0f14',
    airspaceB: '#4f8cff',
    airspaceC: '#c06ad8',
    airspaceD: '#5aa9e6',
    runway: '#d7dde5',
    airport: '#9fb3c8',
    navaid: '#7fd1b9',
    fix: '#6b7787',
    route: '#f0c35b',
    approach: '#ff8c5a',
    trail: '#58d68d',
    mva: '#e0a040',
  };
  const empty = (): FeatureCollection => ({ type: 'FeatureCollection', features: [] });

  let el: HTMLDivElement;
  let map: MlMap | null = null;
  let aircraft: Marker | null = null;
  const labels = new Map<string, Marker>();
  let planLabels: Marker[] = [];
  let follow = $state(kept.follow);
  // A kept view is already where the pilot wants it: no first-fix jump.
  let centered = kept.view !== null;
  let note = $state<string | null>(null);
  let trail: Position[] = kept.trail;
  let lastTrailAt = 0;
  let reqSeq = 0;
  /** MVA chart shown on the map (label), or null for none. */
  let mvaChart = $state<string | null>(kept.mvaChart);
  let mvaCharts = $state<string[]>([]);

  function labelEl(text: string, cls: string): HTMLDivElement {
    const d = document.createElement('div');
    d.className = `map-label ${cls}`;
    d.textContent = text;
    return d;
  }

  function setData(id: string, data: FeatureCollection): void {
    (map?.getSource(id) as GeoJSONSource | undefined)?.setData(data as never);
  }

  async function refreshNav(): Promise<void> {
    if (!map) return;
    const b = map.getBounds();
    const zoom = map.getZoom();
    const box = {
      minLat: Math.max(-90, b.getSouth()),
      maxLat: Math.min(90, b.getNorth()),
      minLon: Math.max(-180, b.getWest()),
      maxLon: Math.min(180, b.getEast()),
      zoom,
    };
    if (box.maxLat - box.minLat > 30 || box.maxLon - box.minLon > 40) {
      note = 'Zoom in to show navigation data';
      for (const id of ['airspaces', 'airports', 'runways', 'navaids', 'fixes', 'mva'])
        setData(id, empty());
      syncLabels([]);
      return;
    }
    const seq = ++reqSeq;
    const f = await window.atc.getMapFeatures(box);
    if (seq !== reqSeq || !map) return; // stale response
    if (!f) {
      note = app.navdata?.state === 'ready' ? null : 'Navigation data not ready';
      return;
    }
    note = f.truncated ? 'Some items hidden at this zoom' : null;
    setData('airspaces', f.airspaces);
    setData('airports', f.airports);
    setData('runways', f.runways);
    setData('navaids', f.navaids);
    setData('fixes', f.fixes);
    const mvaShown: FeatureCollection = {
      type: 'FeatureCollection',
      features: f.mva.features.filter((x) => x.properties['chart'] === mvaChart),
    };
    setData('mva', mvaShown);
    const want: { key: string; text: string; cls: string; at: Position }[] = [];
    if (zoom >= 8)
      for (const a of f.airports.features.slice(0, 80))
        if (a.geometry.type === 'Point')
          want.push({
            key: `apt:${a.properties['icao']}`,
            text: String(a.properties['icao']),
            cls: 'apt',
            at: a.geometry.coordinates,
          });
    if (zoom >= 9)
      for (const n of f.navaids.features.slice(0, 60))
        if (n.geometry.type === 'Point')
          want.push({
            key: `nav:${n.properties['ident']}:${n.geometry.coordinates}`,
            text: String(n.properties['ident']),
            cls: 'nav',
            at: n.geometry.coordinates,
          });
    if (zoom >= 11)
      for (const x of f.fixes.features.slice(0, 120))
        if (x.geometry.type === 'Point')
          want.push({
            key: `fix:${x.properties['ident']}:${x.geometry.coordinates}`,
            text: String(x.properties['ident']),
            cls: 'fix',
            at: x.geometry.coordinates,
          });
    if (zoom >= 8)
      for (const x of mvaShown.features)
        want.push({
          key: `mva:${x.properties['chart']}:${x.properties['sector']}`,
          text: String(x.properties['label']),
          cls: 'mva',
          at: [Number(x.properties['labelLon']), Number(x.properties['labelLat'])],
        });
    syncLabels(want);
  }

  async function loadMvaCharts(): Promise<void> {
    mvaCharts = (await window.atc.getMvaCharts()).map((c) => c.label);
    if (mvaChart && !mvaCharts.includes(mvaChart)) mvaChart = null;
  }

  function syncLabels(want: { key: string; text: string; cls: string; at: Position }[]): void {
    const keep = new Set(want.map((w) => w.key));
    for (const [k, m] of labels) if (!keep.has(k)) (m.remove(), labels.delete(k));
    for (const w of want) {
      if (labels.has(w.key) || !map) continue;
      labels.set(
        w.key,
        new maplibregl.Marker({ element: labelEl(w.text, w.cls), anchor: 'left', offset: [6, 0] })
          .setLngLat(w.at)
          .addTo(map),
      );
    }
  }

  function applyPlan(p: MapPlanFeatures): void {
    if (!map) return;
    setData('route', p.route);
    setData('approach', p.approach);
    for (const m of planLabels) m.remove();
    planLabels = p.points.map((pt) =>
      new maplibregl.Marker({
        element: labelEl(
          pt.role && pt.role !== 'other' ? `${pt.ident} ${pt.role}` : pt.ident,
          pt.kind === 'route' ? 'route' : 'appr',
        ),
        anchor: 'left',
        offset: [8, 0],
      })
        .setLngLat([pt.lon, pt.lat])
        .addTo(map as MlMap),
    );
  }

  function fitPlan(p: MapPlanFeatures): boolean {
    const coords = [...p.route.features, ...p.approach.features].flatMap((f) =>
      f.geometry.type === 'LineString' ? f.geometry.coordinates : [],
    );
    if (!map || coords.length < 2) return false;
    const lons = coords.map((c) => c[0]);
    const lats = coords.map((c) => c[1]);
    map.fitBounds(
      [
        [Math.min(...lons), Math.min(...lats)],
        [Math.max(...lons), Math.max(...lats)],
      ],
      { padding: 60, duration: 0 },
    );
    return true;
  }

  onMount(() => {
    void loadMvaCharts();
    map = new maplibregl.Map({
      container: el,
      style: {
        version: 8,
        sources: {},
        layers: [{ id: 'bg', type: 'background', paint: { 'background-color': C.bg } }],
      },
      center: kept.view?.center ?? [0, 20],
      zoom: kept.view?.zoom ?? MIN_ZOOM,
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'nautical' }), 'bottom-left');
    map.on('dragstart', () => (follow = false));

    map.on('load', () => {
      const m = map as MlMap;
      for (const id of [
        'airspaces',
        'runways',
        'airports',
        'navaids',
        'fixes',
        'mva',
        'route',
        'approach',
        'trail',
      ])
        m.addSource(id, { type: 'geojson', data: empty() as never });
      m.addLayer({
        id: 'mva-line',
        type: 'line',
        source: 'mva',
        paint: {
          'line-color': C.mva,
          'line-width': 1,
          'line-opacity': 0.6,
          'line-dasharray': [4, 2],
        },
      });
      m.addLayer({
        id: 'airspaces-line',
        type: 'line',
        source: 'airspaces',
        paint: {
          'line-color': ['match', ['get', 'cls'], 'B', C.airspaceB, 'C', C.airspaceC, C.airspaceD],
          'line-width': ['match', ['get', 'cls'], 'B', 2, 1.2],
          'line-opacity': 0.55,
          'line-dasharray': [
            'case',
            ['==', ['get', 'cls'], 'D'],
            ['literal', [3, 2]],
            ['literal', [1, 0]],
          ],
        },
      });
      m.addLayer({
        id: 'runways-fill',
        type: 'fill',
        source: 'runways',
        paint: { 'fill-color': C.runway, 'fill-opacity': 0.85 },
      });
      m.addLayer({
        id: 'fixes-pt',
        type: 'circle',
        source: 'fixes',
        paint: { 'circle-radius': 2, 'circle-color': C.fix },
      });
      m.addLayer({
        id: 'navaids-pt',
        type: 'circle',
        source: 'navaids',
        paint: {
          'circle-radius': 4,
          'circle-color': 'transparent',
          'circle-stroke-color': C.navaid,
          'circle-stroke-width': 1.5,
        },
      });
      m.addLayer({
        id: 'airports-pt',
        type: 'circle',
        source: 'airports',
        paint: {
          'circle-radius': ['case', ['get', 'major'], 4, 2.5],
          'circle-color': C.airport,
          'circle-opacity': ['interpolate', ['linear'], ['zoom'], 10, 1, 12, 0.2],
        },
      });
      m.addLayer({
        id: 'route-line',
        type: 'line',
        source: 'route',
        paint: { 'line-color': C.route, 'line-width': 2.5 },
      });
      m.addLayer({
        id: 'approach-line',
        type: 'line',
        source: 'approach',
        paint: { 'line-color': C.approach, 'line-width': 2.5, 'line-dasharray': [2, 1] },
      });
      m.addLayer({
        id: 'trail-line',
        type: 'line',
        source: 'trail',
        paint: { 'line-color': C.trail, 'line-width': 2, 'line-opacity': 0.8 },
      });

      const icon = document.createElement('div');
      icon.className = 'aircraft-icon';
      icon.innerHTML =
        '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 2 L14 10 L22 13 L22 15 L14 13.5 L13.5 19 L16 21 L16 22 L12 21 L8 22 L8 21 L10.5 19 L10 13.5 L2 15 L2 13 L10 10 Z" fill="#58d68d" stroke="#0b0f14" stroke-width="1"/></svg>';
      aircraft = new maplibregl.Marker({ element: icon, rotationAlignment: 'map' });

      void window.atc.getMapPlan().then((p) => {
        applyPlan(p);
        if (!kept.view && !app.telemetry && fitPlan(p)) follow = false;
        void refreshNav();
      });
      m.on('moveend', () => {
        const c = m.getCenter();
        kept.view = { center: [c.lng, c.lat], zoom: m.getZoom() };
        void refreshNav();
      });
    });
  });

  const offPlan = window.atc.onMapPlan((p) => {
    applyPlan(p);
  });

  // Aircraft + trail from live telemetry. Stale data: dim, don't move (rule 9).
  $effect(() => {
    const t = app.telemetry;
    if (!map || !aircraft || !t) return;
    const at: Position = [t.position.lonDeg, t.position.latDeg];
    aircraft.getElement().style.opacity = t.quality.stale ? '0.35' : '1';
    if (t.quality.stale) return;
    aircraft.setLngLat(at).setRotation(t.motion.headingTrueDeg);
    if (!aircraft.getElement().isConnected) aircraft.addTo(map);
    const now = performance.now();
    if (now - lastTrailAt > 1000) {
      lastTrailAt = now;
      const prev = trail[trail.length - 1];
      // A jump (new flight, replay restart) starts a new trail.
      if (prev && (Math.abs(prev[0] - at[0]) > 0.1 || Math.abs(prev[1] - at[1]) > 0.1))
        trail = kept.trail = [];
      trail.push(at);
      if (trail.length > 3600) trail.shift();
      setData('trail', {
        type: 'FeatureCollection',
        features:
          trail.length >= 2
            ? [
                {
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: trail },
                  properties: {},
                },
              ]
            : [],
      });
    }
    if (!follow) return;
    // First fix: jump (an easeTo interrupted by the next frame would freeze mid-zoom).
    if (!centered) {
      centered = true;
      map.jumpTo({ center: at, zoom: Math.max(map.getZoom(), 10) });
    } else map.easeTo({ center: at, duration: 400 });
  });

  $effect(() => {
    kept.follow = follow;
    kept.mvaChart = mvaChart;
  });

  onDestroy(() => {
    offPlan();
    for (const m of labels.values()) m.remove();
    map?.remove();
    map = null;
  });
</script>

<div class="relative h-full min-h-[400px] overflow-hidden rounded-md border border-edge">
  <!-- MapLibre's unlayered CSS sets position:relative on the container, overriding
    Tailwind utilities, so the map fills a positioned wrapper instead. -->
  <div class="absolute inset-0"><div bind:this={el} class="h-full w-full"></div></div>
  <div class="pointer-events-none absolute top-2 left-2 flex flex-col gap-1 text-[11px]">
    <div class="pointer-events-auto flex gap-1">
      <button
        class="rounded border border-edge bg-panel/90 px-2 py-1 {follow
          ? 'text-info'
          : 'text-dim hover:text-ink'}"
        onclick={() => (follow = !follow)}
      >
        {follow ? 'Following aircraft' : 'Follow aircraft'}
      </button>
      {#if mvaCharts.length}
        <select
          class="rounded border border-edge bg-panel/90 px-1 py-1 text-dim"
          title="FAA minimum vectoring altitudes (hundreds of feet MSL)"
          value={mvaChart ?? ''}
          onfocus={loadMvaCharts}
          onchange={(e) => {
            mvaChart = e.currentTarget.value || null;
            void refreshNav();
          }}
        >
          <option value="">MVA off</option>
          {#each mvaCharts as c (c)}<option value={c}>MVA {c}</option>{/each}
        </select>
      {/if}
    </div>
    {#if note}<div class="rounded bg-panel/90 px-2 py-1 text-dim">{note}</div>{/if}
    {#if !app.telemetry}<div class="rounded bg-panel/90 px-2 py-1 text-dim">
        No telemetry: aircraft hidden
      </div>{/if}
  </div>
  <div
    class="pointer-events-none absolute right-2 bottom-2 rounded bg-panel/90 px-2 py-1 text-[10px] text-dim"
  >
    Installed X-Plane navdata · simulation only
  </div>
</div>

<style>
  :global(.map-label) {
    font:
      600 10px ui-monospace,
      SFMono-Regular,
      Menlo,
      monospace;
    padding: 0 3px;
    border-radius: 2px;
    white-space: nowrap;
    pointer-events: none;
    background: rgba(11, 15, 20, 0.7);
  }
  :global(.map-label.apt) {
    color: #9fb3c8;
  }
  :global(.map-label.nav) {
    color: #7fd1b9;
  }
  :global(.map-label.fix) {
    color: #6b7787;
    font-weight: 400;
  }
  :global(.map-label.route) {
    color: #f0c35b;
  }
  :global(.map-label.mva) {
    color: #e0a040;
  }
  :global(.map-label.appr) {
    color: #ff8c5a;
  }
  :global(.maplibregl-ctrl-group) {
    background: #121821;
  }
  :global(.maplibregl-ctrl-group button + button) {
    border-top-color: #263140;
  }
  :global(.maplibregl-ctrl-icon) {
    filter: invert(0.85);
  }
  :global(.maplibregl-ctrl-scale) {
    background: rgba(11, 15, 20, 0.7);
    color: #9fb3c8;
    border-color: #9fb3c8;
  }
</style>
