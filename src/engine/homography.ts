import type { PageCornerPoint, PageCornerQuad } from '../types';

/**
 * Pure-TypeScript projective geometry (v1.2).
 *
 * This module is intentionally free of any `scanic` import so both the main
 * thread (`CalibrationModal`, `scanner`) and the export Web Worker
 * (`inkCompositor`, `export.worker`) can share the exact same matrix math
 * without pulling the WASM scanner into the worker or the boot bundle.
 *
 * Everything works on either `HTMLCanvasElement` or `OffscreenCanvas`.
 */

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Creates a 2D canvas on the main thread or inside a worker. */
function makeCanvas(
  width: number,
  height: number,
  alpha: boolean,
): { canvas: AnyCanvas; ctx: AnyContext } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha });
    if (!ctx) {
      throw new Error('Canvas 2D is not available in this browser.');
    }
    return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { alpha });
    if (!ctx) {
      throw new Error('OffscreenCanvas 2D is not available in this worker.');
    }
    return { canvas, ctx };
  }
  throw new Error('No canvas implementation is available.');
}

function get2dContext(canvas: AnyCanvas, willRead: boolean): AnyContext {
  if (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) {
    const ctx = canvas.getContext('2d', { willReadFrequently: willRead });
    if (!ctx) {
      throw new Error('The photo could not be read.');
    }
    return ctx;
  }
  const offscreen = canvas as OffscreenCanvas;
  const ctx = offscreen.getContext('2d', { willReadFrequently: willRead });
  if (!ctx) {
    throw new Error('The photo could not be read.');
  }
  return ctx;
}

/**
 * Solves the 3x3 projective transform H (h9 = 1) mapping `srcQuad` onto
 * `dstQuad` using Gaussian elimination with partial pivoting.
 * Throws on a degenerate/singular quad.
 */
export function solveHomography(
  srcQuad: PageCornerQuad,
  dstQuad: PageCornerQuad,
): Float64Array {
  const src = [
    srcQuad.topLeft,
    srcQuad.topRight,
    srcQuad.bottomRight,
    srcQuad.bottomLeft,
  ];
  const dst = [
    dstQuad.topLeft,
    dstQuad.topRight,
    dstQuad.bottomRight,
    dstQuad.bottomLeft,
  ];

  // 8x8 augmented system (last column is the RHS).
  const m: number[][] = [];
  for (let i = 0; i < 4; i += 1) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;
    m.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy, dx]);
    m.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
  }

  const n = 8;
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let best = Math.abs(m[col][col]);
    for (let row = col + 1; row < n; row += 1) {
      const value = Math.abs(m[row][col]);
      if (value > best) {
        best = value;
        pivot = row;
      }
    }
    if (best < 1e-12) {
      throw new Error('The selected corners cannot be mapped (degenerate quad).');
    }
    if (pivot !== col) {
      const swap = m[col];
      m[col] = m[pivot];
      m[pivot] = swap;
    }
    const pivotValue = m[col][col];
    for (let k = col; k <= n; k += 1) {
      m[col][k] /= pivotValue;
    }
    for (let row = 0; row < n; row += 1) {
      if (row === col) {
        continue;
      }
      const factor = m[row][col];
      if (factor === 0) {
        continue;
      }
      for (let k = col; k <= n; k += 1) {
        m[row][k] -= factor * m[col][k];
      }
    }
  }

  const h = new Float64Array(9);
  for (let i = 0; i < n; i += 1) {
    h[i] = m[i][n];
  }
  h[8] = 1;
  return h;
}

/** Applies a homography to a point. */
export function projectPoint(
  h: Float64Array,
  x: number,
  y: number,
): PageCornerPoint {
  const denominator = h[6] * x + h[7] * y + h[8];
  const safe = Math.abs(denominator) < 1e-12 ? 1e-12 : denominator;
  return {
    x: (h[0] * x + h[1] * y + h[2]) / safe,
    y: (h[3] * x + h[4] * y + h[5]) / safe,
  };
}

/**
 * Natural, aspect-correct flat dimensions from the opposite quad edge lengths,
 * capped so the longest edge never exceeds `maxLongEdge`.
 */
export function estimateFlatDimensions(
  quad: PageCornerQuad,
  maxLongEdge = 2200,
): { width: number; height: number } {
  const top = Math.hypot(
    quad.topRight.x - quad.topLeft.x,
    quad.topRight.y - quad.topLeft.y,
  );
  const bottom = Math.hypot(
    quad.bottomRight.x - quad.bottomLeft.x,
    quad.bottomRight.y - quad.bottomLeft.y,
  );
  const left = Math.hypot(
    quad.bottomLeft.x - quad.topLeft.x,
    quad.bottomLeft.y - quad.topLeft.y,
  );
  const right = Math.hypot(
    quad.bottomRight.x - quad.topRight.x,
    quad.bottomRight.y - quad.topRight.y,
  );

  const estimatedWidth = Math.max(32, (top + bottom) / 2);
  const estimatedHeight = Math.max(32, (left + right) / 2);
  const longest = Math.max(estimatedWidth, estimatedHeight);
  const scale = longest > maxLongEdge ? maxLongEdge / longest : 1;

  return {
    width: Math.max(32, Math.round(estimatedWidth * scale)),
    height: Math.max(32, Math.round(estimatedHeight * scale)),
  };
}

/** Bilinearly samples one RGBA pixel from a source ImageData buffer. */
function sampleBilinear(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  sx: number,
  sy: number,
  out: Uint8ClampedArray,
  offset: number,
): void {
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const maxX = width - 1;
  const maxY = height - 1;
  const x0c = x0 < 0 ? 0 : x0 > maxX ? maxX : x0;
  const x1c = x0 + 1 < 0 ? 0 : x0 + 1 > maxX ? maxX : x0 + 1;
  const y0c = y0 < 0 ? 0 : y0 > maxY ? maxY : y0;
  const y1c = y0 + 1 < 0 ? 0 : y0 + 1 > maxY ? maxY : y0 + 1;

  const tl = (y0c * width + x0c) * 4;
  const tr = (y0c * width + x1c) * 4;
  const bl = (y1c * width + x0c) * 4;
  const br = (y1c * width + x1c) * 4;

  for (let c = 0; c < 4; c += 1) {
    const upper = data[tl + c] * (1 - fx) + data[tr + c] * fx;
    const lower = data[bl + c] * (1 - fx) + data[br + c] * fx;
    out[offset + c] = upper * (1 - fy) + lower * fy;
  }
}

function quadBBox(
  quad: PageCornerQuad,
  width: number,
  height: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const xs = [
    quad.topLeft.x,
    quad.topRight.x,
    quad.bottomRight.x,
    quad.bottomLeft.x,
  ];
  const ys = [
    quad.topLeft.y,
    quad.topRight.y,
    quad.bottomRight.y,
    quad.bottomLeft.y,
  ];
  const clampX = (v: number): number => Math.max(0, Math.min(width - 1, Math.floor(v)));
  const clampY = (v: number): number => Math.max(0, Math.min(height - 1, Math.floor(v)));
  return {
    minX: clampX(Math.min(...xs)),
    minY: clampY(Math.min(...ys)),
    maxX: Math.min(width - 1, Math.ceil(Math.max(...xs))),
    maxY: Math.min(height - 1, Math.ceil(Math.max(...ys))),
  };
}

/**
 * Bilinearly samples the pixels of `sourceCanvas` inside `quad` into a flat
 * canvas of `flatWidth x flatHeight`. RGB is preserved exactly (no binarising).
 */
export function warpQuadToFlat(
  sourceCanvas: AnyCanvas,
  quad: PageCornerQuad,
  flatWidth: number,
  flatHeight: number,
): AnyCanvas {
  const outW = Math.max(1, Math.round(flatWidth));
  const outH = Math.max(1, Math.round(flatHeight));
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;

  const flatQuad: PageCornerQuad = {
    topLeft: { x: 0, y: 0 },
    topRight: { x: outW, y: 0 },
    bottomRight: { x: outW, y: outH },
    bottomLeft: { x: 0, y: outH },
  };
  // flat -> source
  const h = solveHomography(flatQuad, quad);

  const sourceCtx = get2dContext(sourceCanvas, true);
  const sourceData = sourceCtx.getImageData(0, 0, srcW, srcH).data;

  const { canvas, ctx } = makeCanvas(outW, outH, false);
  const output = ctx.createImageData(outW, outH);
  const destination = output.data;

  for (let y = 0; y < outH; y += 1) {
    const sampleY = y + 0.5;
    let offset = y * outW * 4;
    for (let x = 0; x < outW; x += 1) {
      const point = projectPoint(h, x + 0.5, sampleY);
      sampleBilinear(sourceData, srcW, srcH, point.x, point.y, destination, offset);
      destination[offset + 3] = 255;
      offset += 4;
    }
  }

  ctx.putImageData(output, 0, 0);
  return canvas;
}

/**
 * Perspective-projects the transparent ink in `flatSourceCanvas` into the
 * original photo's `targetQuad`, returning a transparent
 * `targetWidth x targetHeight` canvas. Only pixels inside the tight clamped
 * bounding box of the quad are sampled; outer desk/background pixels are
 * skipped entirely (transparent), so the untouched photo shows through.
 */
export function warpCanvasToQuad(
  flatSourceCanvas: AnyCanvas,
  targetWidth: number,
  targetHeight: number,
  targetQuad: PageCornerQuad,
): AnyCanvas {
  const outW = Math.max(1, Math.round(targetWidth));
  const outH = Math.max(1, Math.round(targetHeight));
  const srcW = flatSourceCanvas.width;
  const srcH = flatSourceCanvas.height;

  const flatQuad: PageCornerQuad = {
    topLeft: { x: 0, y: 0 },
    topRight: { x: srcW, y: 0 },
    bottomRight: { x: srcW, y: srcH },
    bottomLeft: { x: 0, y: srcH },
  };
  // target photo -> flat
  const h = solveHomography(targetQuad, flatQuad);

  const sourceCtx = get2dContext(flatSourceCanvas, true);
  const sourceData = sourceCtx.getImageData(0, 0, srcW, srcH).data;

  const { canvas, ctx } = makeCanvas(outW, outH, true);
  const output = ctx.createImageData(outW, outH);
  const destination = output.data;

  const box = quadBBox(targetQuad, outW, outH);

  for (let y = box.minY; y <= box.maxY; y += 1) {
    const sampleY = y + 0.5;
    for (let x = box.minX; x <= box.maxX; x += 1) {
      const point = projectPoint(h, x + 0.5, sampleY);
      if (point.x < -0.5 || point.x > srcW + 0.5 || point.y < -0.5 || point.y > srcH + 0.5) {
        continue;
      }
      const offset = (y * outW + x) * 4;
      sampleBilinear(sourceData, srcW, srcH, point.x, point.y, destination, offset);
    }
  }

  ctx.putImageData(output, 0, 0);
  return canvas;
}
