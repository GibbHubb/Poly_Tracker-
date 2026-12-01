// @vitest-environment jsdom
/**
 * PT52 — the replay paths sync.test.ts leaves open: a refused edit is set aside
 * instead of blocking the queue (PT35), a server fault stops the run and keeps
 * the queue, a second replay cannot run over the first, and the auto-sync wiring
 * (online event, photo retry timer, cleanup).
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const photo = vi.hoisted(() => ({ replay: vi.fn(async () => undefined) }));
vi.mock('./photoQueue', () => ({ replayPhotoQueue: photo.replay }));

import { db, type PendingMutation } from './db';
import { PHOTO_RETRY_MS, replayQueue, startAutoSync } from './sync';
import { useNotices } from './notify';
import { useConflictNotice } from './conflictNotice';

/** Queue rows with explicit, increasing createdAt so the order is not left to the clock. */
async function queue(...ids: string[]) {
  let t = 1_000;
  for (const id of ids) {
    const row: PendingMutation = {
      id,
      op: 'update',
      method: 'PATCH',
      endpoint: `/farms/f/paddocks/${id}`,
      payload: { properties: { name: id } },
      createdAt: (t += 10),
    };
    await db.pending.put(row);
  }
}

const pendingIds = async () => (await db.pending.orderBy('createdAt').toArray()).map((p) => p.id);
const noticeTexts = () => useNotices.getState().notices.map((n) => `${n.kind}: ${n.text}`);

/** Answer each replayed row by the id at the end of its URL. */
function answerBy(map: Record<string, () => Response>) {
  const seen: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const id = url.split('/').pop()!;
      seen.push(id);
      return (map[id] ?? (() => new Response('{}', { status: 200 })))();
    }),
  );
  return seen;
}

beforeEach(async () => {
  await db.pending.clear();
  await db.conflicts.clear();
  useNotices.setState({ notices: [] });
  useConflictNotice.getState().dismiss();
  photo.replay.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('replayQueue: a refused edit is set aside, not a wall (PT35)', () => {
  it('a 422 row goes to the conflict log and the rows behind it still sync', async () => {
    await queue('a', 'bad', 'c');
    const seen = answerBy({ bad: () => new Response('{"error":"Ring not closed"}', { status: 422 }) });

    const r = await replayQueue();

    expect(seen).toEqual(['a', 'bad', 'c']);
    expect(r.replayed).toBe(2);
    expect(r.conflicts).toEqual([]); // a refusal is not a server-wins conflict
    expect(await pendingIds()).toEqual([]);
    expect(await db.conflicts.get('bad')).toMatchObject({
      status: 422,
      method: 'PATCH',
      endpoint: '/farms/f/paddocks/bad',
      payload: { properties: { name: 'bad' } },
    });
    expect(noticeTexts()).toEqual([
      'error: 1 saved edit was refused by the server and set aside (Settings → Sync conflicts). First refusal failed: Ring not closed.',
    ]);
  });

  it('several refusals: one notice, plural, quoting the FIRST refusal', async () => {
    await queue('x', 'y');
    answerBy({
      x: () => new Response('{"error":"Name required"}', { status: 400 }),
      y: () => new Response('gone', { status: 404 }),
    });
    await replayQueue();
    expect((await db.conflicts.toArray()).map((c) => c.status).sort()).toEqual([400, 404]);
    expect(noticeTexts()).toEqual([
      'error: 2 saved edits were refused by the server and set aside (Settings → Sync conflicts). First refusal failed: Name required.',
    ]);
  });
});

describe('replayQueue: a server fault stops the run and keeps the queue', () => {
  it('a 503 halts at that row, keeps it and everything after, and says how many are left', async () => {
    await queue('a', 'b', 'c', 'd');
    const seen = answerBy({ b: () => new Response('{"error":"Database is waking up"}', { status: 503 }) });

    const r = await replayQueue();

    expect(seen).toEqual(['a', 'b']); // c and d were not attempted
    expect(r.replayed).toBe(1);
    expect(await pendingIds()).toEqual(['b', 'c', 'd']);
    expect(await db.conflicts.count()).toBe(0);
    expect(noticeTexts()).toEqual([
      'error: Syncing 3 saved edits failed: Database is waking up. They stay on this device and sync will try again.',
    ]);
  });

  it('singular wording when one edit is left; an unreadable body still reports the status', async () => {
    await queue('only');
    const broken = new Response('x', { status: 500 });
    vi.spyOn(broken, 'text').mockRejectedValue(new Error('stream torn'));
    answerBy({ only: () => broken });
    await replayQueue();
    expect(await pendingIds()).toEqual(['only']);
    expect(noticeTexts()).toEqual([
      'error: Syncing 1 saved edit failed: the server had a problem. They stay on this device and sync will try again.',
    ]);
  });

  it('an expired token (401) is retryable: kept, not set aside', async () => {
    await queue('a');
    answerBy({ a: () => new Response('', { status: 401 }) });
    await replayQueue();
    expect(await pendingIds()).toEqual(['a']);
    expect(await db.conflicts.count()).toBe(0);
    expect(noticeTexts()[0]).toMatch(/not allowed to do that/);
  });

  it('refusals before the fault are counted out of "left"', async () => {
    await queue('r', 'ok', 'down', 'z');
    answerBy({
      r: () => new Response('{}', { status: 422 }),
      down: () => new Response('', { status: 502 }),
    });
    await replayQueue();
    expect(await pendingIds()).toEqual(['down', 'z']);
    expect(noticeTexts()).toContain(
      'error: Syncing 2 saved edits failed: the server had a problem. They stay on this device and sync will try again.',
    );
  });
});

describe('replayQueue: only one run at a time', () => {
  it('a second call while the first is in flight returns at once and sends nothing', async () => {
    await queue('a');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async () => {
      await gate;
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = replayQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(replayQueue()).resolves.toEqual({ replayed: 0, conflicts: [] });
    release();
    await expect(first).resolves.toMatchObject({ replayed: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The guard is released afterwards: a later run works again.
    await queue('b');
    await expect(replayQueue()).resolves.toMatchObject({ replayed: 1 });
  });
});

describe('startAutoSync', () => {
  it('replays edits then photos at once when online, and again on every online event', async () => {
    await queue('a');
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const stop = startAutoSync();
    await vi.waitFor(() => expect(photo.replay).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1); // the queued edit went first
    expect(await pendingIds()).toEqual([]);

    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(photo.replay).toHaveBeenCalledTimes(2));

    stop();
    window.dispatchEvent(new Event('online'));
    await new Promise((r) => setTimeout(r, 20));
    expect(photo.replay).toHaveBeenCalledTimes(2); // listener removed
  });

  it('starting offline does nothing until the online event', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const stop = startAutoSync();
    await new Promise((r) => setTimeout(r, 20));
    expect(photo.replay).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(photo.replay).toHaveBeenCalledTimes(1));
    stop();
  });

  it('photos still drain when the edit replay throws', async () => {
    vi.spyOn(db.pending, 'orderBy').mockImplementation(() => {
      throw new Error('IndexedDB closed');
    });
    const stop = startAutoSync();
    await vi.waitFor(() => expect(photo.replay).toHaveBeenCalledTimes(1));
    expect(console.warn).toHaveBeenCalledWith('[sync] edit replay failed', expect.any(Error));
    stop();
  });

  it('the timer retries photos only while online, and stops on cleanup', async () => {
    vi.useFakeTimers();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const stop = startAutoSync();

    await vi.advanceTimersByTimeAsync(PHOTO_RETRY_MS);
    expect(photo.replay).not.toHaveBeenCalled(); // offline: the tick skips

    online.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(PHOTO_RETRY_MS);
    expect(photo.replay).toHaveBeenCalledTimes(1);

    stop();
    await vi.advanceTimersByTimeAsync(PHOTO_RETRY_MS * 3);
    expect(photo.replay).toHaveBeenCalledTimes(1);
  });
});
