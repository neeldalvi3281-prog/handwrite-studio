import type { RealismConfig } from '../types';
import { clamp } from './canvas';
import { seededNoise2D } from './prng';

/**
 * Stage 5 — multi-page camera variance + 256-entry scanner LUT (FR-5).
 *
 * Composite-First Rule: callers pass the already-composited sheet+multiply ink
 * canvas; this stage never re-lays text, so handwriting can never drift off
 * ruled lines. Per-page rotation, overscan zoom, pan and a shifted directional
 * lighting hotspot are keyed by (config.seed, pageIndex) with seeded noise.
 * `cameraVariance = 0` + `scannerLutPreset = 'none'` returns the source
 * untouched for flat/print mode. Scanner polish is a single linear ImageData
 * pass through a precomputed 256-entry RGB LUT (< 8 ms/page).
 */

export type Canvas2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export type ScannerLutPreset = 'none' | 'natural' | 'camscanner_crisp';

// v1.3: amplified ~3x camera-variance multipliers.
const MAX_ROTATION_RAD = (2.4 * Math.PI) / 180; // up to ±2.4° (±1.2° @ 50%)
const PAN_FRACTION = 0.018; // ±1.8% of canvas w/h framing shift
const LIGHTING_OPACITY = 0.18; // ±18% directional luminance gradient (±9% @ 50%)
const WB_TINT_RGB = 10; // ±10 RGB white-balance shift at 100%

export interface CameraTransform {
  angleRad: number;
  zoom: number;
  dx: number;
  dy: number;
  overscan: number;
  lightingX: number;
  lightingY: number;
  lightingOpacity: number;
  /** Directional shadow angle (rad) for the linear luminance gradient. */
  lightAngleRad: number;
  /** Per-page warm/cool white-balance RGB shift (±10 at 100%). */
  tintR: number;
  tintG: number;
  tintB: number;
  variance: number;
}

/* ------------------------------------------------------------------------- */
/* Canvas allocation (HTML + Offscreen, worker-safe)                         */
/* ------------------------------------------------------------------------- */

interface CanvasWithCtx {
  canvas: AnyCanvas;
  ctx: Canvas2DContext;
}

function createCanvasLike(width: number, height: number): CanvasWithCtx {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available in this browser.');
    return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available in this environment.');
    return { canvas, ctx };
  }
  throw new Error('No canvas implementation available.');
}

/* ------------------------------------------------------------------------- */
/* Seeded per-page transform                                                 */
/* ------------------------------------------------------------------------- */

export function computeCameraTransform(
  pageIndex: number,
  config: RealismConfig,
  width: number,
  height: number,
): CameraTransform {
  const v = clamp(Number.isFinite(config.cameraVariance) ? config.cameraVariance : 0, 0, 1);
  const seed = (config.seed >>> 0) || 0;
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const p = pageIndex + 1;

  if (v <= 0) {
    return {
      angleRad: 0,
      zoom: 1,
      dx: 0,
      dy: 0,
      overscan: 1,
      lightingX: w * 0.5,
      lightingY: h * 0.5,
      lightingOpacity: 0,
      lightAngleRad: 0,
      tintR: 0,
      tintG: 0,
      tintB: 0,
      variance: 0,
    };
  }

  const angleRad = seededNoise2D(seed, p * 0.17, 11.3) * MAX_ROTATION_RAD * v;
  // Safe overscan: never expose blank/transparent pixels after rotation + shift.
  const aspect = w / h;
  const overscan = Math.max(
    1.0,
    1.0 + Math.abs(Math.sin(angleRad)) * (aspect + 1.0 / aspect) + v * 0.035,
  );
  const dx = seededNoise2D(seed, p * 0.19, 23.7) * PAN_FRACTION * v * w;
  const dy = seededNoise2D(seed, p * 0.23, 41.9) * PAN_FRACTION * v * h;
  const lightingX = w * 0.5 + seededNoise2D(seed, p * 0.29, 5.1) * w * 0.25 * v;
  const lightingY = h * 0.5 + seededNoise2D(seed, p * 0.31, 7.7) * h * 0.25 * v;
  const lightAngleRad = seededNoise2D(seed, p * 0.37, 3.3) * Math.PI;
  // Warm/cool white-balance drift, ±WB_TINT_RGB at 100%.
  const tintR = seededNoise2D(seed, p * 0.41, 9.1) * WB_TINT_RGB * v;
  const tintG = seededNoise2D(seed, p * 0.43, 12.4) * WB_TINT_RGB * v;
  const tintB = seededNoise2D(seed, p * 0.47, 17.2) * WB_TINT_RGB * v;

  return {
    angleRad,
    zoom: overscan,
    dx,
    dy,
    overscan,
    lightingX,
    lightingY,
    lightingOpacity: LIGHTING_OPACITY * v,
    lightAngleRad,
    tintR,
    tintG,
    tintB,
    variance: v,
  };
}

/* ------------------------------------------------------------------------- */
/* 256-entry scanner LUT                                                     */
/* ------------------------------------------------------------------------- */

const lutCache = new Map<ScannerLutPreset, Uint8ClampedArray>();

function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/** Builds a precomputed 256-entry RGB transfer curve. */
export function buildScannerLut(preset: ScannerLutPreset): Uint8ClampedArray {
  const cached = lutCache.get(preset);
  if (cached) return cached;

  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i += 1) {
    const x = i / 255;
    let y: number;
    if (preset === 'natural') {
      // Gentle highlight lift + mild contrast boost, paper stays natural.
      const lifted = clamp(x + (1 - x) * 0.06 * smoothstep(x), 0, 1); // highlight lift
      const contrast = clamp((lifted - 0.5) * 1.08 + 0.5, 0, 1); // mild contrast
      y = contrast * 0.96 + 0.02;
    } else if (preset === 'camscanner_crisp') {
      // Crisp paper white-point stretch + deeper ink contrast, keep grain.
      const wp = clamp((x - 0.02) / 0.93, 0, 1); // white-point stretch
      const contrast = clamp((wp - 0.5) * 1.22 + 0.5, 0, 1); // deeper contrast
      y = contrast * 0.94 + (x < 0.15 ? x * 0.04 : 0); // slight shadow keep
      // preserve subtle paper grain near-white without flattening to pure 255
      if (x > 0.86) y = Math.min(0.985, contrast * 0.96 + 0.02);
    } else {
      y = x;
    }
    lut[i] = Math.round(clamp(y, 0, 1) * 255);
  }
  lutCache.set(preset, lut);
  return lut;
}

/** Single linear ImageData pass applying the LUT to RGB (alpha untouched). */
export function applyScannerLut(image: ImageData, preset: ScannerLutPreset): ImageData {
  if (preset === 'none') return image;
  const lut = buildScannerLut(preset);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]];
    data[i + 1] = lut[data[i + 1]];
    data[i + 2] = lut[data[i + 2]];
  }
  return image;
}

/* ------------------------------------------------------------------------- */
/* Main entry                                                                */
/* ------------------------------------------------------------------------- */

export function applyCameraVarianceAndLut(
  sourceCanvas: AnyCanvas,
  pageIndex: number,
  config: RealismConfig,
): AnyCanvas {
  const preset: ScannerLutPreset =
    config.scannerLutPreset === 'natural' || config.scannerLutPreset === 'camscanner_crisp'
      ? config.scannerLutPreset
      : 'none';
  const v = clamp(Number.isFinite(config.cameraVariance) ? config.cameraVariance : 0, 0, 1);

  // Flat/print mode: nothing to do.
  if (v <= 0 && preset === 'none') {
    return sourceCanvas;
  }

  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const { canvas: out, ctx } = createCanvasLike(w, h);

  // Paper backing so no transparent corner can ever show through.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);

  if (v > 0) {
    const t = computeCameraTransform(pageIndex, config, w, h);
    ctx.save();
    ctx.translate(w / 2 + t.dx, h / 2 + t.dy);
    ctx.rotate(t.angleRad);
    ctx.scale(t.overscan, t.overscan);
    ctx.translate(-w / 2, -h / 2);
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    ctx.restore();

    // Directional phone/desk shadow gradient (±18% luminance).
    const opacity = t.lightingOpacity;
    if (opacity > 0) {
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.hypot(w, h) / 2;
      const ang = t.lightAngleRad;
      const x0 = cx + Math.cos(ang) * r;
      const y0 = cy + Math.sin(ang) * r;
      const x1 = cx - Math.cos(ang) * r;
      const y1 = cy - Math.sin(ang) * r;
      const grad = ctx.createLinearGradient(x0, y0, x1, y1);
      grad.addColorStop(0, 'rgba(255, 250, 232, 1)'); // warm light edge
      grad.addColorStop(1, 'rgba(10, 12, 18, 1)'); // shadowed opposite edge
      ctx.save();
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = opacity;
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
  } else {
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
  }

  // Final pass: scanner LUT + warm/cool white-balance tint + force opaque alpha.
  const tint = v > 0 ? computeCameraTransform(pageIndex, config, w, h) : null;
  const img = ctx.getImageData(0, 0, w, h);
  if (preset !== 'none') applyScannerLut(img, preset);
  const data = img.data;
  const tintR = tint ? tint.tintR : 0;
  const tintG = tint ? tint.tintG : 0;
  const tintB = tint ? tint.tintB : 0;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = clamp(Math.round(data[i] + tintR), 0, 255);
    data[i + 1] = clamp(Math.round(data[i + 1] + tintG), 0, 255);
    data[i + 2] = clamp(Math.round(data[i + 2] + tintB), 0, 255);
    data[i + 3] = 255; // minAlpha === 255 guaranteed; no transparent corners
  }
  ctx.putImageData(img, 0, 0);

  return out;
}
