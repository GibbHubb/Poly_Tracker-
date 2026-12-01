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
  /** Every text drawn: label, x/y in mm, and the page it went on. */
  text: [] as { s: string; x: number; y: number; page: number }[],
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
    const text = doc.text.bind(doc);
    doc.text = ((s: string, x: number, y: number, ...rest: unknown[]) => {
      rec.text.push({ s, x, y, page: doc.getCurrentPageInfo().pageNumber });
      return (text as (...x: unknown[]) => jsPDF)(s, x, y, ...rest);
    }) as typeof doc.text;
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
  rec.text = [];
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

  // PT52 regression: the list used to stop at the bottom of page 1 without a
  // word. Past ~43 rows every later paddock, and every poly run and point
  // after it, was missing, and the next headings were drawn below the page.
  describe('a feature list longer than one page', () => {
    const paddocks = fc(Array.from({ length: 60 }, (_, i) => feat({ name: `Paddock ${i + 1}`, area_m2: 20000 })));
    const polyRuns = fc(Array.from({ length: 12 }, (_, i) => feat({ name: `Run ${i + 1}`, length_m: 300 })));
    const points = fc(Array.from({ length: 12 }, (_, i) => feat({ name: `Trough ${i + 1}`, type: 'trough' })));

    it('continues onto further pages and lists every entry exactly once', async () => {
      const { doc, pdf } = await run({ paddocks, polyRuns, features: points });
      expect(doc.getNumberOfPages()).toBe(2);
      expect(pageCount(pdf)).toBe(2);
      const drawn = rec.text.map((t) => t.s);
      for (let i = 1; i <= 60; i++) expect(drawn.filter((s) => s === `Paddock ${i}  ·  2.00 ha`)).toHaveLength(1);
      for (let i = 1; i <= 12; i++) {
        expect(drawn.filter((s) => s === `Run ${i}  ·  300 m`)).toHaveLength(1);
        expect(drawn.filter((s) => s === `Trough ${i}  ·  trough`)).toHaveLength(1);
      }
      expect(drawn).toEqual(expect.arrayContaining(['Paddocks (60)', 'Poly runs (12)', 'Points (12)']));
    });

    it('draws nothing below the bottom margin or off the right edge', async () => {
      await run({ paddocks, polyRuns, features: points });
      for (const t of rec.text) {
        expect(t.y, t.s).toBeLessThanOrEqual(297 - 10);
        expect(t.x, t.s).toBeLessThanOrEqual(420 - 10);
      }
    });

    it('titles the continuation page', async () => {
      await run({ paddocks, polyRuns, features: points });
      const page2 = rec.text.filter((t) => t.page === 2).map((t) => t.s);
      expect(page2[0]).toBe('Gibson Downs (continued)');
    });

    it('a heading that would sit within 8 mm of the bottom moves with its first entry', async () => {
      // 41 paddock rows leave y at 280 mm: without the keep-together check the
      // "Poly runs" heading lands at 282 (page 1) and its first run on page 2.
      await run({ paddocks: fc(paddocks.features.slice(0, 41)), polyRuns, features: points });
      const i = rec.text.findIndex((t) => t.s === 'Poly runs (12)');
      expect(i).toBeGreaterThanOrEqual(0);
      const [h, first] = [rec.text[i]!, rec.text[i + 1]!];
      expect(first.s).toBe('Run 1  ·  300 m');
      expect(first.page).toBe(h.page);
      expect(first.x - 5).toBe(h.x); // same column (entry text sits after its swatch)
      expect(first.y).toBeGreaterThan(h.y);
      expect(h.page).toBe(2);
    });

    it('an empty section heading needs no room for an entry, so it stays at the foot of the page', async () => {
      await run({ paddocks: fc(paddocks.features.slice(0, 41)), polyRuns: fc([]), features: fc([feat({ name: 'Tap', type: 'tap' })]) });
      const empty = rec.text.find((t) => t.s === 'Poly runs (0)')!;
      expect([empty.page, empty.y]).toEqual([1, 282]);
      const pts = rec.text.findIndex((t) => t.s === 'Points (1)');
      expect(rec.text[pts]!.page).toBe(2);
      expect(rec.text[pts + 1]).toMatchObject({ s: 'Tap  ·  tap', page: 2 });
    });

    it('a list that fits (34 entries) stays on one page', async () => {
      const { doc } = await run({ paddocks: fc(paddocks.features.slice(0, 10)), polyRuns, features: points });
      expect(doc.getNumberOfPages()).toBe(1);
    });
  });

  describe('a list several pages long (250 entries)', () => {
    const big = {
      paddocks: fc(Array.from({ length: 230 }, (_, i) => feat({ name: `P${i + 1}`, area_m2: 5000 }))),
      polyRuns: fc(Array.from({ length: 10 }, (_, i) => feat({ name: `R${i + 1}`, length_m: 50 }))),
      features: fc(Array.from({ length: 10 }, (_, i) => feat({ name: `T${i + 1}`, type: 'tank' }))),
    };
    const isHeading = (s: string) => /^(Paddocks|Poly runs|Points) \(\d+\)$/.test(s);
    /** The list texts (not the page titles, date or compass), with their column x. */
    const listTexts = () =>
      rec.text
        .filter((t) => isHeading(t.s) || /^(P|R|T)\d+  /.test(t.s))
        .map((t) => ({ ...t, col: isHeading(t.s) ? t.x : t.x - 5 }));

    it('fills page 2 column by column and runs onto a third page', async () => {
      const { doc, pdf } = await run(big);
      expect(doc.getNumberOfPages()).toBe(3);
      expect(pageCount(pdf)).toBe(3);
      const later = listTexts().filter((t) => t.page > 1);
      expect(new Set(later.map((t) => t.col))).toEqual(new Set([10, 94, 178, 262]));
      // Page 1 keeps the single right-hand column beside the map.
      expect(new Set(listTexts().filter((t) => t.page === 1).map((t) => t.col))).toEqual(new Set([332]));
    });

    it('prints every entry exactly once, and no two overlap', async () => {
      await run(big);
      const drawn = rec.text.map((t) => t.s);
      for (let i = 1; i <= 230; i++) expect(drawn.filter((s) => s === `P${i}  ·  5000 m²`)).toHaveLength(1);
      for (let i = 1; i <= 10; i++) {
        expect(drawn.filter((s) => s === `R${i}  ·  50 m`)).toHaveLength(1);
        expect(drawn.filter((s) => s === `T${i}  ·  tank`)).toHaveLength(1);
      }
      const byColumn = new Map<string, number[]>();
      for (const t of listTexts()) {
        const k = `${t.page}:${t.col}`;
        byColumn.set(k, [...(byColumn.get(k) ?? []), t.y]);
      }
      for (const [k, ys] of byColumn) {
        const sorted = [...ys].sort((a, b) => a - b);
        for (let j = 1; j < sorted.length; j++) expect(sorted[j]! - sorted[j - 1]!, k).toBeGreaterThanOrEqual(6);
        expect(sorted.at(-1)!, k).toBeLessThanOrEqual(287);
      }
    });
  });

  it('a long name is cut to its 78 mm column with "..." instead of running into the next', async () => {
    const long = 'North-east lucerne flat beside the old Gibson homestead dam and the creek crossing';
    const { doc } = await run({ paddocks: fc([feat({ name: long, area_m2: 250000 }), feat({ name: 'Short', area_m2: 1 })]) });
    const t = rec.text.find((x) => x.s.startsWith('North-east'))!;
    expect(t.s).not.toBe(`${long}  ·  25.00 ha`);
    expect(t.s.endsWith('...')).toBe(true);
    expect(long.startsWith(t.s.slice(0, -3))).toBe(true);
    doc.setFontSize(9);
    // Column 332..410 mm, text starts after the 5 mm swatch.
    expect(t.x + doc.getTextWidth(t.s)).toBeLessThanOrEqual(332 + 78);
    expect(t.x + doc.getTextWidth(`${long}  ·  25.00 ha`)).toBeGreaterThan(332 + 78);
    expect(rec.text.some((x) => x.s === 'Short  ·  1 m²')).toBe(true); // short labels untouched
  });
});
