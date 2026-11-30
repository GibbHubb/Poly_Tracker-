import type {
  RasterLayerSpecification,
  RasterSourceSpecification,
  StyleSpecification,
} from 'maplibre-gl';

const MAPBOX_TOKEN = import.meta.env.VITE_MAPBOX_TOKEN || '';

/**
 * PT25 — is there a Mapbox token at all?
 *
 * Exported so the default provider and the layer switcher agree. Mapbox tiles
 * are requested with `access_token=${MAPBOX_TOKEN}`; empty, every tile 401s and
 * the map is a grey rectangle. There is no automatic fallback inside
 * `basemapConfig` on purpose — silently serving Esri while the switcher still
 * says "mapbox" would be a different lie. The choice is made once, up front.
 */
export function hasMapboxToken(): boolean {
  return MAPBOX_TOKEN.trim().length > 0;
}

export type BasemapProvider = 'mapbox' | 'esri' | 'qld';

export interface BasemapConfig {
  tiles: string[];
  tileSize: number;
  maxzoom: number;
  attribution: string;
}

/** Tile config per provider — quality varies by location, so users switch. */
export function basemapConfig(provider: BasemapProvider): BasemapConfig {
  if (provider === 'esri') {
    return {
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 22,
      attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    };
  }
  if (provider === 'qld') {
    // QLD Government "LatestStateProgram" — public SISP aerial imagery,
    // typically 25 cm GSD, mosaicked across the state (≥3 yrs old).
    // ArcGIS ImageServer with a cached XYZ tile endpoint.
    return {
      tiles: [
        'https://spatial-img.information.qld.gov.au/arcgis/rest/services/Basemaps/LatestStateProgram_AllUsers/ImageServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 21,
      attribution: 'Imagery © State of Queensland (DNRMMRRD)',
    };
  }
  return {
    tiles: [
      `https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token=${MAPBOX_TOKEN}`,
    ],
    tileSize: 512,
    maxzoom: 22,
    attribution: '© Mapbox © Maxar',
  };
}

/**
 * The `satellite` raster source for a provider: Mapbox satellite (Maxar) at
 * retina @2x by default. Esri's free imagery was tried but returns "no data"
 * over remote AU; Mapbox at least has coverage everywhere and over-zooms
 * (upscales) gracefully instead of going blank. `maxzoom` on the source lets
 * MapLibre keep zooming past the native tile depth at paddock scale.
 */
export function satelliteSource(
  provider: BasemapProvider = 'mapbox',
): RasterSourceSpecification {
  const c = basemapConfig(provider);
  return {
    type: 'raster',
    tiles: c.tiles,
    tileSize: c.tileSize,
    maxzoom: c.maxzoom,
    attribution: c.attribution,
  };
}

export const SATELLITE_LAYER: RasterLayerSpecification = {
  id: 'satellite',
  type: 'raster',
  source: 'satellite',
  maxzoom: 24,
};

/**
 * PT51 — the style the map is CREATED with: glyphs, and nothing that touches
 * the network. The imagery is added afterwards (MapView's basemap effect).
 *
 * MapLibre fires `load` (and `idle`) only once every tile of every source has
 * settled, and it has no per-tile timeout. With the imagery in the initial
 * style, one tile request that never answers (a stalled link in a paddock, a
 * proxy holding the socket) meant `load` never fired. So did a basemap that
 * 404s: MapLibre swallows a tile 404 without requesting a frame, and `load` is
 * only checked inside a frame, so once the last tile had failed nothing ever
 * looked again. Either way Draw and every saved overlay, which mount on
 * `load`, never appeared. mapbox-gl-draw also waits on
 * `map.loaded()` itself before it wires its layers and listeners, so mounting
 * on an earlier event alone gives buttons that do nothing. With no network
 * source in here, `load` means "the style is usable", and imagery health is
 * reported separately (lib/basemapHealth.ts).
 */
export function baseStyle(): StyleSpecification {
  return {
    version: 8,
    // Glyphs are required for any symbol `text-field` (PT8 labels).
    //
    // PT16 — self-hosted. This used to hit the Mapbox fonts endpoint, which
    // is online-only, so labels silently vanished offline while the rest of
    // the PWA kept working. The PBFs now ship in web/public/fonts and are
    // precached by Workbox alongside everything else.
    //
    // Source: openmaptiles/fonts v2.0 (Open Sans, Apache-2.0) — see
    // public/fonts/README.md. Only the Latin ranges 0-255 and 256-511 are
    // bundled, which covers Basic Latin, Latin-1 Supplement and Latin
    // Extended-A; that is every character a farm/paddock/feature name has
    // realistically used, and keeps the precache to ~296 KB rather than the
    // ~1.6 MB a full 256-range set for both weights would add. A name using
    // characters outside those blocks would request a range that isn't there
    // and lose its label — add the range to public/fonts if that ever happens.
    glyphs: `${import.meta.env.BASE_URL}fonts/{fontstack}/{range}.pbf`,
    sources: {},
    layers: [],
  };
}

// Providers whose ToS permit bulk offline pre-download (PT11). Mapbox is
// excluded: its terms prohibit bulk caching and tiles are metered per request.
export const BULK_SAFE_PROVIDERS: ReadonlySet<BasemapProvider> = new Set([
  'esri',
  'qld',
]);

/** Build a concrete tile URL from a provider's template (PT11). Works for
 *  both `{z}/{x}/{y}` (Mapbox) and `{z}/{y}/{x}` (ArcGIS) orderings. */
export function tileUrl(
  provider: BasemapProvider,
  z: number,
  x: number,
  y: number,
): string {
  const tmpl = basemapConfig(provider).tiles[0] ?? '';
  return tmpl
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

/** Slippy-map lon/lat + zoom → XYZ tile column/row (clamped to the zoom grid). */
export function lngLatToTile(
  lng: number,
  lat: number,
  z: number,
): { x: number; y: number } {
  const n = 2 ** z;
  const latRad = (lat * Math.PI) / 180;
  const clamp = (v: number) => Math.min(n - 1, Math.max(0, v));
  return {
    x: clamp(Math.floor(((lng + 180) / 360) * n)),
    y: clamp(
      Math.floor(
        ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) /
          2) *
          n,
      ),
    ),
  };
}

// Australia-wide default view until a farm has features to fit to.
export const AUSTRALIA_CENTER: [number, number] = [134.0, -25.5];
export const AUSTRALIA_ZOOM = 3.6;

export const FEATURE_COLORS: Record<string, string> = {
  trough: '#38bdf8',
  turkey_nest: '#a78bfa',
  bore: '#f59e0b',
  gate: '#f472b6',
  tank: '#34d399',
  tap: '#60a5fa',
  other: '#e2e8f0',
};

// User-pickable colours for drawn features (name shown in the create dialog).
export const PALETTE: { name: string; value: string }[] = [
  { name: 'Orange', value: '#f97316' },
  { name: 'Cyan', value: '#22d3ee' },
  { name: 'Lime', value: '#84cc16' },
  { name: 'Red', value: '#ef4444' },
  { name: 'Violet', value: '#a78bfa' },
  { name: 'Amber', value: '#f59e0b' },
  { name: 'White', value: '#ffffff' },
];

/**
 * Explicit mapbox-gl-draw theme. The library's built-in defaults only paint
 * reliably on Mapbox GL; on MapLibre the line/fill layers can fail to render
 * (symptom: "only dots"). Defining the layers ourselves fixes that and gives
 * a high-contrast look against satellite imagery.
 */
export const DRAW_STYLES: object[] = [
  {
    id: 'gl-draw-polygon-fill',
    type: 'fill',
    filter: ['all', ['==', '$type', 'Polygon']],
    paint: { 'fill-color': '#22d3ee', 'fill-opacity': 0.2 },
  },
  {
    id: 'gl-draw-polygon-stroke',
    type: 'line',
    filter: ['all', ['==', '$type', 'Polygon']],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#22d3ee', 'line-width': 3 },
  },
  {
    id: 'gl-draw-line',
    type: 'line',
    filter: ['all', ['==', '$type', 'LineString']],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#f97316', 'line-width': 4 },
  },
  {
    id: 'gl-draw-polygon-and-line-vertex-halo',
    type: 'circle',
    filter: ['all', ['==', 'meta', 'vertex'], ['==', '$type', 'Point']],
    paint: { 'circle-radius': 7, 'circle-color': '#ffffff' },
  },
  {
    id: 'gl-draw-polygon-and-line-vertex',
    type: 'circle',
    filter: ['all', ['==', 'meta', 'vertex'], ['==', '$type', 'Point']],
    paint: { 'circle-radius': 5, 'circle-color': '#f59e0b' },
  },
  {
    id: 'gl-draw-midpoint',
    type: 'circle',
    filter: ['all', ['==', 'meta', 'midpoint']],
    paint: { 'circle-radius': 4, 'circle-color': '#f59e0b' },
  },
  {
    id: 'gl-draw-point-halo',
    type: 'circle',
    filter: ['all', ['==', '$type', 'Point'], ['==', 'meta', 'feature']],
    paint: { 'circle-radius': 8, 'circle-color': '#ffffff' },
  },
  {
    id: 'gl-draw-point',
    type: 'circle',
    filter: ['all', ['==', '$type', 'Point'], ['==', 'meta', 'feature']],
    paint: { 'circle-radius': 6, 'circle-color': '#38bdf8' },
  },
];
