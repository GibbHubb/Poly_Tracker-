import { describe, expect, it } from 'vitest';
import { styleReady, type MapWithStyle } from './styleReady';

const map = (style: MapWithStyle['style'], isStyleLoaded: boolean | void = undefined): MapWithStyle => ({
  style,
  isStyleLoaded: () => isStyleLoaded,
});

// PT50 — the guard MapView's effects and the PDF export use around a lost /
// restored WebGL context (MapLibre 5+ tears the style down and rebuilds it).
describe('styleReady', () => {
  it('is false with no map, and while the context is lost (style is null)', () => {
    expect(styleReady(null)).toBe(false);
    expect(styleReady(undefined)).toBe(false);
    expect(styleReady(map(null))).toBe(false);
  });

  it('is false for the rebuilt style before its style.load (setLayoutProperty would throw)', () => {
    expect(styleReady(map({ _loaded: false }, false))).toBe(false);
  });

  it('CONTROL: is true once the style has loaded', () => {
    expect(styleReady(map({ _loaded: true }, true))).toBe(true);
  });

  it('stays true while a tile is still in flight (isStyleLoaded() false), so a stalled imagery tile cannot hold the overlays back', () => {
    expect(styleReady(map({ _loaded: true }, false))).toBe(true);
  });

  it('falls back to isStyleLoaded() if the style has no boolean _loaded flag', () => {
    expect(styleReady(map({}, true))).toBe(true);
    expect(styleReady(map({}, false))).toBe(false);
    expect(styleReady(map({}, undefined))).toBe(false);
  });
});
