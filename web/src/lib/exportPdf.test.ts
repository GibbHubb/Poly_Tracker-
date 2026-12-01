// @vitest-environment jsdom
/**
 * PT52 — the A3 farm export, run for real. jspdf works under jsdom, so the
 * document exportFarmPdf builds is captured at `save` (instead of a download)
 * and read back: its page count, the image it embedded, and the text on it.
 * Only the MapLibre map is stood in for: a canvas of a chosen size and a
 * bearing, and an `idle` event.
 *
 * jspdf puts its methods on each instance, not the prototype, so the real
 * constructor is wrapped: each document it makes gets `save` replaced and its
 * `addImage` / `setFillColor` calls recorded, then behaves exactly as before.
 */
import type { jsPDF } from 'jspdf';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Farm, GeoJsonFeature, GeoJsonFeatureCollection } from './api';
import { exportFarmPdf } from './exportPdf';

interface Captured {
  doc: jsPDF;
  filename: string;
  pdf: string;
}

const rec = vi.hoisted(() => ({
  captured: null as Captured | null,
  addImage: [] as unknown[][],
  fills: [] as unknown[][],
}));

vi.mock('jspdf', async (importOriginal) => {
  const real = await importOriginal<typeof import('jspdf')>();
  function RecordingJsPDF(...args: ConstructorParameters<typeof real.jsPDF>) {
    const doc = new real.jsPDF(...args);
    const addImage = doc.addImage.bind(doc);
    const setFillColor = doc.setFillColor.bind(doc);
    doc.addImage = ((...a: unknown[]) => {
      rec.addImage.push(a);
      return (addImage as (...x: unknown[]) => jsPDF)(...a);
    }) as typeof doc.addImage;
    doc.setFillColor = ((...a: unknown[]) => {
      rec.fills.push(a);
      return (setFillColor as (...x: unknown[]) => jsPDF)(...a);
    }) as typeof doc.setFillColor;
    doc.save = ((filename?: string) => {
      // Uncompressed by default, so the content streams are readable as latin1.
      const bytes = new Uint8Array(doc.output('arraybuffer'));
      rec.captured = { doc, filename: String(filename), pdf: new TextDecoder('latin1').decode(bytes) };
      return doc;
    }) as typeof doc.save;
    return doc;
  }
  return { ...real, jsPDF: RecordingJsPDF };
});

// A real 1x1 PNG, so addImage has to decode it.
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function fakeMap(opts: { width?: number; height?: number; bearing?: number; idle?: boolean } = {}) {
  const { width = 1600, height = 900, bearing = 0, idle = true } = opts;
  let onIdle: (() => void) | null = null;
  const canvas = { width, height, toDataURL: vi.fn(() => PNG_1PX) };
  const map = {
    getCanvas: () => canvas,
    getBearing: () => bearing,
    once: vi.fn((ev: string, cb: () => void) => {
      if (ev === 'idle') onIdle = cb;
    }),
    triggerRepaint: vi.fn(() => {
      if (idle) queueMicrotask(() => onIdle?.());
    }),
  };
  return { map: map as unknown as MapLibreMap, canvas, raw: map };
}

const fc = (features: GeoJsonFeature[]): GeoJsonFeatureCollection => ({ type: 'FeatureCollection', features });
const feat = (properties: Record<string, unknown>): GeoJsonFeature => ({ type: 'Feature', geometry: null, properties });
const farm: Farm = { id: 'f1', name: 'Gibson Downs', owner: null, created_at: '2026-01-01T00:00:00Z' };

beforeEach(() => {
  rec.captured = null;
  rec.addImage = [];
  rec.fills = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Every string drawn with Tj, in drawing order, with PDF escapes undone. */
function texts(pdf: string): string[] {
  return [...pdf.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) =>
    m[1]!.replace(/\\([()\\])/g, '$1'),
  );
}
const pageCount = (pdf: string) => (pdf.match(/\/Type \/Page\b(?!s)/g) ?? []).length;

async function run(args: Partial<Parameters<typeof exportFarmPdf>[0]> = {}) {
  await exportFarmPdf({
    map: fakeMap().map,
    farm,
    paddocks: fc([]),
    polyRuns: fc([]),
    features: fc([]),
    ...args,
  });
  expect(rec.captured).not.toBeNull();
  return rec.captured!;
}

describe('exportFarmPdf', () => {
  it('produces a one-page A3 landscape PDF named after the farm, with the map image embedded', async () => {
    const { map, canvas } = fakeMap();
    const { doc, filename, pdf } = await run({ map });

    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pageCount(pdf)).toBe(1);
    expect(doc.getNumberOfPages()).toBe(1);
    // A3 landscape: 420 x 297 mm = 1190.55 x 841.89 pt.
    const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf)!;
    expect(Number(box[1])).toBeCloseTo(1190.55, 2);
    expect(Number(box[2])).toBeCloseTo(841.89, 2);
    expect(filename).toBe('Gibson_Downs_map.pdf');
    expect(canvas.toDataURL).toHaveBeenCalledWith('image/png');
    expect(pdf).toMatch(/\/Subtype \/Image/);
    expect(pdf).toMatch(/\/Width 1\b/);
  });

  it('writes the farm name, the export time and each section with its count and entries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T09:15:00'));
    const { pdf } = await run({
      paddocks: fc([
        feat({ name: 'House paddock', area_m2: '123400', color: '#84cc16' }),
        feat({ name: 'Calf pen', area_m2: 850 }),
        feat({ area_m2: null }),
      ]),
      polyRuns: fc([feat({ name: 'Main line', length_m: 1240 }), feat({ name: 'Spur', length_m: '87.6' })]),
      features: fc([
        feat({ name: 'North trough', type: 'trough' }),
        feat({ type: 'bore' }),
        feat({}),
      ]),
    });

    expect(texts(pdf)).toEqual([
      'Gibson Downs',
      new Date('2026-11-30T09:15:00').toLocaleString(),
      'N', // compass
      'Paddocks (3)',
      'House paddock  \xb7  12.34 ha',
      'Calf pen  \xb7  850 m\xb2',
      'Unnamed',
      'Poly runs (2)',
      'Main line  \xb7  1.24 km',
      'Spur  \xb7  88 m',
      'Points (3)',
      'North trough  \xb7  trough',
      'bore  \xb7  bore',
      'other  \xb7  other',
    ]);
  });

  it('with no farm, titles it "Farm map" and names the file farm_map.pdf; empty sections still show (0)', async () => {
    const { pdf, filename } = await run({ farm: null });
    expect(texts(pdf)).toEqual(expect.arrayContaining(['Farm map', 'Paddocks (0)', 'Poly runs (0)', 'Points (0)']));
    expect(filename).toBe('farm_map.pdf');
  });

  it('a farm name with spaces and symbols becomes a safe file name', async () => {
    const { filename } = await run({ farm: { ...farm, name: 'Smith & Sons / Block #2' } });
    expect(filename).toBe('Smith_Sons_Block_2_map.pdf');
  });

  it('fits a wide view to the map box width, keeping its aspect ratio', async () => {
    await run({ map: fakeMap({ width: 1600, height: 900 }).map });
    // Box: 420 - 2*10 margin - 78 column - 6 gap = 316 mm wide, 265 mm tall.
    const [, fmt, x, y, w, h] = rec.addImage[0]!;
    expect([fmt, x, y, w]).toEqual(['PNG', 10, 22, 316]);
    expect(h).toBeCloseTo(316 / (1600 / 900), 6);
  });

  it('fits a tall view to the map box height instead', async () => {
    await run({ map: fakeMap({ width: 900, height: 1600 }).map });
    const [, , , , w, h] = rec.addImage[0]!;
    expect(h).toBe(265);
    expect(w).toBeCloseTo(265 * (900 / 1600), 6);
  });

  it('a view only slightly taller than the box is capped too (no spill below the page margin)', async () => {
    // 1000x900 at full width would be 284.4 mm tall; the box is 265.
    await run({ map: fakeMap({ width: 1000, height: 900 }).map });
    const [, , , , w, h] = rec.addImage[0]!;
    expect(h).toBe(265);
    expect(w).toBeCloseTo(265 * (1000 / 900), 6);
  });

  it('swatches use the feature colour, else the default for its kind', async () => {
    await run({
      paddocks: fc([feat({ name: 'p', color: '#ef4444' }), feat({ name: 'q', color: 'not-a-colour' })]),
      polyRuns: fc([feat({ name: 'r' })]),
      features: fc([feat({ name: 'b', type: 'bore' }), feat({ name: 'u', type: 'unknown-kind' })]),
    });

    // The first four fills are the compass; the list swatches follow in order.
    expect(rec.fills.slice(4)).toEqual([
      [239, 68, 68], // #ef4444 as given
      [100, 116, 139], // unparseable colour falls back to slate
      [249, 115, 22], // poly run default #f97316
      [245, 158, 11], // bore #f59e0b from FEATURE_COLORS
      [56, 189, 248], // unknown type → #38bdf8
    ]);
  });

  it('waits for the map to go idle before capturing the canvas', async () => {
    const { map, raw, canvas } = fakeMap();
    await run({ map });
    expect(raw.once).toHaveBeenCalledWith('idle', expect.any(Function));
    expect(raw.triggerRepaint).toHaveBeenCalled();
    expect(raw.triggerRepaint.mock.invocationCallOrder[0]!).toBeLessThan(canvas.toDataURL.mock.invocationCallOrder[0]!);
  });

  it('still exports after a 4 s cap when the map never reports idle', async () => {
    vi.useFakeTimers();
    const { map, canvas } = fakeMap({ idle: false });
    const done = exportFarmPdf({ map, farm, paddocks: fc([]), polyRuns: fc([]), features: fc([]) });
    await vi.advanceTimersByTimeAsync(3999);
    expect(canvas.toDataURL).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(rec.captured?.filename).toBe('Gibson_Downs_map.pdf');
  });
});
