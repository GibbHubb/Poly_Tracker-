// PT50 — can the map's style take setData / addSource / addLayer /
// setLayoutProperty right now?
//
// MapLibre 5+ destroys the style when the WebGL context is lost (`map.style`
// is null) and, on restore, installs a rebuilt Style that loads on the next
// frame; until then every mutating call throws "Style is not done loading".
// MapView re-runs its effects after the rebuilt style's `style.load`
// (glEpoch), so skipping here loses nothing.
//
// Not `map.isStyleLoaded()`: that is Style.loaded(), which is also false while
// ANY tile is in flight. A stalled imagery tile (PT51) keeps it false for good,
// and the overlays would never get their data. The style's own `_loaded` flag
// is exactly what `_checkLoaded()` throws on; if a future MapLibre drops it,
// fall back to the stricter public check rather than guess.
interface StyleLike {
  _loaded?: unknown;
}
export interface MapWithStyle {
  style?: StyleLike | null;
  isStyleLoaded(): boolean | void;
}

export function styleReady(map: MapWithStyle | null | undefined): boolean {
  const style = map?.style;
  if (!map || !style) return false;
  if (typeof style._loaded === 'boolean') return style._loaded;
  return map.isStyleLoaded() === true;
}
