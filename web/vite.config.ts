import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      injectManifest: {
        // PT16 — `pbf` added so the self-hosted glyph ranges are precached.
        // Without it the files ship but are only fetched on demand, which is
        // exactly the online-only behaviour PT16 exists to remove.
        // PT46 — `mjs`: MapLibre 6's worker is emitted as maplibre-gl-worker-*.mjs;
        // without it the worker is not precached and the map cannot start offline.
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2,pbf}'],
      },
      manifest: {
        name: 'Poly Tracker',
        short_name: 'PolyTracker',
        description: 'Offline GIS for cattle-farm water infrastructure',
        theme_color: '#0f766e',
        background_color: '#0f172a',
        display: 'standalone',
        start_url: '/',
        icons: [],
      },
      devOptions: { enabled: false },
    }),
  ],
  // PT46 — the PT32 alias to `maplibre-gl-csp.js` is gone: MapLibre 6 is
  // ESM-only and ships no CSP/UMD build. Its worker is always a separate file
  // now (maplibre-gl-worker.mjs, wired with setWorkerUrl in MapView.tsx).
  build: {
    // PT32 — vite's 500 kB warning is noise next to a hard budget. The real
    // gate is `npm run check:bundle` (scripts/check-bundle-budget.mjs), which
    // fails CI when any chunk is over 700 kB; this only matches the warning.
    // PT50 — 1,148: the largest named exception there (the maplibre chunk, 1,093
    // kB on v6). Every other chunk is still held to 700 kB by check:bundle.
    chunkSizeWarningLimit: 1148,
    rollupOptions: {
      output: {
        // PT32 — MapLibre and mapbox-gl-draw change only on a dependency bump,
        // so each gets a long-lived chunk of its own instead of riding inside
        // the map screen's chunk and being re-downloaded on every app release.
        // (Two chunks, not one: draw is versioned separately from MapLibre.)
        // PT50 — the chunk NAME 'maplibre' is load-bearing: check-bundle-budget.mjs
        // gives that chunk its own budget, and fails if no chunk carries the name.
        manualChunks(id) {
          // Rollup's CommonJS interop helpers are shared by the entry (dexie,
          // zustand) and MapLibre. Left alone they land in the maplibre chunk
          // and the entry imports it statically — every screen then downloads
          // MapLibre, which is exactly what this split exists to stop.
          if (id.includes('commonjsHelpers')) return 'cjs-helpers';
          if (/[\\/]node_modules[\\/]maplibre-gl[\\/]/.test(id)) return 'maplibre';
          if (/[\\/]node_modules[\\/]@mapbox[\\/]mapbox-gl-draw[\\/]/.test(id)) return 'mapbox-gl-draw';
          return undefined;
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: true,
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY ?? 'http://api:3001',
        changeOrigin: true,
      },
    },
  },
});
