import { describe, expect, it, vi } from 'vitest';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { withClustersOff } from './clusters';

function fakeMap(loadedAfterCalls = 1) {
  const calls: Array<{ id: string; opts: unknown }> = [];
  let checks = 0;
  const onces: Array<{ type: string; cb: () => void }> = [];
  const map = {
    style: { _loaded: true },
    isStyleLoaded: () => true,
    getSource: (id: string) => ({ setClusterOptions: (opts: unknown) => calls.push({ id, opts }) }),
    isSourceLoaded: () => ++checks > loadedAfterCalls,
    once: (type: string, cb: () => void) => onces.push({ type, cb }),
  } as unknown as MapLibreMap;
  return { map, calls, onces };
}

// PT32 — the PDF export draws every marker, then the map clusters again.
describe('withClustersOff', () => {
  it('turns clustering off around the export and back on after, toggling `cluster` only', async () => {
    const { map, calls } = fakeMap();
    const seen: unknown[] = [];
    const out = await withClustersOff(map, async () => {
      seen.push(...calls.map((c) => c.opts));
      return 'pdf';
    });
    expect(out).toBe('pdf');
    expect(seen).toEqual([{ cluster: false }, { cluster: false }]);
    // Never re-sends clusterRadius: MapLibre 3.6 would apply it unscaled.
    expect(calls.slice(2).map((c) => c.opts)).toEqual([{ cluster: true }, { cluster: true }]);
  });

  it('restores clustering when the export throws', async () => {
    const { map, calls } = fakeMap();
    await expect(withClustersOff(map, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(calls.at(-1)?.opts).toEqual({ cluster: true });
  });

  it('fails loudly, and restores, when the map never finishes redrawing', async () => {
    vi.useFakeTimers();
    const { map, calls } = fakeMap(Number.POSITIVE_INFINITY);
    const p = withClustersOff(map, async () => 'never');
    const assertion = expect(p).rejects.toThrow(/did not finish redrawing/);
    await vi.advanceTimersByTimeAsync(21000);
    await assertion;
    expect(calls.at(-1)?.opts).toEqual({ cluster: true });
    vi.useRealTimers();
  });

  // PT50 — MapLibre 5+ drops the style on a lost WebGL context.
  it('refuses, without toggling anything, while the style is gone or rebuilding', async () => {
    for (const style of [null, { _loaded: false }]) {
      const { map, calls } = fakeMap();
      (map as unknown as { style: unknown }).style = style;
      await expect(withClustersOff(map, async () => 'pdf')).rejects.toThrow(/recovering its graphics context/);
      expect(calls).toEqual([]);
    }
  });

  it('fails at once, and restores, when the context is lost mid-export', async () => {
    const { map, calls, onces } = fakeMap(Number.POSITIVE_INFINITY);
    const p = withClustersOff(map, async () => 'never');
    (map as unknown as { style: unknown }).style = null;
    await expect(p).rejects.toThrow(/recovering its graphics context/);
    // Nothing to toggle while the style is gone...
    expect(calls.map((c) => c.opts)).toEqual([{ cluster: false }, { cluster: false }]);
    // ...clustering comes back on the rebuilt style (its snapshot had it off).
    expect(onces.map((o) => o.type)).toEqual(['style.load']);
    (map as unknown as { style: unknown }).style = { _loaded: true };
    onces[0]?.cb();
    expect(calls.slice(2).map((c) => c.opts)).toEqual([{ cluster: true }, { cluster: true }]);
  });
});
