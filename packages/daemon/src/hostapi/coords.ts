/**
 * Stream-image pixels → CSS viewport coordinates.
 *
 * A screencast frame shows the page's visual viewport, scaled to fit
 * `maxWidth × maxHeight` and multiplied by the device pixel ratio. CDP
 * `Input.dispatchMouseEvent` takes coordinates relative to the main frame's
 * viewport in CSS pixels (DIP), so the conversion only needs the image size and
 * the frame's `deviceWidth × deviceHeight` (+ `offsetTop`, non-zero on mobile
 * emulation only). Scroll offset and page scale do not enter: input
 * coordinates are viewport-relative, the browser maps them to the document.
 * {@link viewportToDocument} gives the document position for callers that need it.
 *
 * @module
 */

/** Geometry of the last frame of a stream. */
export interface FrameGeometry {
  /** JPEG width in pixels. */
  imageWidth: number;
  /** JPEG height in pixels. */
  imageHeight: number;
  /** CSS (DIP) width of the visual viewport. */
  deviceWidth: number;
  /** CSS (DIP) height of the visual viewport. */
  deviceHeight: number;
  /** Top offset of the page area in DIP (screencast metadata `offsetTop`). */
  offsetTop: number;
  /** Horizontal scroll of the page, CSS px. */
  scrollX: number;
  /** Vertical scroll of the page, CSS px. */
  scrollY: number;
  /** Pinch-zoom factor. */
  pageScale: number;
}

/** A point in CSS viewport pixels. */
export interface ViewportPoint {
  x: number;
  y: number;
}

/**
 * Converts a point in stream-image pixels to CSS viewport pixels.
 * Values are rounded to 1/100 px and clamped into the viewport.
 */
export function imageToViewport(g: FrameGeometry, x: number, y: number): ViewportPoint {
  if (!(g.imageWidth > 0 && g.imageHeight > 0 && g.deviceWidth > 0 && g.deviceHeight > 0)) {
    throw new RangeError("frame geometry is empty");
  }
  const sx = g.deviceWidth / g.imageWidth;
  const sy = g.deviceHeight / g.imageHeight;
  const vx = clamp(x * sx, 0, g.deviceWidth - 0.01);
  const vy = clamp(y * sy - g.offsetTop, 0, g.deviceHeight - 0.01);
  return { x: round2(vx), y: round2(vy) };
}

/** Document (page) CSS position of a viewport point, for diagnostics and clients. */
export function viewportToDocument(g: FrameGeometry, p: ViewportPoint): ViewportPoint {
  const scale = g.pageScale > 0 ? g.pageScale : 1;
  return { x: round2(g.scrollX + p.x / scale), y: round2(g.scrollY + p.y / scale) };
}

/**
 * Reads width and height from a baseline/progressive JPEG (SOF0–SOF15 except
 * DHT/JPG/DAC). Returns `undefined` for anything else.
 */
export function jpegSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = data[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (data[i + 2] << 8) | data[i + 3];
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = (data[i + 5] << 8) | data[i + 6];
      const width = (data[i + 7] << 8) | data[i + 8];
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (marker === 0xda || len < 2) return undefined;
    i += 2 + len;
  }
  return undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
