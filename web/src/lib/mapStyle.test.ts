// PT52 — the basemap maths the offline tile download (tileCache) and the layer
// switcher rely on. PT51's baseStyle / satelliteSource / SATELLITE_LAYER are
// pinned in basemapHealth.test.ts, so they are not repeated here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BULK_SAFE_PROVIDERS, basemapConfig, lngLatToTile, tileUrl } from './mapStyle';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('basemapConfig', () => {
  it('esri: 256 px ArcGIS World Imagery tiles to z22', () => {
    const c = basemapConfig('esri');
    expect(c.tiles).toEqual([
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    ]);
    expect(c).toMatchObject({ tileSize: 256, maxzoom: 22 });
    expect(c.attribution).toMatch(/Esri/);
  });

  it('qld: 256 px state imagery to z21', () => {
    const c = basemapConfig('qld');
    expect(c.tiles[0]).toMatch(/^https:\/\/spatial-img\.information\.qld\.gov\.au\/.+\/tile\/\{z\}\/\{y\}\/\{x\}$/);
    expect(c).toMatchObject({ tileSize: 256, maxzoom: 21 });
    expect(c.attribution).toMatch(/Queensland/);
  });

  it('mapbox: 512 px retina satellite tiles carrying the access token', () => {
    const c = basemapConfig('mapbox');
    expect(c.tiles[0]).toMatch(/^https:\/\/api\.mapbox\.com\/v4\/mapbox\.satellite\/\{z\}\/\{x\}\/\{y\}@2x\.jpg90\?access_token=/);
    expect(c).toMatchObject({ tileSize: 512, maxzoom: 22 });
  });

  it('only the providers whose terms allow it are bulk-downloadable (PT11)', () => {
    expect([...BULK_SAFE_PROVIDERS].sort()).toEqual(['esri', 'qld']);
    expect(BULK_SAFE_PROVIDERS.has('mapbox')).toBe(false);
  });
});

describe('tileUrl fills each template in its own axis order', () => {
  it('ArcGIS providers are z/y/x', () => {
    expect(tileUrl('esri', 10, 947, 593)).toBe(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/10/593/947',
    );
    expect(tileUrl('qld', 3, 1, 2)).toMatch(/\/tile\/3\/2\/1$/);
  });

  it('Mapbox is z/x/y', () => {
    expect(tileUrl('mapbox', 10, 947, 593)).toMatch(/\/mapbox\.satellite\/10\/947\/593@2x\.jpg90\?/);
  });
});

describe('lngLatToTile', () => {
  it('matches known slippy-map tiles', () => {
    expect(lngLatToTile(0, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(lngLatToTile(0, 0, 1)).toEqual({ x: 1, y: 1 });
    // Brisbane CBD at z10 is tile 947/593.
    expect(lngLatToTile(153.0251, -27.4698, 10)).toEqual({ x: 947, y: 593 });
    // The app's default Australia view.
    expect(lngLatToTile(134, -25.5, 4)).toEqual({ x: 13, y: 9 });
  });

  it('clamps the antimeridian and the poles onto the zoom grid', () => {
    // lng 180 would be column 2^z, one past the edge.
    expect(lngLatToTile(180, 0, 3)).toEqual({ x: 7, y: 4 });
    expect(lngLatToTile(-180, 0, 3)).toEqual({ x: 0, y: 4 });
    // Beyond Web Mercator's ±85.05° the formula leaves the grid both ways.
    expect(lngLatToTile(0, 89.9, 3)).toEqual({ x: 4, y: 0 });
    expect(lngLatToTile(0, -89.9, 3)).toEqual({ x: 4, y: 7 });
  });
});

describe('hasMapboxToken (PT25)', () => {
  it('true with a token, and the token lands in the Mapbox tile URL', async () => {
    vi.stubEnv('VITE_MAPBOX_TOKEN', 'pk.test123');
    vi.resetModules();
    const m = await import('./mapStyle');
    expect(m.hasMapboxToken()).toBe(true);
    expect(m.tileUrl('mapbox', 1, 0, 1)).toMatch(/access_token=pk\.test123$/);
  });

  it('false when unset or only whitespace', async () => {
    vi.stubEnv('VITE_MAPBOX_TOKEN', '');
    vi.resetModules();
    expect((await import('./mapStyle')).hasMapboxToken()).toBe(false);

    vi.stubEnv('VITE_MAPBOX_TOKEN', '   ');
    vi.resetModules();
    expect((await import('./mapStyle')).hasMapboxToken()).toBe(false);
  });
});
