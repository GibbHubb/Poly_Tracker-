// PT32 — fail the build when any emitted script is over budget.
//
// Run after `vite build`. Sizes are raw (minified, uncompressed) bytes, the
// same figure vite prints in its chunk table, in vite's kB (1,000 bytes).
// Scope is dist/assets/*.js and *.mjs (every chunk and the MapLibre worker);
// dist/sw.js (~27 kB) is outside it.
//
// Every script is held to DEFAULT_KB unless CHUNK_BUDGETS names it. Anything
// that pushes an unnamed chunk past 700 kB has to be split or justified, not
// waved through: the entry chunk in particular (index-*.js, ~288 kB) is what
// every screen pays for.
//
// PT50 — the explicit exceptions. Each is a vendor file that only the lazily
// loaded map screen (App.tsx -> lazy FarmMap -> MapView) pulls in, so it never
// rides on the entry, and each is set to its measured size plus ~5 %: a
// MapLibre bump that grows it more than that is a decision, not a surprise.
// A rule that matches no emitted file fails the check, so a renamed chunk
// cannot leave a dead exception behind.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_KB = Number(process.env.BUNDLE_BUDGET_KB ?? 700);

/** Chunk name (the file name without `-<8-char hash>.<ext>`) -> budget and why. */
const CHUNK_BUDGETS = {
  maplibre: {
    kb: 1148,
    reason:
      'PT50 — maplibre-gl 6 main module, measured 1,093.18 kB (+5 % = 1,148). v6 ships ESM only and its ' +
      'dist/maplibre-gl.mjs is 1,106 kB minified as published, so there is nothing left to split. Own ' +
      'manualChunk (vite.config.ts), loaded only by the lazy map screen; required to clear GHSA-jrc7-96c5-q579.',
  },
  'maplibre-gl-worker': {
    kb: 578,
    reason:
      'PT50 — maplibre-gl 6 web worker module, measured 550.75 kB (+5 % = 578). A same-origin file set with ' +
      'setWorkerUrl (MapView.tsx), fetched by the worker thread in parallel, never parsed on the main thread.',
  },
};

const HASH_LEN = 8; // vite's default [hash] length

/** `maplibre-gl-worker-BZdkatZW.mjs` -> `maplibre-gl-worker`; null if the name is not `<name>-<hash>.<ext>`. */
function chunkName(file) {
  const ext = file.endsWith('.mjs') ? 4 : file.endsWith('.js') ? 3 : -1;
  if (ext < 0) return null;
  const stem = file.slice(0, -ext);
  if (stem.length <= HASH_LEN + 1 || stem[stem.length - HASH_LEN - 1] !== '-') return null;
  return stem.slice(0, -(HASH_LEN + 1));
}

const dir = fileURLToPath(new URL('../dist/assets/', import.meta.url));

let files;
try {
  // PT46 — .mjs too: MapLibre 6's worker is emitted as an .mjs file.
  files = readdirSync(dir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
} catch {
  console.error('check-bundle-budget: dist/assets not found — run `npm run build` first.');
  process.exit(2);
}
if (files.length === 0) {
  console.error('check-bundle-budget: no scripts in dist/assets — refusing to pass an empty build.');
  process.exit(2);
}

const used = new Set();
const rows = files
  .map((f) => {
    const name = chunkName(f);
    const rule = name != null && Object.hasOwn(CHUNK_BUDGETS, name) ? CHUNK_BUDGETS[name] : null;
    if (rule) used.add(name);
    return { f, kb: statSync(join(dir, f)).size / 1000, budget: rule ? rule.kb : DEFAULT_KB, named: !!rule };
  })
  .sort((a, b) => b.kb - a.kb);
const over = rows.filter((r) => r.kb > r.budget);
for (const r of rows) {
  const tag = r.kb > r.budget ? 'OVER' : '  ok';
  const note = r.named ? `  (own budget ${r.budget} kB)` : '';
  console.log(`${tag}  ${r.kb.toFixed(2).padStart(9)} kB  ${r.f}${note}`);
}
const dead = Object.keys(CHUNK_BUDGETS).filter((n) => !used.has(n));
let failed = false;
if (dead.length) {
  console.error(`\ncheck-bundle-budget: budget rule(s) match no emitted script: ${dead.join(', ')}. Remove or rename them.`);
  failed = true;
}
if (over.length) {
  console.error(`\ncheck-bundle-budget: ${over.length} script(s) over budget (default ${DEFAULT_KB} kB).`);
  failed = true;
}
if (failed) process.exit(1);
const largestDefault = rows.find((r) => !r.named);
console.log(
  `\ncheck-bundle-budget: ${rows.length} scripts; default budget ${DEFAULT_KB} kB, largest under it ` +
    `${largestDefault ? largestDefault.kb.toFixed(2) : '0'} kB; named budgets: ` +
    Object.entries(CHUNK_BUDGETS).map(([n, r]) => `${n} ${r.kb} kB`).join(', ') +
    '.',
);
