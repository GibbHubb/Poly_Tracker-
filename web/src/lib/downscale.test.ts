// @vitest-environment jsdom
/**
 * PT52 — photo shrink before upload (PT26). jsdom has no image decoder or
 * canvas, so the two browser primitives are stood in for: createImageBitmap
 * reports the decoded size, and the canvas records what it was asked to draw
 * and returns a blob of a chosen size. Everything downscalePhoto decides from
 * those (keep, resize, rename, refuse) is asserted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JPEG_QUALITY,
  MAX_DIMENSION,
  MAX_UPLOAD_BYTES,
  PhotoTooLargeError,
  downscalePhoto,
} from './downscale';

const MB = 1024 * 1024;

/** A File whose reported size is `bytes` without allocating it. */
function fakeFile(name: string, type: string, bytes: number): File {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: bytes });
  return f;
}

let bitmap: { width: number; height: number; close: ReturnType<typeof vi.fn> };
let drawn: { w: number; h: number } | null;
let encodeAs: { bytes: number } | null;
let toBlobArgs: unknown[];

beforeEach(() => {
  drawn = null;
  encodeAs = { bytes: 300_000 };
  toBlobArgs = [];
  bitmap = { width: 4000, height: 3000, close: vi.fn() };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return {
      drawImage: (_b: unknown, _x: number, _y: number, w: number, h: number) => {
        drawn = { w, h };
      },
    } as unknown as CanvasRenderingContext2D;
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    this: HTMLCanvasElement,
    cb: BlobCallback,
    ...rest: unknown[]
  ) {
    toBlobArgs = rest;
    if (!encodeAs) return cb(null);
    const b = new Blob(['y'], { type: 'image/jpeg' });
    Object.defineProperty(b, 'size', { value: encodeAs.bytes });
    cb(b);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('downscalePhoto', () => {
  it('a large phone photo is shrunk so its long side is 1600, re-encoded as JPEG and renamed', async () => {
    const file = fakeFile('IMG_2041.HEIC.png', 'image/png', 6 * MB);
    const out = await downscalePhoto(file);
    expect(out).toMatchObject({ filename: 'IMG_2041.HEIC.jpg', width: MAX_DIMENSION, height: 1200, resized: true });
    expect(out.blob.size).toBe(300_000);
    expect(drawn).toEqual({ w: 1600, h: 1200 });
    expect(toBlobArgs).toEqual(['image/jpeg', JPEG_QUALITY]);
    expect(bitmap.close).toHaveBeenCalled();
    // EXIF orientation is applied by the decoder, so portrait stays portrait.
    expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
  });

  it('a portrait photo scales by its height', async () => {
    bitmap = { width: 3024, height: 4032, close: vi.fn() };
    const out = await downscalePhoto(fakeFile('p.jpg', 'image/jpeg', 5 * MB));
    expect([out.width, out.height]).toEqual([1200, 1600]);
  });

  it('a JPEG already within both limits is sent untouched', async () => {
    bitmap = { width: 1200, height: 900, close: vi.fn() };
    const file = fakeFile('gate.jpg', 'image/jpeg', 800_000);
    const out = await downscalePhoto(file);
    expect(out).toEqual({ blob: file, filename: 'gate.jpg', width: 1200, height: 900, resized: false });
    expect(drawn).toBeNull();
    expect(bitmap.close).toHaveBeenCalled();
  });

  it('a small JPEG over the byte limit is still re-encoded, at its own size', async () => {
    bitmap = { width: 1500, height: 1000, close: vi.fn() };
    const out = await downscalePhoto(fakeFile('raw.jpg', 'image/jpeg', MAX_UPLOAD_BYTES + 1));
    expect(out).toMatchObject({ width: 1500, height: 1000, resized: true, filename: 'raw.jpg' });
    expect(drawn).toEqual({ w: 1500, h: 1000 });
  });

  it('a small PNG is re-encoded to JPEG even though it fits', async () => {
    bitmap = { width: 800, height: 600, close: vi.fn() };
    const out = await downscalePhoto(fakeFile('screenshot.png', 'image/png', 200_000));
    expect(out).toMatchObject({ filename: 'screenshot.jpg', width: 800, height: 600, resized: true });
  });

  it('names with no usable stem become photo.jpg', async () => {
    expect((await downscalePhoto(fakeFile('', 'image/png', 6 * MB))).filename).toBe('photo.jpg');
    expect((await downscalePhoto(fakeFile('.png', 'image/png', 6 * MB))).filename).toBe('photo.jpg');
    expect((await downscalePhoto(fakeFile('tank', 'image/png', 6 * MB))).filename).toBe('tank.jpg');
  });

  it('an unnamed small JPEG kept as-is is called photo.jpg', async () => {
    bitmap = { width: 100, height: 100, close: vi.fn() };
    const out = await downscalePhoto(fakeFile('', 'image/jpeg', 10_000));
    expect(out.filename).toBe('photo.jpg');
    expect(out.resized).toBe(false);
  });

  describe('a format the browser cannot decode (HEIC outside Safari)', () => {
    beforeEach(() => {
      vi.stubGlobal('createImageBitmap', vi.fn(async () => Promise.reject(new DOMException('decode', 'InvalidStateError'))));
    });

    it('is sent as-is when it already fits', async () => {
      const file = fakeFile('bore.heic', 'image/heic', 2 * MB);
      expect(await downscalePhoto(file)).toEqual({ blob: file, filename: 'bore.heic', width: 0, height: 0, resized: false });
    });

    it('an unnamed one is called "photo"', async () => {
      expect((await downscalePhoto(fakeFile('', 'image/heic', 1000))).filename).toBe('photo');
    });

    it('is refused with the size in MB when it does not fit', async () => {
      const err = await downscalePhoto(fakeFile('bore.heic', 'image/heic', 7.5 * MB)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PhotoTooLargeError);
      expect((err as Error).message).toBe('This photo could not be made small enough to upload (7.5 MB).');
    });
  });

  it('refuses when the re-encoded JPEG is still over the limit', async () => {
    encodeAs = { bytes: MAX_UPLOAD_BYTES + 1 };
    const err = await downscalePhoto(fakeFile('noise.png', 'image/png', 9 * MB)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PhotoTooLargeError);
    expect((err as Error).message).toMatch(/\(4\.0 MB\)/);
  });

  it('fails clearly when the browser gives no 2D canvas', async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    await expect(downscalePhoto(fakeFile('a.png', 'image/png', 6 * MB))).rejects.toThrow('Canvas is not available in this browser.');
  });

  it('fails clearly when the browser cannot encode the JPEG', async () => {
    encodeAs = null;
    await expect(downscalePhoto(fakeFile('a.png', 'image/png', 6 * MB))).rejects.toThrow('This browser could not re-encode the photo.');
  });
});
