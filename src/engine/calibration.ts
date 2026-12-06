import type { PageCalibration } from '../types';

// This module intentionally has no runtime imports: the analyser is pure TS and
// can therefore be exercised with synthetic pixels in Node, while the single
// canvas rasterisation helper below touches the DOM only when detection runs.

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals = 0): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Pure-TypeScript line, margin and header detection (FR-1.3).
 *
 * The sheet is rasterised to a 600 px tall working frame, then a single RGBA
 * pass builds:
 *   - a smoothed horizontal luminance projection (row means) for ruled lines,
 *   - a left-25% redness projection (R - (G + B) / 2) for the crimson margin.
 *
 * Ruled lines are found by phase-clustering candidate minima against the modal
 * line spacing and refining the grid with least squares. That tolerates one
 * missed rule, hand-drawn wobble and phone-photo perspective without any CV
 * dependency. Everything is scaled back to the original resolution.
 */

export const DETECTION_FRAME_HEIGHT = 600;

export interface DetectorFrame {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface FrameLineFit {
  centers: number[];
  spacing: number;
  top: number;
  count: number;
  matchedLines: number;
  spanRatio: number;
  confidence: number;
  usedFallback: boolean;
}

export interface FrameMarginFit {
  x: number;
  score: number;
  baseline: number;
  found: boolean;
}

export interface DetectionDiagnostics {
  confidence: 'high' | 'medium' | 'low';
  lineConfidence: number;
  candidateLines: number;
  matchedLines: number;
  marginDetected: boolean;
  marginScore: number;
  marginBaseline: number;
  usedLineFallback: boolean;
  usedMarginFallback: boolean;
  frameWidth: number;
  frameHeight: number;
  spacingPx: number;
}

export interface DetectionResult {
  calibration: PageCalibration;
  diagnostics: DetectionDiagnostics;
}

interface FrameAnalysis {
  lines: FrameLineFit;
  margin: FrameMarginFit;
  candidateLines: number;
}

let calibrationCounter = 0;

function createCalibrationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `sheet_${crypto.randomUUID()}`;
  }
  calibrationCounter += 1;
  return `sheet_${Date.now().toString(36)}_${calibrationCounter}`;
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function mean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total / values.length;
}

function smoothSeries(values: Float64Array, radius: number, start: number, end: number): Float64Array {
  const output = new Float64Array(values.length);
  for (let index = start; index < end; index += 1) {
    let total = 0;
    let weight = 0;
    for (let offset = -radius; offset <= radius; offset += 1) {
      const sample = index + offset;
      if (sample < start || sample >= end) {
        continue;
      }
      const kernel = radius + 1 - Math.abs(offset);
      total += values[sample] * kernel;
      weight += kernel;
    }
    output[index] = weight > 0 ? total / weight : values[index];
  }
  return output;
}

function circularOffset(value: number, phase: number, period: number): number {
  let offset = (value - phase) % period;
  if (offset < 0) {
    offset += period;
  }
  if (offset > period / 2) {
    offset -= period;
  }
  return offset;
}

function localMinimum(series: Float64Array, index: number): boolean {
  const centre = series[index];
  const before = series[index - 1];
  const after = series[index + 1];
  return centre <= before && centre < after;
}

function isDip(series: Float64Array, value: number): boolean {
  const index = Math.round(value);
  if (index < 2 || index >= series.length - 2) {
    return false;
  }
  const centre = series[index];
  return centre < series[index - 2] - 0.4 && centre < series[index + 2] - 0.4;
}

/**
 * Measures how much of a row is genuinely inked. A printed ruled line spans the
 * page, while header underlines and text are short segments. This is what keeps
 * "Name: ____" from being mistaken for the first writable line.
 */
function measureRowInk(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  y: number,
  threshold: number,
): { coverage: number; longestRun: number } {
  // A small vertical band tolerates a rule that is a pixel or two off level
  // after the warp, while still refusing short header underlines and text.
  const top = Math.max(0, y - 2);
  const bottom = Math.min(height - 1, y + 2);
  let dark = 0;
  let run = 0;
  let longest = 0;
  for (let x = 0; x < width; x += 1) {
    let inked = false;
    for (let row = top; row <= bottom && !inked; row += 1) {
      const index = (row * width + x) * 4;
      const luminance =
        0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
      if (luminance < threshold) {
        inked = true;
      }
    }
    if (inked) {
      dark += 1;
      run += 1;
      if (run > longest) {
        longest = run;
      }
    } else {
      run = 0;
    }
  }
  return { coverage: dark / width, longestRun: longest / width };
}

/** True when a row is inked across most of the page, i.e. a printed rule. */
function isFullWidthRule(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  y: number,
  threshold: number,
): boolean {
  const ink = measureRowInk(data, width, height, Math.round(y), threshold);
  return ink.longestRun >= 0.45 || ink.coverage >= 0.55;
}

/**
 * Finds the line spacing that best explains the detected minima. Repeated
 * spacings win over single gaps, which keeps a header underline from defining
 * the entire page grid.
 */
function estimateSpacing(centers: readonly number[]): number {
  const gaps: number[] = [];
  for (let index = 1; index < centers.length; index += 1) {
    const gap = centers[index] - centers[index - 1];
    if (gap >= 4 && gap <= 42) {
      gaps.push(gap);
    }
  }
  if (gaps.length === 0) {
    return 0;
  }

  let bestGap = gaps[0];
  let bestSupport = -1;
  for (const candidate of gaps) {
    let support = 0;
    for (const other of gaps) {
      if (Math.abs(other - candidate) <= 1.6) {
        support += 1;
      }
    }
    if (support > bestSupport || (support === bestSupport && candidate > bestGap)) {
      bestSupport = support;
      bestGap = candidate;
    }
  }

  const cluster = gaps
    .filter((gap) => Math.abs(gap - bestGap) <= 1.6)
    .sort((left, right) => left - right);
  return cluster[Math.floor(cluster.length / 2)] ?? bestGap;
}

interface GridFit {
  intercept: number;
  spacing: number;
  inliers: number[];
}

/**
 * Phase-clusters the candidate lines against a fixed spacing, then refines the
 * grid (y = intercept + k * spacing) with least squares over three passes.
 */
function fitGrid(centers: readonly number[], spacing: number): GridFit | null {
  if (spacing <= 0) {
    return null;
  }
  const phaseTolerance = Math.max(1.05, Math.min(spacing * 0.18, 2.2));

  let bestPhase: number | null = null;
  let bestInliers: number[] = [];
  for (const candidatePhase of centers) {
    const phase = ((candidatePhase % spacing) + spacing) % spacing;
    const inliers: number[] = [];
    for (const center of centers) {
      if (Math.abs(circularOffset(center, phase, spacing)) <= phaseTolerance) {
        inliers.push(center);
      }
    }
    if (
      inliers.length > bestInliers.length ||
      (inliers.length === bestInliers.length && phase < (bestPhase ?? Number.POSITIVE_INFINITY))
    ) {
      bestPhase = phase;
      bestInliers = inliers;
    }
  }

  if (bestInliers.length < 3) {
    return null;
  }

  let inliers = [...bestInliers].sort((left, right) => left - right);
  let slope = spacing;
  let intercept = inliers[0];

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const anchor = inliers[0];
    let count = 0;
    let sumK = 0;
    let sumY = 0;
    let sumKK = 0;
    let sumKY = 0;
    for (const centre of inliers) {
      const k = Math.round((centre - anchor) / slope);
      count += 1;
      sumK += k;
      sumY += centre;
      sumKK += k * k;
      sumKY += k * centre;
    }
    const denominator = count * sumKK - sumK * sumK;
    if (denominator === 0) {
      break;
    }
    const nextSlope = (count * sumKY - sumK * sumY) / denominator;
    if (!Number.isFinite(nextSlope) || nextSlope < 3 || nextSlope > 70) {
      break;
    }
    slope = nextSlope;
    intercept = (sumY - slope * sumK) / count;

    const tolerance = Math.max(0.9, slope * 0.16);
    const nextInliers = centers
      .filter((centre) => {
        const k = Math.round((centre - intercept) / slope);
        return Math.abs(centre - (intercept + k * slope)) <= tolerance;
      })
      .sort((left, right) => left - right);
    if (nextInliers.length >= 3) {
      inliers = nextInliers;
    }
  }

  if (!Number.isFinite(slope) || !Number.isFinite(intercept)) {
    return null;
  }
  return { intercept, spacing: slope, inliers };
}

function spacingDipRatio(smoothed: Float64Array, fit: GridFit): number {
  const sorted = [...fit.inliers].sort((left, right) => left - right);
  let evaluated = 0;
  let dips = 0;
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (Math.abs(current - previous - fit.spacing) > fit.spacing * 0.25) {
      continue;
    }
    evaluated += 1;
    if (isDip(smoothed, (previous + current) / 2)) {
      dips += 1;
    }
  }
  return evaluated === 0 ? 0 : dips / evaluated;
}

function buildLineFit(
  series: Float64Array,
  candidates: readonly number[],
  frameHeight: number,
): FrameLineFit {
  const fallbackSpacing = clamp(Math.round(frameHeight * 0.028), 9, 42);
  const fallbackTop = Math.round(frameHeight * 0.145);
  const fallbackCount = Math.max(
    1,
    Math.floor((frameHeight * 0.985 - fallbackTop) / fallbackSpacing) + 1,
  );

  const fallback = (): FrameLineFit => ({
    centers: [...candidates],
    spacing: fallbackSpacing,
    top: fallbackTop,
    count: fallbackCount,
    matchedLines: 0,
    spanRatio: 0,
    confidence: 0.15,
    usedFallback: true,
  });

  if (candidates.length < 4) {
    return fallback();
  }

  const spacing = estimateSpacing(candidates);
  if (spacing <= 0) {
    return fallback();
  }

  let fit = fitGrid(candidates, spacing);
  if (!fit || fit.inliers.length < 4) {
    return fallback();
  }

  // If every mid-point between matched lines is also a dark dip, we locked onto
  // every second rule (common when alternate rules are lighter). Halve and refit.
  if (fit.spacing >= 9 && spacingDipRatio(series, fit) >= 0.66) {
    const halved = fitGrid(candidates, fit.spacing / 2);
    if (halved && halved.inliers.length >= fit.inliers.length) {
      fit = halved;
    }
  }

  const sorted = [...fit.inliers].sort((left, right) => left - right);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const topIndex = Math.round((first - fit.intercept) / fit.spacing);
  const top = fit.intercept + topIndex * fit.spacing;

  let count = 0;
  for (let k = topIndex; count < 400; k += 1) {
    const y = fit.intercept + k * fit.spacing;
    if (y > frameHeight * 0.985) {
      break;
    }
    count += 1;
  }
  count = Math.max(1, count);

  const spanRatio = (last - first) / frameHeight;
  const density = Math.min(1, fit.inliers.length / 12);
  const coverage = Math.min(1, spanRatio / 0.6);
  const confidence = clamp(0.1 + density * 0.55 + coverage * 0.35, 0, 1);

  return {
    centers: sorted,
    spacing: fit.spacing,
    top,
    count,
    matchedLines: fit.inliers.length,
    spanRatio,
    confidence,
    usedFallback: false,
  };
}

function analyzeMargin(frame: DetectorFrame, columnScores: Float64Array, leftWidth: number): FrameMarginFit {
  const smoothed = smoothSeries(columnScores, 2, 0, leftWidth);
  const samples: number[] = [];
  for (let index = 0; index < leftWidth; index += 1) {
    samples.push(smoothed[index]);
  }
  const baseline = median(samples);
  const fallbackX = Math.round(frame.width * 0.12);

  // Ignore the outermost couple of columns: rolled paper edges and vignetting
  // produce strong colour shifts that are not a printed margin.
  let peakIndex = Math.min(2, leftWidth - 1);
  for (let index = 2; index < leftWidth; index += 1) {
    if (smoothed[index] > smoothed[peakIndex]) {
      peakIndex = index;
    }
  }
  const score = smoothed[peakIndex];
  const contrast = score - baseline;
  const found = score > 10 && contrast > 5;

  if (!found) {
    return { x: fallbackX, score, baseline, found: false };
  }

  let weighted = 0;
  let weight = 0;
  for (
    let index = Math.max(1, peakIndex - 8);
    index <= Math.min(leftWidth - 2, peakIndex + 8);
    index += 1
  ) {
    const value = smoothed[index] - (baseline + contrast * 0.35);
    if (value > 0) {
      weighted += index * value;
      weight += value;
    }
  }
  const x = weight > 0 ? weighted / weight : peakIndex;
  return {
    x: clamp(x, 1, frame.width - 1),
    score,
    baseline,
    found: true,
  };
}

/**
 * Pure analyser operating on RGBA pixels in already-downscaled coordinates.
 * Exported so the detector can be exercised with synthetic pixels in Node.
 */
export function analyzeFrame(frame: DetectorFrame): FrameAnalysis {
  const { width, height, data } = frame;
  const edgeTop = Math.max(2, Math.round(height * 0.02));
  const edgeBottom = Math.max(edgeTop + 4, height - Math.round(height * 0.015));
  const leftWidth = Math.max(6, Math.round(width * 0.25));

  const rowLuminance = new Float64Array(height);
  const columnRed = new Float64Array(leftWidth);
  const bodyRows: number[] = [];

  for (let y = edgeTop; y < edgeBottom; y += 1) {
    let sum = 0;
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const index = rowStart + x * 4;
      const red = data[index];
      const green = data[index + 1];
      const blue = data[index + 2];
      sum += 0.299 * red + 0.587 * green + 0.114 * blue;
      if (x < leftWidth) {
        columnRed[x] += red - (green + blue) / 2;
      }
    }
    rowLuminance[y] = sum / width;
    bodyRows.push(y);
  }

  const smoothed = smoothSeries(rowLuminance, 2, edgeTop, edgeBottom);
  const bodyValues: number[] = [];
  for (let y = edgeTop; y < edgeBottom; y += 1) {
    bodyValues.push(smoothed[y]);
  }
  const paperLevel = median(bodyValues);
  const bodyMean = mean(bodyValues);
  let variance = 0;
  for (const value of bodyValues) {
    variance += (value - bodyMean) ** 2;
  }
  const deviation = Math.sqrt(variance / Math.max(1, bodyValues.length));

  const darkThreshold = paperLevel - Math.max(1.2, deviation * 0.2);
  const minimumProminence = Math.max(0.35, deviation * 0.06);
  const rawCandidates: Array<{ y: number; weight: number }> = [];

  for (let y = edgeTop + 2; y < edgeBottom - 2; y += 1) {
    const value = smoothed[y];
    if (value > darkThreshold || !localMinimum(smoothed, y)) {
      continue;
    }
    const prominence = (smoothed[y - 1] + smoothed[y + 1]) / 2 - value;
    if (prominence < minimumProminence) {
      continue;
    }
    rawCandidates.push({ y, weight: Math.max(0.01, paperLevel - value) });
  }

  // Merge minima that belong to the same anti-aliased rule.
  const merged: number[] = [];
  let group: Array<{ y: number; weight: number }> = [];
  const flush = (): void => {
    if (group.length === 0) {
      return;
    }
    let totalWeight = 0;
    let weighted = 0;
    for (const entry of group) {
      weighted += entry.y * entry.weight;
      totalWeight += entry.weight;
    }
    merged.push(totalWeight > 0 ? weighted / totalWeight : group[0].y);
    group = [];
  };
  for (const candidate of rawCandidates) {
    const previous = group[group.length - 1];
    if (previous && candidate.y - previous.y > 2.5) {
      flush();
    }
    group.push(candidate);
  }
  flush();

  // Header underlines and printed text also create row minima, but they are
  // short segments. Only rules that run across the sheet may define the grid,
  // otherwise "Name: ______" becomes the first writable line.
  const inkThreshold = paperLevel - clamp(deviation * 0.9, 10, 24);
  const candidates = merged.filter((y) =>
    isFullWidthRule(data, width, height, y, inkThreshold),
  );

  const lines = buildLineFit(smoothed, candidates, height);

  const rowsInPass = Math.max(1, bodyRows.length);
  for (let x = 0; x < leftWidth; x += 1) {
    columnRed[x] /= rowsInPass;
  }
  const margin = analyzeMargin(frame, columnRed, leftWidth);

  return { lines, margin, candidateLines: candidates.length };
}

function renderDetectionFrame(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
): DetectorFrame {
  const scale = DETECTION_FRAME_HEIGHT / Math.max(1, sourceHeight);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = DETECTION_FRAME_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Canvas 2D is not available for sheet detection.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, width, DETECTION_FRAME_HEIGHT);
  const image = ctx.getImageData(0, 0, width, DETECTION_FRAME_HEIGHT);
  return { width: image.width, height: image.height, data: image.data };
}

/**
 * FR-1.3 entry point: draw the flattened sheet at 600 px tall, analyse it and
 * return a fully scaled `PageCalibration` plus diagnostics for the UI.
 */
export function detectCalibration(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  name: string,
  id: string = createCalibrationId(),
): DetectionResult {
  const frame = renderDetectionFrame(source, sourceWidth, sourceHeight);
  const analysis = analyzeFrame(frame);

  const scaleX = sourceWidth / frame.width;
  const scaleY = sourceHeight / frame.height;
  const topOffsetPx = clamp(Math.round(analysis.lines.top * scaleY), 0, sourceHeight - 2);
  const lineHeightPx = clamp(
    roundTo(analysis.lines.spacing * scaleY, 1),
    6,
    Math.max(6, sourceHeight / 4),
  );
  const rightPaddingPx = clamp(
    Math.round(sourceWidth * 0.06),
    18,
    Math.max(18, Math.round(sourceWidth * 0.16)),
  );
  const marginXPx = analysis.margin.found
    ? clamp(Math.round(analysis.margin.x * scaleX), 1, sourceWidth - 2)
    : Math.round(sourceWidth * 0.12);
  const maxLines = Math.max(
    1,
    Math.floor((sourceHeight - topOffsetPx - lineHeightPx * 0.2) / lineHeightPx) + 1,
  );
  const lineCount = clamp(analysis.lines.count, 1, maxLines);
  const headerZoneBottomPx = topOffsetPx;

  const lineConfidence = analysis.lines.confidence;
  const confidence: DetectionDiagnostics['confidence'] = analysis.lines.usedFallback
    ? 'low'
    : analysis.lines.matchedLines >= 8 && analysis.margin.found
      ? 'high'
      : 'medium';

  return {
    calibration: {
      id,
      name,
      imageWidth: sourceWidth,
      imageHeight: sourceHeight,
      topOffsetPx,
      lineHeightPx,
      lineCount,
      marginXPx,
      rightPaddingPx,
      headerZoneBottomPx,
    },
    diagnostics: {
      confidence,
      lineConfidence,
      candidateLines: analysis.candidateLines,
      matchedLines: analysis.lines.matchedLines,
      marginDetected: analysis.margin.found,
      marginScore: roundTo(analysis.margin.score, 1),
      marginBaseline: roundTo(analysis.margin.baseline, 1),
      usedLineFallback: analysis.lines.usedFallback,
      usedMarginFallback: !analysis.margin.found,
      frameWidth: frame.width,
      frameHeight: frame.height,
      spacingPx: lineHeightPx,
    },
  };
}

/** Keeps every geometry value inside the page and in a sane relationship. */
export function normalizeCalibration(input: PageCalibration): PageCalibration {
  const imageWidth = Math.max(1, Math.round(input.imageWidth));
  const imageHeight = Math.max(1, Math.round(input.imageHeight));
  // Overlay mode writes in flat space; clamp geometry to it when present.
  const flatWidth = Math.max(1, Math.round(input.flatWidth ?? imageWidth));
  const flatHeight = Math.max(1, Math.round(input.flatHeight ?? imageHeight));
  const lineHeightPx = clamp(roundTo(input.lineHeightPx, 1), 4, Math.max(4, flatHeight / 4));
  const topOffsetPx = clamp(roundTo(input.topOffsetPx, 1), 0, Math.max(0, flatHeight - lineHeightPx));
  const rightPaddingPx = clamp(Math.round(input.rightPaddingPx), 0, Math.max(0, flatWidth - 2));
  const marginXPx = clamp(
    Math.round(input.marginXPx),
    0,
    Math.max(0, flatWidth - rightPaddingPx - 1),
  );
  const maxLines = Math.max(
    1,
    Math.floor((flatHeight - topOffsetPx - lineHeightPx * 0.15) / lineHeightPx) + 1,
  );
  const lineCount = clamp(Math.round(input.lineCount), 1, maxLines);
  const headerZoneBottomPx = clamp(Math.round(input.headerZoneBottomPx), 0, topOffsetPx);

  return {
    ...input,
    name: input.name,
    imageWidth,
    imageHeight,
    topOffsetPx,
    lineHeightPx,
    lineCount,
    marginXPx,
    rightPaddingPx,
    headerZoneBottomPx,
  };
}

/** Maximum writable line count for the current page geometry. */
export function maxLineCount(calibration: PageCalibration): number {
  // Overlay mode lays text out in flat space, so clamp to flatHeight when known.
  const height = calibration.flatHeight ?? calibration.imageHeight;
  return Math.max(
    1,
    Math.floor(
      (height - calibration.topOffsetPx - calibration.lineHeightPx * 0.15) /
        calibration.lineHeightPx,
    ) + 1,
  );
}
