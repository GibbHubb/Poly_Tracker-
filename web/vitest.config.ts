// PT36 — test runner config, kept apart from vite.config.ts so the build
// (PWA plugin, chunking) and the tests do not have to agree on anything.
// Each test file still picks its own environment with `@vitest-environment`.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/lib/**/*.ts', 'src/hooks/**/*.ts'],
      exclude: ['**/*.test.*'],
      reporter: ['text-summary', 'text'],
      // A FLOOR, set to what the suite achieved on 2026-10-02 (rounded down).
      // It may only go up: raise it when coverage rises, never lower it to pass.
      // Measured 52.04 / 85.28 / 62.13 / 52.04 (PT36); raised to 57.89 / 85.37 /
      // 67.22 / 57.89 by PT41's circle-mode tests. The low line figure is honest:
      // mapStyle, exportPdf, circleMode, tileCache and downscale need WebGL, a
      // canvas or Cache Storage and are verified in a browser, not here.
      //
      // PT46 — vitest 3 → 4 changed how v8 coverage is COUNTED: v4's AST-aware
      // remapping changes the denominators themselves (statements 1897 → 1094,
      // branches 517 → 616, functions 156 → 240) over the same `include`.
      // Same source, same 184 tests, measured on 2026-11-25
      // (statements / branches / functions / lines):
      //   vitest 3: 69.53 / 88.39 / 69.87 / 69.53
      //   vitest 4: 68.37 / 69.15 / 61.66 / 68.03
      // So all four floors are re-based on the new instrument (rounded down),
      // not lowered because coverage fell. Against v3's figures every metric
      // reads lower; lines and statements are only higher than the old 57
      // floor. Same rule from here: only ever raise them.
      //
      // PT52 — behavioural tests for api, sync, mapStyle, downscale and
      // exportPdf (jspdf run for real under jsdom). Measured on 2026-12-01 over
      // origin/main f136d9e (statements / branches / functions / lines):
      //   before: 69.36 / 70.28 / 62.70 / 69.02
      //   after:  86.28 / 82.86 / 80.73 / 87.67
      // Floors sit about 1 point under the new figures. With the PDF list
      // overflow tests (PT52 review): 86.69 / 83.17 / 80.89 / 87.98, so
      // branches went 81 → 82.
      thresholds: {
        lines: 86,
        statements: 85,
        branches: 82,
        functions: 79,
      },
    },
  },
});
