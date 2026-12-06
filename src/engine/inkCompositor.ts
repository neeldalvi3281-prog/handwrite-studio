import type { Font } from 'opentype.js';
import type { PageCalibration, PageLayout, RealismConfig } from '../types';
import { createCanvas } from './canvas';
import { warpCanvasToQuad } from './homography';
import { drawPlacedLine } from './glyphRenderer';
import { seededNoise2D } from './prng';

/**
 * Ink compositor (FR-4.1 pen presets + FR-4.2 paper-shadow bleed).
 *
 * The page is built in two layers:
 *
 *   1. The flattened sheet image is painted 1:1 onto the target page so its
 *      original RGB paper grain, rules and ambient shadows survive untouched.
 *   2. A transparent ink layer receives every placed line through
 *      `drawPlacedLine`, is optionally aged (ballpoint dry-skip) or softened
 *      (gel blur), and is finally blended down with `multiply`.
 *
 * Nothing here uses `Math.random()`: the dry-skip mask is deterministic from
 * `realism.seed`, and every other irregularity comes from the glyph renderer.
 */

const DRY_SKIP_TILE_SIZE = 128;
/** Heavier erosion applied after the regular pass, lighter after the bold pass. */
const DRY_SKIP_REGULAR_ALPHA = 0.11;
const DRY_SKIP_BOLD_ALPHA = 0.03;
const DRY_SKIP_COARSE_FREQUENCY = 0.055;
const DRY_SKIP_FINE_FREQUENCY = 0.18;
const GEL_BLUR_FILTER = 'blur(0.35px)';
const PAGE_CONTEXT_ERROR =
  'Handwrite Studio could not create a 2D context for the page canvas.';
const INK_CONTEXT_ERROR =
  'Handwrite Studio could not create an offscreen 2D ink context.';

type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;
type RenderContext2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface RenderPageInput {
  target: HTMLCanvasElement | OffscreenCanvas;
  sheet: CanvasImageSource;
  calibration: PageCalibration;
  layout: PageLayout;
  font: Font;
  realism: RealismConfig;
  pageSeed: number;
}

interface AlphaSurface {
  canvas: RenderCanvas;
  ctx: RenderContext2D;
}

/**
 * Creates a transparent layer. In the browser the shared `createCanvas` helper
 * is used; inside a Web Worker (no `document`) it falls back to OffscreenCanvas
 * so Milestone 3's export pipeline can reuse this module unchanged.
 */
function createAlphaSurface(width: number, height: number): AlphaSurface {
  if (typeof document !== 'undefined') {
    const { canvas, ctx } = createCanvas(width, height, { alpha: true });
    return { canvas, ctx };
  }

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) {
      throw new Error(INK_CONTEXT_ERROR);
    }
    return { canvas, ctx };
  }

  throw new Error(INK_CONTEXT_ERROR);
}

/** Resolves the page 2D context for either a DOM canvas or an OffscreenCanvas. */
function getPageContext(target: HTMLCanvasElement | OffscreenCanvas): RenderContext2D {
  if (typeof OffscreenCanvas !== 'undefined' && target instanceof OffscreenCanvas) {
    const ctx = target.getContext('2d');
    if (!ctx) {
      throw new Error(PAGE_CONTEXT_ERROR);
    }
    return ctx;
  }

  const ctx = (target as HTMLCanvasElement).getContext('2d');
  if (!ctx) {
    throw new Error(PAGE_CONTEXT_ERROR);
  }
  return ctx;
}

/* ------------------------------------------------------------------------- */
/* Seamless dry-skip tile                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Samples a non-periodic simplex field so that the 128 px tile wraps in both
 * axes. Each corner of the tile is blended with the sample exactly one tile
 * away (x-128 / y-128) using bilinear weights; at the seam the weight reaches
 * the wrapped copy, so the left/right and top/bottom edges meet continuously.
 */
function wrappedNoiseSample(
  seed: number,
  x: number,
  y: number,
  frequency: number,
): number {
  const sampleX = x * frequency;
  const sampleY = y * frequency;
  const period = DRY_SKIP_TILE_SIZE * frequency;
  const weightX = x / DRY_SKIP_TILE_SIZE;
  const weightY = y / DRY_SKIP_TILE_SIZE;

  const topLeft = seededNoise2D(seed, sampleX, sampleY);
  const topRight = seededNoise2D(seed, sampleX - period, sampleY);
  const bottomLeft = seededNoise2D(seed, sampleX, sampleY - period);
  const bottomRight = seededNoise2D(seed, sampleX - period, sampleY - period);

  const top = topLeft + (topRight - topLeft) * weightX;
  const bottom = bottomLeft + (bottomRight - bottomLeft) * weightX;
  return top + (bottom - top) * weightY;
}

/**
 * Paints the 128 x 128 mask as black pixels whose alpha carries the noise.
 * Alpha is mostly very low with sparse, sharper holes, so a low-alpha
 * `destination-out` overlay reads as speckled dry-pressure skips instead of a
 * uniform fade.
 */
function paintDrySkipTile(ctx: RenderContext2D, seed: number): void {
  const image = ctx.createImageData(DRY_SKIP_TILE_SIZE, DRY_SKIP_TILE_SIZE);
  const data = image.data;
  const fineSeed = (seed ^ 0x9e3779b9) >>> 0;

  for (let y = 0; y < DRY_SKIP_TILE_SIZE; y += 1) {
    for (let x = 0; x < DRY_SKIP_TILE_SIZE; x += 1) {
      const centerX = x + 0.5;
      const centerY = y + 0.5;
      const coarse = wrappedNoiseSample(seed, centerX, centerY, DRY_SKIP_COARSE_FREQUENCY);
      const fine = wrappedNoiseSample(fineSeed, centerX, centerY, DRY_SKIP_FINE_FREQUENCY);
      const noise = coarse * 0.72 + fine * 0.28;
      const normalized = Math.min(1, Math.max(0, noise * 0.5 + 0.5));
      const hole = Math.max(0, (normalized - 0.6) / 0.4);
      const alpha = 0.03 + Math.pow(hole, 2.2) * 0.92;
      const offset = (y * DRY_SKIP_TILE_SIZE + x) * 4;
      data[offset] = 0;
      data[offset + 1] = 0;
      data[offset + 2] = 0;
      data[offset + 3] = Math.round(alpha * 255);
    }
  }

  ctx.putImageData(image, 0, 0);
}

const drySkipTileCache = new Map<number, HTMLCanvasElement>();
const offscreenDrySkipTileCache = new Map<number, OffscreenCanvas>();

/** Returns the cached, pre-baked 128 x 128 dry-skip tile for a seed. */
export function getDrySkipTile(seed: number): HTMLCanvasElement {
  const key = seed >>> 0;
  const cached = drySkipTileCache.get(key);
  if (cached) {
    return cached;
  }

  const { canvas, ctx } = createCanvas(DRY_SKIP_TILE_SIZE, DRY_SKIP_TILE_SIZE, {
    alpha: true,
  });
  paintDrySkipTile(ctx, key);
  drySkipTileCache.set(key, canvas);
  return canvas;
}

/**
 * Worker-safe tile lookup: the public `getDrySkipTile` contract is a DOM
 * canvas, so a Web Worker builds the identical tile on an OffscreenCanvas and
 * caches it separately. In the browser this simply delegates to the public API.
 */
function resolveDrySkipTile(seed: number): RenderCanvas {
  if (typeof document !== 'undefined') {
    return getDrySkipTile(seed);
  }

  const key = seed >>> 0;
  const cached = offscreenDrySkipTileCache.get(key);
  if (cached) {
    return cached;
  }

  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error(INK_CONTEXT_ERROR);
  }

  const canvas = new OffscreenCanvas(DRY_SKIP_TILE_SIZE, DRY_SKIP_TILE_SIZE);
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) {
    throw new Error(INK_CONTEXT_ERROR);
  }
  paintDrySkipTile(ctx, key);
  offscreenDrySkipTileCache.set(key, canvas);
  return canvas;
}

/* ------------------------------------------------------------------------- */
/* Page composite                                                            */
/* ------------------------------------------------------------------------- */

export function renderPageComposite(input: RenderPageInput): void {
  const { target, sheet, calibration, layout, font, realism, pageSeed } = input;
  const width = Math.max(1, Math.round(calibration.imageWidth));
  const height = Math.max(1, Math.round(calibration.imageHeight));
  if (target.width !== width) {
    target.width = width;
  }
  if (target.height !== height) {
    target.height = height;
  }
  const targetCtx = getPageContext(target);
  if (!targetCtx) {
    throw new Error(PAGE_CONTEXT_ERROR);
  }

  // Paint the sheet image first; ink is blended over it.
  targetCtx.drawImage(sheet, 0, 0, width, height);

  // In overlay mode the ink is laid out in a flat coordinate space and then
  // projected into the photo's 4 page corners; in crop mode it is 1:1.
  const isOverlay =
    calibration.renderMode === 'overlay' && calibration.pageQuad !== undefined;
  const flatWidth = Math.max(
    1,
    Math.round(calibration.flatWidth ?? calibration.imageWidth),
  );
  const flatHeight = Math.max(
    1,
    Math.round(calibration.flatHeight ?? calibration.imageHeight),
  );

  // Transparent offscreen ink layer for all placed lines.
  const ink = createAlphaSurface(flatWidth, flatHeight);
  const rightLimitPx = flatWidth - calibration.rightPaddingPx;
  const drawLines = (weightPass: 'all' | 'regular' | 'bold'): void => {
    for (const line of layout.lines) {
      drawPlacedLine({
        ctx: ink.ctx,
        line,
        font,
        realism,
        pageSeed,
        rightLimitPx,
        weightPass,
      });
    }
  };

  // Erases sparse alpha holes from the seamless 128x128 noise tile. Ballpoint
  // erodes after each ink pass so regular strokes stay drier than bold ones.
  const applyDrySkip = (alpha: number, tile: RenderCanvas): void => {
    ink.ctx.save();
    ink.ctx.globalCompositeOperation = 'destination-out';
    ink.ctx.globalAlpha = alpha;
    ink.ctx.drawImage(tile, 0, 0, flatWidth, flatHeight);
    ink.ctx.restore();
  };

  let inkLayer: RenderCanvas = ink.canvas;
  if (realism.penType === 'ballpoint') {
    // Two passes on the same surface: regular words first get the heavier
    // dry-skip erosion, then bold words are pressed in and only lightly aged,
    // so they stay darker and fuller without a second canvas.
    const tile = resolveDrySkipTile(realism.seed);
    drawLines('regular');
    applyDrySkip(DRY_SKIP_REGULAR_ALPHA, tile);
    drawLines('bold');
    applyDrySkip(DRY_SKIP_BOLD_ALPHA, tile);
  } else {
    drawLines('all');
  }

  // Gel: soften the finished ink layer with a 0.35px blur when supported.
  if (realism.penType === 'gel') {
    try {
      const blurSurface = createAlphaSurface(flatWidth, flatHeight);
      const ctx = blurSurface.ctx;
      if (typeof (ctx as unknown as { filter?: unknown }).filter === 'string') {
        ctx.filter = GEL_BLUR_FILTER;
        ctx.drawImage(ink.canvas, 0, 0);
        ctx.filter = 'none';
        inkLayer = blurSurface.canvas;
      }
    } catch {
      // Filter unsupported: keep the unblurred ink layer.
    }
  }

  // Overlay: project the flat ink into the original photo's page corners so the
  // outer desk/background pixels stay 100% untouched.
  if (isOverlay && calibration.pageQuad) {
    inkLayer = warpCanvasToQuad(
      inkLayer,
      width,
      height,
      calibration.pageQuad,
    );
  }

  // Composite the ink layer onto the sheet with multiply so paper grain,
  // ruled lines and ambient shadows bleed through the ink.
  targetCtx.save();
  targetCtx.globalCompositeOperation = 'multiply';
  targetCtx.globalAlpha = 1;
  targetCtx.drawImage(inkLayer, 0, 0);
  targetCtx.restore();
}
