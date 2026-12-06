import type { CornerPoints, Point, ScannerResult } from 'scanic';
import type { PageCornerQuad } from '../types';
import { clamp, createCanvas, scaleCanvasToMax } from './canvas';
import { estimateFlatDimensions, warpQuadToFlat } from './homography';

/**
 * Lazy-loaded perspective scanner (FR-1.2).
 *
 * `scanic` is NEVER imported at module scope: it is pulled in with a dynamic
 * `import()` only when the user actually uploads or re-warps a photo, so the
 * ~100 KB WASM scanner stays out of the initial bundle.
 *
 * The flattening mode is always `extract`, which bilinearly re-samples the
 * original pixels. No thresholding, grayscale conversion or bleach step runs
 * anywhere here, so paper grain, ruled lines and camera shadows survive.
 *
 * If auto-detection misses (cluttered background, low contrast, WASM blocked by
 * CSP), the photo is still flattened with a real pure-TS homography + bilinear
 * sampler and the UI offers the 4-corner editor for a clean re-warp.
 */

export const MAX_SOURCE_SIDE = 2200;
export const MAX_FLATTEN_SIDE = 2200;

export interface SheetPhoto {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  corners: CornerPoints;
}

export interface FlattenOutcome {
  canvas: HTMLCanvasElement;
  corners: CornerPoints;
  confidence: number | null;
  usedFallback: boolean;
  usedLocalWarp: boolean;
  message: string;
}

export function defaultCorners(width: number, height: number, inset = 0.035): CornerPoints {
  const insetX = width * inset;
  const insetY = height * inset;
  return {
    topLeft: { x: insetX, y: insetY },
    topRight: { x: width - insetX, y: insetY },
    bottomRight: { x: width - insetX, y: height - insetY },
    bottomLeft: { x: insetX, y: height - insetY },
  };
}

export function cornersToArray(corners: CornerPoints): Point[] {
  return [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
}

function polygonArea(points: readonly Point[]): number {
  let area = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    area += current.x * next.y - next.x * current.y;
  }
  return Math.abs(area) / 2;
}

/** Returns a human-readable reason when the quad cannot be warped, else null. */
export function validateCorners(
  corners: CornerPoints,
  width: number,
  height: number,
): string | null {
  const points = cornersToArray(corners);
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return 'One of the corners is not a valid position.';
    }
    if (
      point.x < -width * 0.05 ||
      point.x > width * 1.05 ||
      point.y < -height * 0.05 ||
      point.y > height * 1.05
    ) {
      return 'Drag the corners back inside the photo.';
    }
  }

  if (polygonArea(points) < width * height * 0.02) {
    return 'The selected corners are too close together — drag them onto the sheet corners.';
  }

  let orientation = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    const after = points[(index + 2) % points.length];
    const cross =
      (next.x - current.x) * (after.y - next.y) - (next.y - current.y) * (after.x - next.x);
    if (Math.abs(cross) < 1e-6) {
      continue;
    }
    const sign = Math.sign(cross);
    if (orientation === 0) {
      orientation = sign;
    } else if (sign !== orientation) {
      return 'The corners must form a convex four-sided shape with no crossed edges.';
    }
  }

  return null;
}

function isHtmlCanvas(value: unknown): value is HTMLCanvasElement {
  return typeof HTMLCanvasElement !== 'undefined' && value instanceof HTMLCanvasElement;
}

function loadScanic(): Promise<typeof import('scanic')> {
  return import('scanic');
}

/**
 * Decodes a user photo, applies EXIF orientation and caps the long edge so the
 * warp and corner editor stay inside the memory budget of an old laptop.
 */
export async function loadSheetPhoto(file: File): Promise<SheetPhoto> {
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      bitmap = null;
    }
  }

  if (bitmap) {
    const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const { canvas, ctx } = createCanvas(width, height);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return { canvas, width, height, corners: defaultCorners(width, height) };
  }

  // Safari/older WebViews occasionally refuse createImageBitmap on camera JPEGs.
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const { canvas, ctx } = createCanvas(width, height);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
    return { canvas, width, height, corners: defaultCorners(width, height) };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function fallbackResult(
  source: SheetPhoto,
  corners: CornerPoints,
  usedLocalWarp: boolean,
  message: string,
): FlattenOutcome {
  return {
    canvas: warpPerspective(source.canvas, corners),
    corners,
    confidence: null,
    usedFallback: true,
    usedLocalWarp,
    message,
  };
}

/** Runs scanic's classical detector and flattens with `mode: 'extract'`. */
export async function flattenAuto(source: SheetPhoto): Promise<FlattenOutcome> {
  let result: ScannerResult;
  try {
    const scanic = await loadScanic();
    result = await scanic.scanDocument(source.canvas, {
      mode: 'extract',
      output: 'canvas',
      maxProcessingDimension: 1800,
      minDocumentCoverageRatio: 0.12,
      minDetectionConfidence: 0.35,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return fallbackResult(
      source,
      defaultCorners(source.width, source.height),
      true,
      `Auto-detection is unavailable (${reason}). You can drag the four corners manually.`,
    );
  }

  const corners = result.corners;
  const confidence = typeof result.confidence === 'number' ? result.confidence : null;

  if (corners) {
    const problem = validateCorners(corners, source.width, source.height);
    if (!problem && result.success && isHtmlCanvas(result.output)) {
      return {
        canvas: scaleCanvasToMax(result.output, MAX_FLATTEN_SIDE),
        corners,
        confidence,
        usedFallback: false,
        usedLocalWarp: false,
        message:
          confidence !== null
            ? `Sheet edges detected (confidence ${Math.round(confidence * 100)}%).`
            : 'Sheet edges detected.',
      };
    }

    if (!problem) {
      // Detection was confident enough for corners but the warp output was
      // unusable — keep the detected quad and warp it locally.
      return fallbackResult(
        source,
        corners,
        true,
        'The sheet was found, but the GPU path returned no image. A local warp was used instead.',
      );
    }
  }

  return fallbackResult(
    source,
    defaultCorners(source.width, source.height),
    true,
    result.message || 'No clean sheet outline was found. Adjust the four corners manually.',
  );
}

/** Re-warps the raw photo against a user-adjusted quad, then falls back locally. */
export async function flattenManual(
  source: SheetPhoto,
  corners: CornerPoints,
): Promise<FlattenOutcome> {
  const problem = validateCorners(corners, source.width, source.height);
  if (problem) {
    throw new Error(problem);
  }

  try {
    const scanic = await loadScanic();
    const result = await scanic.extractDocument(source.canvas, corners, { output: 'canvas' });
    if (isHtmlCanvas(result.output)) {
      return {
        canvas: scaleCanvasToMax(result.output, MAX_FLATTEN_SIDE),
        corners,
        confidence: typeof result.confidence === 'number' ? result.confidence : null,
        usedFallback: false,
        usedLocalWarp: false,
        message: 'Sheet re-warped from manual corners.',
      };
    }
  } catch {
    // Fall through to the pure-TypeScript warp below.
  }

  return {
    canvas: warpPerspective(source.canvas, corners),
    corners,
    confidence: null,
    usedFallback: false,
    usedLocalWarp: true,
    message: 'Sheet re-warped with the built-in perspective sampler.',
  };
}

/* ------------------------------------------------------------------------- */
/* Pure-TypeScript homography fallback                                       */
/* ------------------------------------------------------------------------- */

/** Solves the 8x8 system mapping destination pixels back to the source quad. */
function solveHomography(corners: CornerPoints, outWidth: number, outHeight: number): Float64Array | null {
  const pairs = [
    { x: 0, y: 0, u: corners.topLeft.x, v: corners.topLeft.y },
    { x: outWidth, y: 0, u: corners.topRight.x, v: corners.topRight.y },
    { x: outWidth, y: outHeight, u: corners.bottomRight.x, v: corners.bottomRight.y },
    { x: 0, y: outHeight, u: corners.bottomLeft.x, v: corners.bottomLeft.y },
  ];

  const matrix: Float64Array[] = [];
  for (const pair of pairs) {
    matrix.push(
      Float64Array.from([
        pair.x,
        pair.y,
        1,
        0,
        0,
        0,
        -pair.u * pair.x,
        -pair.u * pair.y,
        pair.u,
      ]),
    );
    matrix.push(
      Float64Array.from([
        0,
        0,
        0,
        pair.x,
        pair.y,
        1,
        -pair.v * pair.x,
        -pair.v * pair.y,
        pair.v,
      ]),
    );
  }

  for (let column = 0; column < 8; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < 8; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) {
        pivot = row;
      }
    }
    if (Math.abs(matrix[pivot][column]) < 1e-10) {
      return null;
    }
    if (pivot !== column) {
      const swap = matrix[column];
      matrix[column] = matrix[pivot];
      matrix[pivot] = swap;
    }
    const pivotValue = matrix[column][column];
    for (let index = column; index <= 8; index += 1) {
      matrix[column][index] /= pivotValue;
    }
    for (let row = 0; row < 8; row += 1) {
      if (row === column) {
        continue;
      }
      const factor = matrix[row][column];
      if (factor === 0) {
        continue;
      }
      for (let index = column; index <= 8; index += 1) {
        matrix[row][index] -= factor * matrix[column][index];
      }
    }
  }

  const solution = new Float64Array(8);
  for (let index = 0; index < 8; index += 1) {
    solution[index] = matrix[index][8];
  }
  return solution;
}

/**
 * Real perspective extraction with bilinear sampling. Used when scanic cannot
 * run (offline WASM/CSP issues) or returns no canvas. RGB values are preserved
 * exactly as sampled — no binarisation.
 */
export function warpPerspective(
  source: HTMLCanvasElement,
  corners: CornerPoints,
  maxSide = MAX_FLATTEN_SIDE,
): HTMLCanvasElement {
  const sourceWidth = source.width;
  const sourceHeight = source.height;

  const top = Math.hypot(
    corners.topRight.x - corners.topLeft.x,
    corners.topRight.y - corners.topLeft.y,
  );
  const bottom = Math.hypot(
    corners.bottomRight.x - corners.bottomLeft.x,
    corners.bottomRight.y - corners.bottomLeft.y,
  );
  const left = Math.hypot(
    corners.bottomLeft.x - corners.topLeft.x,
    corners.bottomLeft.y - corners.topLeft.y,
  );
  const right = Math.hypot(
    corners.bottomRight.x - corners.topRight.x,
    corners.bottomRight.y - corners.topRight.y,
  );

  const estimatedWidth = Math.max(32, (top + bottom) / 2);
  const estimatedHeight = Math.max(32, (left + right) / 2);
  const scale = maxSide / Math.max(estimatedWidth, estimatedHeight);
  const outWidth = Math.max(32, Math.round(estimatedWidth * scale));
  const outHeight = Math.max(32, Math.round(estimatedHeight * scale));

  const homography = solveHomography(corners, outWidth, outHeight);
  if (!homography) {
    throw new Error('The selected corners cannot be mapped onto a flat sheet.');
  }

  const sourceContext = source.getContext('2d', { willReadFrequently: true });
  if (!sourceContext) {
    throw new Error('The uploaded photo could not be read.');
  }
  const sourcePixels = sourceContext.getImageData(0, 0, sourceWidth, sourceHeight).data;

  const { canvas, ctx } = createCanvas(outWidth, outHeight);
  const output = ctx.createImageData(outWidth, outHeight);
  const destination = output.data;

  const maxX = sourceWidth - 1;
  const maxY = sourceHeight - 1;

  for (let y = 0; y < outHeight; y += 1) {
    const sampleY = y + 0.5;
    const numeratorX = homography[1] * sampleY + homography[2];
    const numeratorY = homography[4] * sampleY + homography[5];
    const denominatorBase = homography[7] * sampleY + 1;
    let destinationIndex = y * outWidth * 4;

    for (let x = 0; x < outWidth; x += 1) {
      const sampleX = x + 0.5;
      const denominator = homography[6] * sampleX + denominatorBase;
      const sourceX = (homography[0] * sampleX + numeratorX) / denominator;
      const sourceY = (homography[3] * sampleX + numeratorY) / denominator;

      const x0 = Math.floor(sourceX);
      const y0 = Math.floor(sourceY);
      const fractionX = sourceX - x0;
      const fractionY = sourceY - y0;
      const x0c = clamp(x0, 0, maxX);
      const x1c = clamp(x0 + 1, 0, maxX);
      const y0c = clamp(y0, 0, maxY);
      const y1c = clamp(y0 + 1, 0, maxY);

      const topLeft = (y0c * sourceWidth + x0c) * 4;
      const topRight = (y0c * sourceWidth + x1c) * 4;
      const bottomLeft = (y1c * sourceWidth + x0c) * 4;
      const bottomRight = (y1c * sourceWidth + x1c) * 4;

      for (let channel = 0; channel < 3; channel += 1) {
        const upper =
          sourcePixels[topLeft + channel] * (1 - fractionX) +
          sourcePixels[topRight + channel] * fractionX;
        const lower =
          sourcePixels[bottomLeft + channel] * (1 - fractionX) +
          sourcePixels[bottomRight + channel] * fractionX;
        destination[destinationIndex + channel] = upper * (1 - fractionY) + lower * fractionY;
      }
      destination[destinationIndex + 3] = 255;
      destinationIndex += 4;
    }
  }

  ctx.putImageData(output, 0, 0);
  return canvas;
}

/* ------------------------------------------------------------------------- */
/* Uncropped border detection (v1.2 overlay mode)                           */
/* ------------------------------------------------------------------------- */

export interface BorderOutcome {
  /** The untouched original photo, never modified. */
  originalCanvas: HTMLCanvasElement;
  /** A temporary flat-space canvas used only for ruled-line detection. */
  flatCanvas: HTMLCanvasElement;
  corners: CornerPoints;
  flatWidth: number;
  flatHeight: number;
  confidence: number | null;
  usedFallback: boolean;
}

export function cornersToQuad(corners: CornerPoints): PageCornerQuad {
  return {
    topLeft: { x: corners.topLeft.x, y: corners.topLeft.y },
    topRight: { x: corners.topRight.x, y: corners.topRight.y },
    bottomRight: { x: corners.bottomRight.x, y: corners.bottomRight.y },
    bottomLeft: { x: corners.bottomLeft.x, y: corners.bottomLeft.y },
  };
}

/**
 * Locates the 4 page-border corners on the untouched original photo using
 * `scanic` (lazy) and returns a temporary flat canvas for line detection.
 * Falls back to a validated 4%-inset quad if detection fails.
 */
export async function detectPageBorders(
  sourceCanvas: HTMLCanvasElement,
): Promise<BorderOutcome> {
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  let corners: CornerPoints = defaultCorners(width, height, 0.04);
  let confidence: number | null = null;
  let usedFallback = true;

  try {
    const scanic = await loadScanic();
    const result = await scanic.scanDocument(sourceCanvas, {
      mode: 'detect',
      maxProcessingDimension: 1800,
      minDocumentCoverageRatio: 0.12,
      minDetectionConfidence: 0.35,
    });
    if (result.corners) {
      const problem = validateCorners(result.corners, width, height);
      if (!problem && result.success) {
        corners = result.corners;
        confidence = typeof result.confidence === 'number' ? result.confidence : null;
        usedFallback = false;
      }
    }
  } catch {
    // Keep the 4%-inset fallback quad.
  }

  const dims = estimateFlatDimensions(cornersToQuad(corners), MAX_FLATTEN_SIDE);
  const flatCanvas = warpQuadToFlat(
    sourceCanvas,
    cornersToQuad(corners),
    dims.width,
    dims.height,
  ) as HTMLCanvasElement;

  return {
    originalCanvas: sourceCanvas,
    flatCanvas,
    corners,
    flatWidth: dims.width,
    flatHeight: dims.height,
    confidence,
    usedFallback,
  };
}
