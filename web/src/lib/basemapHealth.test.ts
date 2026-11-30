import { describe, expect, it } from 'vitest';
import { BASEMAP_STALL_MS, BasemapHealth } from './basemapHealth';
import { SATELLITE_LAYER, baseStyle, satelliteSource } from './mapStyle';

const tile = (state: string) => ({ state });

describe('BasemapHealth (PT51)', () => {
  it('is loading before any tile and before the stall threshold', () => {
    const h = new BasemapHealth(0);
    expect(h.status(0)).toBe('loading');
    expect(h.status(BASEMAP_STALL_MS - 1)).toBe('loading');
  });

  it('is unavailable once every requested tile has errored (404s fire no error event)', () => {
    const h = new BasemapHealth(0);
    const a = tile('loading');
    const b = tile('loading');
    h.track(a);
    h.track(b);
    expect(h.status(100)).toBe('loading');
    a.state = 'errored';
    expect(h.status(200)).toBe('loading'); // b still in flight
    b.state = 'errored';
    expect(h.status(300)).toBe('unavailable');
  });

  it('is unavailable when nothing has loaded within the stall window (requests that never answer)', () => {
    const h = new BasemapHealth(1_000, 5_000);
    h.track(tile('loading'));
    expect(h.status(5_999)).toBe('loading');
    expect(h.status(6_000)).toBe('unavailable');
  });

  it('is unavailable after the stall window even if no tile was ever requested', () => {
    expect(new BasemapHealth(0, 10).status(10)).toBe('unavailable');
  });

  it('turns ok on the first loaded tile and stays ok (latched)', () => {
    const h = new BasemapHealth(0, 10);
    const a = tile('errored');
    const b = tile('loading');
    h.track(a);
    h.track(b);
    b.state = 'loaded';
    expect(h.status(50)).toBe('ok');
    b.state = 'errored';
    h.track(tile('errored'));
    expect(h.status(10_000)).toBe('ok');
  });

  it('counts reloading and expired tiles as having loaded', () => {
    for (const s of ['reloading', 'expired']) {
      const h = new BasemapHealth(0);
      h.track(tile(s));
      expect(h.status(1)).toBe('ok');
    }
  });

  it('ignores aborted (unloaded) tiles when deciding all-errored', () => {
    const h = new BasemapHealth(0);
    h.track(tile('errored'));
    h.track(tile('unloaded'));
    expect(h.status(1)).toBe('unavailable');
  });

  it('ignores events without a usable tile', () => {
    const h = new BasemapHealth(0);
    h.track(undefined);
    h.track(null);
    h.track({} as { state: string });
    expect(h.status(1)).toBe('loading');
  });
});

describe('baseStyle / satelliteSource (PT51)', () => {
  it('creates the map with no network-backed source, so `load` cannot wait on imagery', () => {
    const s = baseStyle();
    expect(s.version).toBe(8);
    expect(s.sources).toEqual({});
    expect(s.layers).toEqual([]);
    expect(s.glyphs).toContain('fonts/{fontstack}/{range}.pbf');
  });

  it('builds the satellite raster source from the provider config', () => {
    const esri = satelliteSource('esri');
    expect(esri.type).toBe('raster');
    expect(esri.tileSize).toBe(256);
    expect(esri.tiles?.[0]).toContain('arcgisonline.com');
    expect(satelliteSource('qld').tiles?.[0]).toContain('information.qld.gov.au');
    expect(satelliteSource().tileSize).toBe(512);
    expect(SATELLITE_LAYER).toMatchObject({ id: 'satellite', type: 'raster', source: 'satellite' });
  });
});
