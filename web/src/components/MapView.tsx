import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
// PT46 — MapLibre 6 is ESM-only with named exports; there is no default export.
import * as maplibregl from 'maplibre-gl';
import MapboxDraw, { type DrawCustomMode } from '@mapbox/mapbox-gl-draw';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import '@mapbox/mapbox-gl-draw/dist/mapbox-gl-draw.css';
import {
  AUSTRALIA_CENTER,
  AUSTRALIA_ZOOM,
  DRAW_STYLES,
  SATELLITE_LAYER,
  baseStyle,
  satelliteSource,
} from '../lib/mapStyle';
import { BasemapHealth, type TileLike } from '../lib/basemapHealth';
import { CircleMode } from '../lib/circleMode';
import { OfflineAreas } from './OfflineAreas';
import { toSource } from '../lib/geo';
import { CLUSTER_OPTIONS, IS_CLUSTER, NOT_CLUSTER } from '../lib/clusters';
import { useAppStore } from '../lib/store';
import { styleReady } from '../lib/styleReady';
import { PHONE_QUERY } from '../hooks/useIsPhone';
import { formatArea, formatLength } from '../lib/units';
import turfLength from '@turf/length';
import turfArea from '@turf/area';
import type { GeoJsonFeature, GeoJsonFeatureCollection } from '../lib/api';

interface MapViewProps {
  paddocks: GeoJsonFeatureCollection;
  polyRuns: GeoJsonFeatureCollection;
  features: GeoJsonFeatureCollection;
  /** Geotagged photos as Point features; properties carry `url` (file link). */
  photos: GeoJsonFeatureCollection;
  onCreate?: (feature: GeoJsonFeature) => void;
  onReady?: (map: maplibregl.Map) => void;
}

// PT32 — MapLibre's worker loads from a same-origin file instead of a blob.
// The file is a hashed asset, so the service worker precaches it like any
// other script. PT46 — v6 ships the worker as its own module
// (maplibre-gl-worker.mjs) and finds it next to its own import.meta.url by
// default, which a bundle breaks; v4+ set it with setWorkerUrl().
maplibregl.setWorkerUrl(maplibreWorkerUrl);

const EMPTY = { type: 'FeatureCollection' as const, features: [] };

/**
 * PT46 — MapLibre 6 types `map.on` to its own event names only. mapbox-gl-draw
 * fires `draw.*` on the map at runtime (`map.fire('draw.create', {...})`),
 * which Evented still dispatches to string listeners; this only widens the type.
 */
function onDraw<E>(map: maplibregl.Map, type: `draw.${string}`, listener: (e: E) => void): void {
  (map as unknown as { on(type: string, listener: (e: E) => void): unknown }).on(type, listener);
}

/**
 * PT34 — an empty MapLibre control that React renders into through a portal, so
 * our own buttons (circle, offline, compass) stack with MapLibre's and Draw's in
 * the same corner instead of sitting at hardcoded pixel offsets beside them.
 */
class PortalControl implements maplibregl.IControl {
  readonly el: HTMLDivElement;
  constructor(className: string) {
    this.el = document.createElement('div');
    this.el.className = className;
  }
  onAdd() {
    return this.el;
  }
  onRemove() {
    this.el.remove();
  }
}

/** PT29 — true for a row drawn from the offline queue, not yet on the server. */
const PENDING: maplibregl.ExpressionSpecification = ['==', ['get', '_pending'], true];

/**
 * MapLibre canvas with Mapbox-GL-Draw wired in, plus rendering of already-
 * saved paddocks / poly runs / points coloured by each feature's `color`
 * property (falling back to a per-geometry default). Drawn shapes are pushed
 * up via onCreate; the parent persists them and the new row then renders via
 * these layers (the just-drawn Draw shape is cleared to avoid a duplicate).
 */
export function MapView({
  paddocks,
  polyRuns,
  features,
  photos,
  onCreate,
  onReady,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const drawRef = useRef<MapboxDraw | null>(null);
  const [ready, setReady] = useState(false);
  // Which multi-point shape is being drawn ('line' | 'polygon'), or null.
  const [drawingShape, setDrawingShape] = useState<
    'line' | 'polygon' | 'circle' | null
  >(null);
  const [bearing, setBearing] = useState(0);
  // Live measurement of the in-progress draw geometry (PT7), shown in banner.
  const [measure, setMeasure] = useState<string | null>(null);
  // Offline tile-download panel (PT11).
  const [offlineOpen, setOfflineOpen] = useState(false);
  // PT34 — the control containers our own buttons portal into (set once the controls are added).
  const [slots, setSlots] = useState<{ tools: HTMLElement; compass: HTMLElement } | null>(null);
  // PT51 — no satellite tile has arrived (all failed, or none within the stall window).
  const [basemapDown, setBasemapDown] = useState(false);
  // PT50 — bumped when MapLibre has rebuilt its style after a lost WebGL context.
  const [glEpoch, setGlEpoch] = useState(0);
  // Mirror drawingShape into a ref so the (init-once) draw.render handler can
  // tell a circle from a polygon without re-binding.
  const drawingShapeRef = useRef<'line' | 'polygon' | 'circle' | null>(null);
  const visibleLayers = useAppStore((s) => s.visibleLayers);
  const labels = useAppStore((s) => s.labels);
  const basemap = useAppStore((s) => s.basemap);

  useEffect(() => {
    drawingShapeRef.current = drawingShape;
  }, [drawingShape]);

  // Keep latest callbacks without re-running the init effect.
  const cbRef = useRef({ onCreate, onReady });
  cbRef.current = { onCreate, onReady };

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      // PT51 — no imagery here: `load` must not wait on tiles (see baseStyle).
      // The basemap effect below adds it once the map is ready.
      style: baseStyle(),
      center: AUSTRALIA_CENTER,
      zoom: AUSTRALIA_ZOOM,
      attributionControl: false,
      // Required so the WebGL canvas can be read back for PDF/PNG export.
      // PT46 — MapLibre 5+ takes WebGL context options here, not top-level.
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
    mapRef.current = map;

    // PT50 — MapLibre 5+ destroys the style when the WebGL context is lost
    // (a phone backgrounding the tab, a GPU reset) and rebuilds it from a
    // snapshot taken at the moment of loss. In between, getSource() is
    // undefined, so data pushed then was silently dropped and the overlays
    // came back stale or empty (v3 kept the style alive). The effects below
    // skip while styleReady() is false and re-run (data, layer visibility,
    // basemap) once the rebuilt style has loaded. One pending listener at a
    // time: a second loss before the first rebuild loads replaces it.
    let onRebuiltStyle: (() => void) | null = null;
    map.on('webglcontextrestored', () => {
      if (onRebuiltStyle) map.off('style.load', onRebuiltStyle);
      onRebuiltStyle = () => {
        onRebuiltStyle = null;
        setGlEpoch((n) => n + 1);
      };
      map.once('style.load', onRebuiltStyle);
    });

    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      'bottom-right',
    );
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(
      new maplibregl.GeolocateControl({
        positionOptions: { enableHighAccuracy: true },
        trackUserLocation: true,
      }),
      'top-right',
    );

    // MapLibre compatibility: mapbox-gl-draw builds its control DOM with
    // Mapbox CSS classes; MapLibre's control layer only wires up elements
    // using its own classes, so without this remap the buttons are inert.
    const drawConstants = (
      MapboxDraw as unknown as {
        constants: { classes: Record<string, string> };
      }
    ).constants;
    drawConstants.classes.CONTROL_BASE = 'maplibregl-ctrl';
    drawConstants.classes.CONTROL_PREFIX = 'maplibregl-ctrl-';
    drawConstants.classes.CONTROL_GROUP = 'maplibregl-ctrl-group';

    const baseModes = (
      MapboxDraw as unknown as { modes: Record<string, unknown> }
    ).modes;
    const draw = new MapboxDraw({
      displayControlsDefault: false,
      controls: { point: true, line_string: true, polygon: true, trash: true },
      styles: DRAW_STYLES,
      modes: {
        ...baseModes,
        draw_circle: CircleMode as unknown as DrawCustomMode,
      },
    });
    drawRef.current = draw;

    // Add Draw + saved-feature layers only after the style has loaded —
    // mapbox-gl-draw injects sources/layers in onAdd and throws if added
    // before the style is ready, which leaves the buttons inert.
    // PT51 — `load` waits for every tile of every source to settle, which is
    // why the initial style has no imagery: with only the (local) GeoJSON
    // sources, it fires as soon as the style is usable. Not `idle` (same wait),
    // not `error` (never fired for a 404 or a stall), not `styledata` alone
    // (Draw waits on `map.loaded()` itself, so its buttons would be inert).
    map.on('load', () => {
      // PT51 — Draw FIRST, while `map.loaded()` is still true. Its onAdd only
      // wires its layers and map listeners when `map.loaded()` holds, else it
      // polls for it; every addSource below makes `loaded()` false until the
      // next frame, and once the imagery is added a stalled tile keeps it false
      // forever, so a late Draw stayed painted but dead. Its layers are raised
      // back above the saved ones at the end of this handler.
      // MapboxDraw targets mapbox-gl typings; MapLibre is API-compatible.
      map.addControl(draw as unknown as maplibregl.IControl, 'top-left');

      map.addSource('saved-paddocks', { type: 'geojson', data: EMPTY });
      map.addSource('saved-polyruns', { type: 'geojson', data: EMPTY });
      // PT32 — the two point sources cluster below paddock zoom (lib/clusters.ts).
      // A cluster counts its PT29 pending (queued, unsynced) members, so one
      // still shows amber when a pending point is folded into it.
      const clusterProperties = { pending: ['+', ['case', PENDING, 1, 0]] };
      map.addSource('saved-features', { type: 'geojson', data: EMPTY, ...CLUSTER_OPTIONS, clusterProperties });
      map.addSource('saved-photos', { type: 'geojson', data: EMPTY, ...CLUSTER_OPTIONS });

      map.addLayer({
        id: 'saved-paddocks-fill',
        type: 'fill',
        source: 'saved-paddocks',
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#22d3ee'],
          'fill-opacity': ['case', PENDING, 0.08, 0.2],
        },
      });
      map.addLayer({
        id: 'saved-paddocks-line',
        type: 'line',
        source: 'saved-paddocks',
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#22d3ee'],
          'line-width': 3,
          'line-opacity': ['case', PENDING, 0.45, 1],
        },
      });
      map.addLayer({
        id: 'saved-polyruns-line',
        type: 'line',
        source: 'saved-polyruns',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#f97316'],
          'line-width': 4,
          'line-opacity': ['case', PENDING, 0.45, 1],
        },
      });
      // PT29 — queued (not yet saved) lines and paddock edges get a dashed amber
      // overlay: line-dasharray cannot be data-driven, so it is its own layer.
      for (const [id, source] of [
        ['pending-polyruns-dash', 'saved-polyruns'],
        ['pending-paddocks-dash', 'saved-paddocks'],
      ] as const) {
        map.addLayer({
          id,
          type: 'line',
          source,
          filter: PENDING,
          paint: { 'line-color': '#fbbf24', 'line-width': 2, 'line-dasharray': [2, 2] },
        });
      }
      map.addLayer({
        id: 'saved-features-circle',
        type: 'circle',
        source: 'saved-features',
        filter: NOT_CLUSTER as unknown as maplibregl.FilterSpecification,
        paint: {
          'circle-radius': 6,
          'circle-color': ['coalesce', ['get', 'color'], '#38bdf8'],
          'circle-opacity': ['case', PENDING, 0.5, 1],
          'circle-stroke-color': ['case', PENDING, '#fbbf24', '#0f172a'],
          'circle-stroke-width': ['case', PENDING, 3, 2],
        },
      });
      // Geotagged photos — distinct amber marker, clickable to open the image.
      map.addLayer({
        id: 'saved-photos-circle',
        type: 'circle',
        source: 'saved-photos',
        filter: NOT_CLUSTER as unknown as maplibregl.FilterSpecification,
        paint: {
          'circle-radius': 7,
          'circle-color': '#fbbf24',
          'circle-stroke-color': '#1e293b',
          'circle-stroke-width': 2,
        },
      });
      // PT32 — clusters: a disc sized by count, with the count on it. Points
      // keep their own colours; a cluster takes the layer's default colour.
      for (const [source, color, stroke] of [
        ['saved-features', '#38bdf8', '#0f172a'],
        ['saved-photos', '#fbbf24', '#1e293b'],
      ] as const) {
        map.addLayer({
          id: `${source}-cluster`,
          type: 'circle',
          source,
          filter: IS_CLUSTER as unknown as maplibregl.FilterSpecification,
          paint: {
            'circle-color': color,
            'circle-opacity': 0.85,
            'circle-stroke-color': ['case', ['>', ['coalesce', ['get', 'pending'], 0], 0], '#fbbf24', stroke],
            'circle-stroke-width': ['case', ['>', ['coalesce', ['get', 'pending'], 0], 0], 3, 2],
            'circle-radius': ['step', ['get', 'point_count'], 14, 25, 18, 100, 22, 500, 27],
          },
        });
        map.addLayer({
          id: `${source}-cluster-count`,
          type: 'symbol',
          source,
          filter: IS_CLUSTER as unknown as maplibregl.FilterSpecification,
          layout: {
            'text-field': ['get', 'point_count_abbreviated'],
            'text-font': ['Open Sans Bold'],
            'text-size': 12,
            'text-allow-overlap': true,
          },
          paint: { 'text-color': '#0f172a' },
        });
        // Click a cluster → zoom to where it splits.
        map.on('click', `${source}-cluster`, (e: maplibregl.MapLayerMouseEvent) => {
          const f = e.features?.[0];
          const id = f?.properties?.cluster_id as number | undefined;
          if (!f || id === undefined || f.geometry.type !== 'Point') return;
          // Mid-draw, a click is a vertex, not a request to zoom.
          if (draw.getMode() !== 'simple_select') return;
          // PT50 — no source to ask while a lost WebGL context is rebuilt.
          if (!styleReady(map)) return;
          const center = f.geometry.coordinates as [number, number];
          // PT46 — a Promise since MapLibre 4 (the callback form is gone).
          (map.getSource(source) as maplibregl.GeoJSONSource)
            .getClusterExpansionZoom(id)
            .then((zoom) => map.easeTo({ center, zoom }))
            .catch(() => {});
        });
        map.on('mouseenter', `${source}-cluster`, () => {
          map.getCanvas().style.cursor = 'pointer';
        });
        map.on('mouseleave', `${source}-cluster`, () => {
          map.getCanvas().style.cursor = '';
        });
      }
      // Name/type text labels (PT8). Require the style's `glyphs` source.
      // minzoom keeps them to paddock scale so they don't crowd the region view.
      map.addLayer({
        id: 'saved-paddocks-label',
        type: 'symbol',
        source: 'saved-paddocks',
        minzoom: 12,
        layout: {
          'text-field': ['coalesce', ['get', 'name'], ''],
          'text-font': ['Open Sans Bold'],
          'text-size': 13,
        },
        paint: {
          'text-color': '#f8fafc',
          'text-halo-color': '#0f172a',
          'text-halo-width': 1.4,
        },
      });
      map.addLayer({
        id: 'saved-polyruns-label',
        type: 'symbol',
        source: 'saved-polyruns',
        minzoom: 12,
        layout: {
          'text-field': ['coalesce', ['get', 'name'], ''],
          'text-font': ['Open Sans Regular'],
          'text-size': 12,
          'symbol-placement': 'line-center',
        },
        paint: {
          'text-color': '#fed7aa',
          'text-halo-color': '#0f172a',
          'text-halo-width': 1.4,
        },
      });
      map.addLayer({
        id: 'saved-features-label',
        type: 'symbol',
        source: 'saved-features',
        filter: NOT_CLUSTER as unknown as maplibregl.FilterSpecification,
        minzoom: 12,
        layout: {
          // Name on top, type (smaller) beneath when present.
          'text-field': [
            'format',
            ['coalesce', ['get', 'name'], ['get', 'type'], ''],
            {},
            ['case', ['has', 'type'], ['concat', '\n', ['get', 'type']], ''],
            { 'font-scale': 0.8 },
          ],
          'text-font': ['Open Sans Regular'],
          'text-size': 12,
          'text-offset': [0, -1.2],
          'text-anchor': 'bottom',
        },
        paint: {
          'text-color': '#e0f2fe',
          'text-halo-color': '#0f172a',
          'text-halo-width': 1.4,
        },
      });

      const openPhoto = (e: maplibregl.MapLayerMouseEvent) => {
        const url = e.features?.[0]?.properties?.url as string | undefined;
        if (url) window.open(url, '_blank', 'noopener');
      };
      map.on('click', 'saved-photos-circle', openPhoto);
      map.on('mouseenter', 'saved-photos-circle', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'saved-photos-circle', () => {
        map.getCanvas().style.cursor = '';
      });

      // PT51 — Draw's layers (added first, above) go back on top of the saved ones.
      for (const layer of map.getStyle().layers) {
        if (layer.id.startsWith('gl-draw-')) map.moveLayer(layer.id);
      }
      // PT34 — circle + offline join the top-left stack under Draw; the compass
      // joins the top-right stack under zoom/geolocate.
      const tools = new PortalControl('maplibregl-ctrl maplibregl-ctrl-group');
      const compass = new PortalControl('maplibregl-ctrl pt-compass-ctrl');
      map.addControl(tools, 'top-left');
      map.addControl(compass, 'top-right');
      setSlots({ tools: tools.el, compass: compass.el });
      onDraw(map, 'draw.create', (e: { features: GeoJsonFeature[] }) => {
        const f = e.features[0];
        if (!f) return;
        setDrawingShape(null);
        setMeasure(null);
        cbRef.current.onCreate?.(f);
        // Clear from Draw; it will reappear via the saved-* layers once the
        // parent has persisted and reloaded the collection.
        if (f.id !== undefined) draw.delete(String(f.id));
      });

      // Live measurement of the geometry currently being drawn (PT7). Fires
      // on every Draw re-render (vertex commit / mouse move while sizing).
      // Measures committed vertices only — consistent on desktop and touch.
      onDraw(map, 'draw.render', () => {
        const all = draw.getAll();
        const g = all.features[all.features.length - 1]?.geometry;
        if (!g) {
          setMeasure(null);
          return;
        }
        if (g.type === 'LineString') {
          if (g.coordinates.length < 2) {
            setMeasure(null);
            return;
          }
          const km = turfLength({ type: 'Feature', geometry: g, properties: {} });
          setMeasure(formatLength(km * 1000));
        } else if (g.type === 'Polygon') {
          // Need 3 distinct vertices + the closing point before an area exists.
          if ((g.coordinates[0]?.length ?? 0) < 4) {
            setMeasure(null);
            return;
          }
          const m2 = turfArea({ type: 'Feature', geometry: g, properties: {} });
          if (drawingShapeRef.current === 'circle') {
            const r = Math.sqrt(m2 / Math.PI);
            setMeasure(`r ${formatLength(r)} · ${formatArea(m2)}`);
          } else {
            setMeasure(formatArea(m2));
          }
        } else {
          setMeasure(null);
        }
      });

      // Track whether a multi-point shape is in progress so we can show an
      // explicit Finish/Cancel banner (points complete on a single click).
      onDraw(map, 'draw.modechange', (e: { mode: string }) => {
        setDrawingShape(
          e.mode === 'draw_line_string'
            ? 'line'
            : e.mode === 'draw_polygon'
              ? 'polygon'
              : e.mode === 'draw_circle'
                ? 'circle'
                : null,
        );
      });

      const onRotate = () => setBearing(map.getBearing());
      map.on('rotate', onRotate);
      map.on('rotateend', onRotate);

      // PT34 — on a phone the open attribution strip sits under the List/Layers
      // buttons; start it folded behind its (i) toggle, one tap away.
      if (window.matchMedia?.(PHONE_QUERY).matches) {
        map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
      }
      setReady(true);
      cbRef.current.onReady?.(map);
    });

    return () => {
      map.remove();
      mapRef.current = null;
      setReady(false);
    };
  }, []);

  // Push collection data into the sources whenever it changes.
  useEffect(() => {
    const map = mapRef.current;
    // PT50 — skip while a lost WebGL context is rebuilt; glEpoch re-runs this.
    if (!map || !ready || !styleReady(map)) return;
    (map.getSource('saved-paddocks') as maplibregl.GeoJSONSource)?.setData(
      toSource(paddocks),
    );
    (map.getSource('saved-polyruns') as maplibregl.GeoJSONSource)?.setData(
      toSource(polyRuns),
    );
    (map.getSource('saved-features') as maplibregl.GeoJSONSource)?.setData(
      toSource(features),
    );
    (map.getSource('saved-photos') as maplibregl.GeoJSONSource)?.setData(
      toSource(photos),
    );
  }, [ready, paddocks, polyRuns, features, photos, glEpoch]);

  // Reflect LayerToggle visibility.
  useEffect(() => {
    const map = mapRef.current;
    // PT50 — skip while a lost WebGL context is rebuilt; glEpoch re-runs this.
    if (!map || !ready || !styleReady(map)) return;
    const vis = (on: boolean) => (on ? 'visible' : 'none');
    map.setLayoutProperty(
      'saved-paddocks-fill',
      'visibility',
      vis(visibleLayers.paddocks),
    );
    map.setLayoutProperty(
      'saved-paddocks-line',
      'visibility',
      vis(visibleLayers.paddocks),
    );
    map.setLayoutProperty(
      'saved-polyruns-line',
      'visibility',
      vis(visibleLayers.polyRuns),
    );
    map.setLayoutProperty(
      'saved-features-circle',
      'visibility',
      vis(visibleLayers.features),
    );
    map.setLayoutProperty('saved-features-cluster', 'visibility', vis(visibleLayers.features));
    map.setLayoutProperty('saved-features-cluster-count', 'visibility', vis(visibleLayers.features));
    map.setLayoutProperty('pending-paddocks-dash', 'visibility', vis(visibleLayers.paddocks));
    map.setLayoutProperty('pending-polyruns-dash', 'visibility', vis(visibleLayers.polyRuns));
    // Labels (PT8): gated by the master Labels flag AND the matching layer's
    // own visibility, so hiding a layer hides its labels too.
    map.setLayoutProperty(
      'saved-paddocks-label',
      'visibility',
      vis(labels && visibleLayers.paddocks),
    );
    map.setLayoutProperty(
      'saved-polyruns-label',
      'visibility',
      vis(labels && visibleLayers.polyRuns),
    );
    map.setLayoutProperty(
      'saved-features-label',
      'visibility',
      vis(labels && visibleLayers.features),
    );
  }, [ready, visibleLayers, labels, glEpoch]);

  // Swap the basemap provider in place (tileSize differs, so re-create the
  // source + layer) keeping it beneath the saved-feature layers and Draw.
  // PT51 — this is also where the imagery is first added (the map is created
  // without it), and where its health is watched for the "unavailable" notice.
  useEffect(() => {
    const map = mapRef.current;
    // PT50 — skip while a lost WebGL context is rebuilt; glEpoch re-runs this.
    if (!map || !ready || !styleReady(map)) return;
    if (map.getLayer('satellite')) map.removeLayer('satellite');
    if (map.getSource('satellite')) map.removeSource('satellite');

    const health = new BasemapHealth(performance.now());
    const check = () => setBasemapDown(health.status(performance.now()) === 'unavailable');
    const onTile = (e: maplibregl.MapSourceDataEvent) => {
      if (e.sourceId !== 'satellite') return;
      health.track(e.tile as TileLike | undefined);
      check();
    };
    setBasemapDown(false);
    map.on('sourcedataloading', onTile);
    map.on('sourcedata', onTile);
    // 404s fire no event and stalled requests never finish, so poll as well.
    const timer = window.setInterval(check, 1000);

    map.addSource('satellite', satelliteSource(basemap));
    const firstSaved = map.getLayer('saved-paddocks-fill')
      ? 'saved-paddocks-fill'
      : undefined;
    map.addLayer(SATELLITE_LAYER, firstSaved);

    return () => {
      window.clearInterval(timer);
      map.off('sourcedataloading', onTile);
      map.off('sourcedata', onTile);
    };
  }, [ready, basemap, glEpoch]);

  const finishDrawing = () => {
    // mapbox-gl-draw (and our CircleMode) finalise on Enter via onKeyUp, not
    // keydown — synthesise keyup with keyCode defined (constructed
    // KeyboardEvents default keyCode to 0).
    const el = mapRef.current?.getContainer();
    if (!el) return;
    const ev = new KeyboardEvent('keyup', { key: 'Enter', bubbles: true });
    Object.defineProperty(ev, 'keyCode', { get: () => 13 });
    el.dispatchEvent(ev);
  };

  const cancelDrawing = () => {
    const draw = drawRef.current;
    if (draw) {
      draw.changeMode('simple_select');
      draw.deleteAll(); // clear any half-drawn transient shape
    }
    setDrawingShape(null);
    setMeasure(null);
  };

  const startCircle = () => {
    drawRef.current?.changeMode('draw_circle');
    setDrawingShape('circle');
  };

  const hint =
    drawingShape === 'circle'
      ? 'Click the centre, move out, then click again (or Finish)'
      : `Click to add points · drawing a ${drawingShape}`;

  const resetNorth = () => mapRef.current?.easeTo({ bearing: 0, pitch: 0 });

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full" />
      {slots &&
        createPortal(
          <>
            <button type="button" onClick={startCircle} title="Draw circle" aria-label="Draw circle" className="text-base leading-none text-slate-800">
              ◯
            </button>
            <button
              type="button"
              onClick={() => setOfflineOpen((v) => !v)}
              title="Download this area for offline use"
              aria-label="Download this area for offline use"
              className="text-base leading-none text-slate-800"
            >
              ⬇
            </button>
          </>,
          slots.tools,
        )}
      {offlineOpen && (
        <OfflineAreas
          map={mapRef.current}
          provider={basemap}
          onClose={() => setOfflineOpen(false)}
        />
      )}
      {slots &&
        createPortal(
          <button
            type="button"
            onClick={resetNorth}
            title="Reset to north (click)"
            aria-label="Reset to north"
            className="flex h-14 w-14 items-center justify-center rounded-full border-2 border-slate-300 bg-white shadow-lg"
            style={{ transform: `rotate(${-bearing}deg)` }}
          >
            <svg viewBox="0 0 56 56" className="h-full w-full">
              <polygon points="28,8 33,28 28,24 23,28" fill="#dc2626" />
              <polygon points="28,48 33,28 28,32 23,28" fill="#475569" />
              <text
                x="28"
                y="6"
                textAnchor="middle"
                fontSize="8"
                fontWeight="bold"
                fill="#dc2626"
              >
                N
              </text>
            </svg>
          </button>,
          slots.compass,
        )}
      {basemapDown && (
        <div
          role="status"
          data-testid="basemap-unavailable"
          className="pointer-events-none absolute left-1/2 z-10 max-w-[calc(100%-7rem)] -translate-x-1/2 rounded-lg bg-amber-900/90 px-3 py-1.5 text-center text-xs text-amber-100 shadow-lg"
          style={{ top: 'var(--pt-toolbar-h, 56px)' }}
        >
          Satellite imagery unavailable. Your paddocks, runs and points still work; try another source under
          Imagery.
        </div>
      )}
      {drawingShape && (
        <div className="absolute bottom-6 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3 rounded-lg bg-slate-900/95 px-4 py-2 text-sm text-slate-100 shadow-xl max-md:bottom-16 max-md:w-[calc(100%-1.5rem)] max-md:flex-wrap max-md:gap-2 max-md:px-3">
          <span>{hint}</span>
          {measure && (
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-brand">
              {measure}
            </span>
          )}
          <button
            onClick={finishDrawing}
            className="rounded-md bg-brand px-3 py-1 font-medium text-white max-md:min-h-[44px] max-md:px-4"
          >
            Finish
          </button>
          <button
            onClick={cancelDrawing}
            className="rounded-md bg-slate-700 px-3 py-1 max-md:min-h-[44px] max-md:px-4"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
