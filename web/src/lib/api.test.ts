// PT52 — the request client's contract. Every screen and the offline queue go
// through `request`, so pin what it sends (URL, method, token, If-Match) and
// how it reads the answer (204, JSON, ApiError, the service-worker cache mark).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tokens = vi.hoisted(() => ({ read: null as string | null, write: null as string | null }));
vi.mock('./auth', () => ({
  getReadToken: () => tokens.read,
  getWriteToken: () => tokens.write,
}));

import { ApiError, api, isConflictError } from './api';

type Call = { url: string; init: RequestInit };

function stubFetch(answer: (url: string) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer(url);
    }),
  );
  return calls;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const headersOf = (c: Call) => c.init.headers as Record<string, string>;

beforeEach(() => {
  tokens.read = null;
  tokens.write = null;
});
afterEach(() => vi.unstubAllGlobals());

describe('request: which token goes on which call', () => {
  it('a GET sends the read token when one is stored', async () => {
    tokens.read = 'R';
    tokens.write = 'W';
    const calls = stubFetch(() => json([]));
    await api.listFarms();
    expect(calls[0]!.url).toBe('/api/farms');
    expect(headersOf(calls[0]!)['Authorization']).toBe('Bearer R');
    expect(headersOf(calls[0]!)['Content-Type']).toBe('application/json');
  });

  it('a GET falls back to the write token (write covers read)', async () => {
    tokens.write = 'W';
    const calls = stubFetch(() => json({ id: 'f1' }));
    await api.getFarm('f1');
    expect(calls[0]!.url).toBe('/api/farms/f1');
    expect(headersOf(calls[0]!)['Authorization']).toBe('Bearer W');
  });

  it('a mutation sends the write token and never the read token', async () => {
    tokens.read = 'R';
    const calls = stubFetch(() => json({ id: 'f2' }, 201));
    await api.createFarm({ name: 'Home block' });
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: 'Home block' });
    // Only a read token stored: the mutation goes out unauthenticated, not with R.
    expect(headersOf(calls[0]!)['Authorization']).toBeUndefined();
  });

  it('no token at all: no Authorization header', async () => {
    const calls = stubFetch(() => json({ type: 'FeatureCollection', features: [] }));
    await api.listPaddocks('f1');
    expect(headersOf(calls[0]!)).toEqual({ 'Content-Type': 'application/json' });
  });
});

describe('request: reading the answer', () => {
  it('parses a JSON body', async () => {
    const fc = { type: 'FeatureCollection', features: [{ type: 'Feature', id: 'p', geometry: null, properties: {} }] };
    stubFetch(() => json(fc));
    await expect(api.listPolyRuns('f1')).resolves.toEqual(fc);
  });

  it('a 204 resolves undefined without reading a body', async () => {
    const calls = stubFetch(() => new Response(null, { status: 204 }));
    await expect(api.deletePaddock('f1', 'p1')).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe('/api/farms/f1/paddocks/p1');
    expect(calls[0]!.init.method).toBe('DELETE');
  });

  it('a non-2xx throws ApiError carrying the status and the raw body', async () => {
    stubFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));
    const err = await api.listFeatures('f1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).body).toBe('<html>bad gateway</html>');
    expect((err as ApiError).message).toBe('API 502: <html>bad gateway</html>');
    expect((err as ApiError).name).toBe('ApiError');
  });
});

describe('isConflictError', () => {
  it('is true only for a 409 or 412 ApiError', () => {
    expect(isConflictError(new ApiError(409, ''))).toBe(true);
    expect(isConflictError(new ApiError(412, ''))).toBe(true);
    expect(isConflictError(new ApiError(400, ''))).toBe(false);
    expect(isConflictError(new ApiError(500, ''))).toBe(false);
    // A plain Error mentioning 412 is a network-ish failure, not a conflict.
    expect(isConflictError(new Error('API 412: x'))).toBe(false);
    expect(isConflictError(undefined)).toBe(false);
  });
});

describe('updates: If-Match only when the edit knows its base version', () => {
  const cases = [
    ['updatePaddock', 'paddocks'],
    ['updatePolyRun', 'poly-runs'],
    ['updateFeature', 'features'],
  ] as const;

  for (const [fn, segment] of cases) {
    it(`${fn} sends If-Match "<version>" with a base version`, async () => {
      tokens.write = 'W';
      const calls = stubFetch(() => json({}));
      await api[fn]('f1', 'x1', { properties: { name: 'n' } }, 4);
      expect(calls[0]!.url).toBe(`/api/farms/f1/${segment}/x1`);
      expect(calls[0]!.init.method).toBe('PATCH');
      expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ properties: { name: 'n' } });
      // The caller's header is merged over the defaults, not instead of them.
      expect(headersOf(calls[0]!)).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer W',
        'If-Match': '"4"',
      });
    });

    it(`${fn} sends no If-Match for null/undefined (last write wins)`, async () => {
      const calls = stubFetch(() => json({}));
      await api[fn]('f1', 'x1', {}, null);
      await api[fn]('f1', 'x1', {});
      expect(headersOf(calls[0]!)['If-Match']).toBeUndefined();
      expect(headersOf(calls[1]!)['If-Match']).toBeUndefined();
    });
  }

  it('version 0 is a real version and still sends If-Match', async () => {
    const calls = stubFetch(() => json({}));
    await api.updatePaddock('f1', 'p1', {}, 0);
    expect(headersOf(calls[0]!)['If-Match']).toBe('"0"');
  });
});

describe('the remaining endpoints hit the right URL and method', () => {
  it('create / delete / getByPath', async () => {
    const calls = stubFetch((url) => (url.includes('/delete-me') ? new Response(null, { status: 204 }) : json({})));
    const f = { type: 'Feature' as const, geometry: null, properties: { name: 'a' } };
    await api.createPaddock('f1', f);
    await api.createPolyRun('f1', f);
    await api.createFeature('f1', f);
    await api.deletePolyRun('f1', 'r1');
    await api.deleteFeature('f1', 't1');
    await api.deletePhoto('ph1');
    await api.getByPath('/farms/f1/paddocks/p9');
    expect(calls.map((c) => `${c.init.method ?? 'GET'} ${c.url}`)).toEqual([
      'POST /api/farms/f1/paddocks',
      'POST /api/farms/f1/poly-runs',
      'POST /api/farms/f1/features',
      'DELETE /api/farms/f1/poly-runs/r1',
      'DELETE /api/farms/f1/features/t1',
      'DELETE /api/photos/ph1',
      'GET /api/farms/f1/paddocks/p9',
    ]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(f);
  });
});

describe('loadFarm', () => {
  const fc = { type: 'FeatureCollection', features: [] };

  it('fetches the farm and its three collections, fromCache false when all are fresh', async () => {
    const calls = stubFetch((url) => (url.endsWith('/farms/f1') ? json({ id: 'f1', name: 'A' }) : json(fc)));
    const r = await api.loadFarm('f1');
    expect(calls.map((c) => c.url).sort()).toEqual([
      '/api/farms/f1',
      '/api/farms/f1/features',
      '/api/farms/f1/paddocks',
      '/api/farms/f1/poly-runs',
    ]);
    expect(r).toEqual({ farm: { id: 'f1', name: 'A' }, paddocks: fc, polyRuns: fc, features: fc, fromCache: false });
  });

  it('fromCache is true when any ONE answer came from the service-worker cache', async () => {
    stubFetch((url) =>
      url.endsWith('/poly-runs') ? json(fc, 200, { 'x-pt-from-cache': '1' }) : json(url.endsWith('/f1') ? {} : fc),
    );
    expect((await api.loadFarm('f1')).fromCache).toBe(true);
  });

  it('a cache mark on a plain call does not leak into the next loadFarm (per call, PT29)', async () => {
    stubFetch(() => json(fc, 200, { 'x-pt-from-cache': '1' }));
    await api.listFeatures('f1');
    stubFetch((url) => json(url.endsWith('/f1') ? {} : fc));
    expect((await api.loadFarm('f1')).fromCache).toBe(false);
  });
});

describe('photos', () => {
  it('listPhotos filters by feature first, then farm, else lists everything', async () => {
    const calls = stubFetch(() => json([]));
    await api.listPhotos({ featureId: 'ft', farmId: 'fm' });
    await api.listPhotos({ farmId: 'fm' });
    await api.listPhotos();
    await api.listPhotos({});
    expect(calls.map((c) => c.url)).toEqual([
      '/api/photos?feature_id=ft',
      '/api/photos?farm_id=fm',
      '/api/photos',
      '/api/photos',
    ]);
  });

  it('photoFileUrl is the absolute file route and makes no request', () => {
    const calls = stubFetch(() => json({}));
    expect(api.photoFileUrl('abc')).toBe('/api/photos/file/abc');
    expect(calls).toHaveLength(0);
  });
});

describe('importGeojsonServer (PT19)', () => {
  const report = { mode: 'all-or-nothing', committed: true, inserted: 2, skipped: 0, errored: 0, report: [] };
  const file = () => new File(['{"type":"FeatureCollection","features":[]}'], 'farm.geojson', { type: 'application/geo+json' });

  it('POSTs multipart with the file and farm id, write token, and no manual Content-Type', async () => {
    tokens.read = 'R';
    tokens.write = 'W';
    const calls = stubFetch(() => json(report));
    await expect(api.importGeojsonServer(file(), 'f1')).resolves.toEqual(report);
    const c = calls[0]!;
    expect(c.url).toBe('/api/import/geojson');
    expect(c.init.method).toBe('POST');
    expect(headersOf(c)).toEqual({ Authorization: 'Bearer W' });
    const body = c.init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get('farm_id')).toBe('f1');
    expect((body.get('file') as File).name).toBe('farm.geojson');
  });

  it('partial mode adds ?partial=true; no token sends no header', async () => {
    const calls = stubFetch(() => json({ ...report, mode: 'partial' }));
    await api.importGeojsonServer(file(), 'f1', { partial: true });
    expect(calls[0]!.url).toBe('/api/import/geojson?partial=true');
    expect(headersOf(calls[0]!)).toEqual({});
  });

  it('a 422 is the rolled-back report, returned rather than thrown', async () => {
    const rolledBack = { ...report, committed: false, inserted: 0, errored: 1, report: [{ index: 3, status: 'error', error: 'bad ring' }] };
    stubFetch(() => json(rolledBack, 422));
    await expect(api.importGeojsonServer(file(), 'f1')).resolves.toEqual(rolledBack);
  });

  it('any other failure throws ApiError so the caller can tell refused from offline (PT35)', async () => {
    stubFetch(() => new Response('{"error":"too big"}', { status: 413 }));
    const err = await api.importGeojsonServer(file(), 'f1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(413);
    expect((err as ApiError).body).toBe('{"error":"too big"}');
  });
});
