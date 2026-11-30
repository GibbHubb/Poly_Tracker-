/**
 * PT51 — is the satellite imagery actually arriving?
 *
 * MapLibre gives no single signal for "this raster source is dead": a 404 is
 * NOT fired as an `error` event (the source cache swallows it and retries the
 * parent tile), and a request that never answers fires nothing at all. What it
 * does give is the tile objects themselves, on `sourcedataloading` and
 * `sourcedata`, whose `state` it updates in place. MapView feeds those in; this
 * decides, without touching MapLibre, whether to tell the user the basemap is
 * unavailable.
 *
 * - `ok`: at least one tile has loaded since the basemap was (re)selected.
 *   Latched: the notice is about "no imagery at all", not every missing tile.
 * - `unavailable`: every tile asked for has failed, or nothing has loaded within
 *   `stallMs` (covers stalled requests, which never fail).
 * - `loading`: neither yet.
 */

/** How long with no imagery tile loaded before the basemap counts as unavailable. */
export const BASEMAP_STALL_MS = 10_000;

/** The one field read off a MapLibre tile. */
export interface TileLike {
  state: string;
}

export type BasemapStatus = 'loading' | 'ok' | 'unavailable';

// A tile in any of these has had its image at least once.
const HAS_LOADED = new Set(['loaded', 'reloading', 'expired']);

export class BasemapHealth {
  private readonly tiles = new Set<TileLike>();
  private sawLoaded = false;

  constructor(
    private readonly startedAt: number,
    private readonly stallMs: number = BASEMAP_STALL_MS,
  ) {}

  /** Record a tile of the basemap source (from a MapLibre event's `tile`). */
  track(tile: TileLike | null | undefined): void {
    if (this.sawLoaded || !tile || typeof tile.state !== 'string') return;
    this.tiles.add(tile);
  }

  status(now: number): BasemapStatus {
    if (this.sawLoaded) return 'ok';
    let errored = 0;
    let pending = 0;
    for (const t of this.tiles) {
      if (HAS_LOADED.has(t.state)) {
        this.sawLoaded = true;
        this.tiles.clear(); // nothing more to learn; do not hold tiles for the session
        return 'ok';
      }
      if (t.state === 'errored') errored++;
      // 'unloaded' is an aborted tile (panned away): neither a failure nor pending.
      else if (t.state !== 'unloaded') pending++;
    }
    if (errored > 0 && pending === 0) return 'unavailable';
    if (now - this.startedAt >= this.stallMs) return 'unavailable';
    return 'loading';
  }
}
