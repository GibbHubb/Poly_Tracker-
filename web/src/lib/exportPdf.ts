import { jsPDF } from 'jspdf';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Farm, GeoJsonFeatureCollection } from './api';
import { FEATURE_COLORS } from './mapStyle';
import { formatArea, formatLength } from './units';

interface ExportArgs {
  map: MapLibreMap;
  farm: Farm | null;
  paddocks: GeoJsonFeatureCollection;
  polyRuns: GeoJsonFeatureCollection;
  features: GeoJsonFeatureCollection;
}

/** Compass rose: white disc, red north arrow + grey south, "N" label. */
function drawCompass(
  doc: jsPDF,
  cx: number,
  cy: number,
  r: number,
  bearingDeg: number,
): void {
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(71, 85, 105);
  doc.setLineWidth(0.3);
  doc.circle(cx, cy, r, 'FD');

  const a = (-bearingDeg * Math.PI) / 180; // ccw from up
  const sin = Math.sin(a);
  const cos = Math.cos(a);
  const tipR = r * 0.82;
  const baseR = r * 0.18;
  const halfW = r * 0.22;

  // North half (red)
  const nx = cx + sin * tipR;
  const ny = cy - cos * tipR;
  const nbx1 = cx + cos * halfW;
  const nby1 = cy + sin * halfW;
  const nbx2 = cx - cos * halfW;
  const nby2 = cy - sin * halfW;
  doc.setFillColor(220, 38, 38);
  doc.triangle(nx, ny, nbx1, nby1, nbx2, nby2, 'F');

  // South half (grey)
  const sx = cx - sin * tipR;
  const sy = cy + cos * tipR;
  doc.setFillColor(71, 85, 105);
  doc.triangle(sx, sy, nbx1, nby1, nbx2, nby2, 'F');

  // "N" label outside the disc on the north side
  const lx = cx + sin * (r + 1.8);
  const ly = cy - cos * (r + 1.8) + 1;
  doc.setFontSize(7);
  doc.setTextColor(220, 38, 38);
  doc.text('N', lx, ly, { align: 'center' });

  // Tiny centre dot
  doc.setFillColor(15, 23, 42);
  doc.circle(cx, cy, baseR, 'F');
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [100, 116, 139];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Resolve once the map has finished rendering the current view. */
function waitForIdle(map: MapLibreMap): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    const t = window.setTimeout(done, 4000); // safety cap
    map.once('idle', () => {
      window.clearTimeout(t);
      done();
    });
    map.triggerRepaint();
  });
}

/**
 * Build an A3-landscape PDF of exactly the current map view (centre, zoom,
 * basemap and all rendered features) plus a header and a feature list. Runs
 * entirely client-side — no server/Puppeteer — so it always matches what the
 * user sees on screen.
 */
export async function exportFarmPdf({
  map,
  farm,
  paddocks,
  polyRuns,
  features,
}: ExportArgs): Promise<void> {
  await waitForIdle(map);
  const img = map.getCanvas().toDataURL('image/png');

  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a3' });
  const pageW = 420;
  const pageH = 297;
  const margin = 10;
  const colW = 78; // right-hand info column

  // Header
  doc.setFontSize(20);
  doc.setTextColor(15, 23, 42);
  doc.text(farm?.name ?? 'Farm map', margin, 16);
  doc.setFontSize(10);
  doc.setTextColor(100, 116, 139);
  doc.text(new Date().toLocaleString(), pageW - margin, 16, {
    align: 'right',
  });

  // Map image — fit current view into the left box, preserving aspect.
  const boxX = margin;
  const boxY = 22;
  const boxW = pageW - margin * 2 - colW - 6;
  const boxH = pageH - boxY - margin;
  const canvas = map.getCanvas();
  const ar = canvas.width / canvas.height;
  let w = boxW;
  let h = w / ar;
  if (h > boxH) {
    h = boxH;
    w = h * ar;
  }
  doc.addImage(img, 'PNG', boxX, boxY, w, h);
  doc.setDrawColor(203, 213, 225);
  doc.rect(boxX, boxY, w, h);

  // Compass rose, bottom-right of the map image. Arrow points to true north
  // on the captured image, accounting for any map bearing the user set.
  drawCompass(doc, boxX + w - 14, boxY + h - 14, 9, map.getBearing());

  // Right column: counts + per-feature list with colour swatches.
  //
  // PT52 — the list used to stop at the bottom margin without a word: past
  // ~43 rows every later entry was dropped, and the headings after it were
  // drawn below the page. It now flows on: into more columns on continuation
  // pages, then onto new pages, so every entry is printed once.
  const listTop = 26;
  const bottom = pageH - margin;
  const colGap = 6;
  let page = 1;
  let x = pageW - margin - colW;
  let y = listTop;
  /** Make sure `need` mm below the current baseline still fits; else move on. */
  const room = (need: number) => {
    if (y + need <= bottom) return;
    if (page > 1 && x + colGap + colW * 2 <= pageW - margin) {
      x += colW + colGap;
      y = listTop;
      return;
    }
    doc.addPage();
    page += 1;
    doc.setFontSize(14);
    doc.setTextColor(15, 23, 42);
    doc.text(`${farm?.name ?? 'Farm map'} (continued)`, margin, 16);
    doc.setFontSize(9);
    x = margin;
    y = listTop;
  };
  /** Cut a label to `maxW` mm at the current font size, ending in "...". */
  const fit = (label: string, maxW: number) => {
    if (doc.getTextWidth(label) <= maxW) return label;
    let s = label;
    while (s.length > 0 && doc.getTextWidth(`${s}...`) > maxW) s = s.slice(0, -1);
    return `${s.trimEnd()}...`;
  };
  const line = (
    label: string,
    color: string | undefined,
    indent = 0,
  ) => {
    room(0);
    if (color) {
      const [r, g, b] = hexToRgb(color);
      doc.setFillColor(r, g, b);
      doc.circle(x + indent + 1.5, y - 1.5, 1.5, 'F');
    }
    doc.setTextColor(15, 23, 42);
    // A long name must not run into the next column (or off the page).
    const textX = x + indent + (color ? 5 : 0);
    doc.text(fit(label, x + colW - textX), textX, y);
    y += 6;
  };
  const heading = (t: string, entries: number) => {
    // Keep the heading with its first entry (2 mm above, 6 mm to the entry);
    // an empty section only needs room for the heading itself.
    room(entries > 0 ? 8 : 2);
    y += 2;
    doc.setFontSize(12);
    doc.setTextColor(13, 118, 110);
    doc.text(t, x, y);
    y += 6;
    doc.setFontSize(9);
  };

  doc.setFontSize(9);
  heading(`Paddocks (${paddocks.features.length})`, paddocks.features.length);
  for (const f of paddocks.features) {
    const area = formatArea(f.properties.area_m2);
    line(
      `${String(f.properties.name ?? 'Unnamed')}${area ? `  ·  ${area}` : ''}`,
      typeof f.properties.color === 'string' ? f.properties.color : '#22d3ee',
    );
  }
  heading(`Poly runs (${polyRuns.features.length})`, polyRuns.features.length);
  for (const f of polyRuns.features) {
    const len = formatLength(f.properties.length_m);
    line(
      `${String(f.properties.name ?? 'Unnamed')}${len ? `  ·  ${len}` : ''}`,
      typeof f.properties.color === 'string' ? f.properties.color : '#f97316',
    );
  }
  heading(`Points (${features.features.length})`, features.features.length);
  for (const f of features.features) {
    const type = String(f.properties.type ?? 'other');
    line(
      `${String(f.properties.name ?? type)}  ·  ${type}`,
      typeof f.properties.color === 'string'
        ? f.properties.color
        : (FEATURE_COLORS[type] ?? '#38bdf8'),
    );
  }

  const safe = (farm?.name ?? 'farm').replace(/[^a-z0-9-_]+/gi, '_');
  doc.save(`${safe}_map.pdf`);
}
