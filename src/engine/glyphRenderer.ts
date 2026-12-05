import type { Font, Glyph, PathCommand } from 'opentype.js';
import rough from 'roughjs';
import type { PlacedLine, RealismConfig, StyledRun } from '../types';
import { clamp } from './canvas';
import {
  createSeededRandom,
  hashString,
  randomRange,
  seededNoise2D,
  type SeededRandom,
} from './prng';

/**
 * Deterministic glyph-outline renderer (FR-3.1 / FR-4.3).
 *
 * Text is never drawn with `ctx.fillText`: every character is converted to an
 * opentype.js vector path, its Bézier handles and on-curve anchors are nudged
 * by a seeded PRNG, and the resulting `Path2D` is filled. A per-glyph canvas
 * transform adds micro-rotation and baseline jitter, while the whole line gets
 * a low-frequency simplex-noise drift. roughjs supplies the organic heading
 * underline and the typo scratch-out strokes.
 *
 * Every random decision is keyed by the document seed, page index, line index,
 * line seed offset, glyph index and character code, so re-rendering the same
 * document produces byte-identical geometry.
 */

export type WeightPass = 'all' | 'regular' | 'bold';

export interface DrawLineInput {
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  line: PlacedLine;
  font: Font;
  realism: RealismConfig;
  pageSeed: number;
  rightLimitPx: number;
  weightPass?: WeightPass;
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Fraction of the font size used for control-handle / anchor jitter. */
const CONTROL_PERTURB_RATIO = 0.025;
const ANCHOR_PERTURB_RATIO = 0.01;

/** Two on-curve points closer than this are treated as the same closure point. */
const CLOSURE_EPSILON_PX = 0.6;

const GLYPH_ROTATION_DEG = 1.8;
const BASELINE_JITTER_PX = 1.5;
const WORD_SPACING_VARIANCE = 0.12;

const BASELINE_DRIFT_MAX_PX = 6;
const BASELINE_SLOPE_MAX_PX = 2;
const MAX_BASELINE_OFFSET_PX = BASELINE_DRIFT_MAX_PX + BASELINE_SLOPE_MAX_PX;

const UNDERLINE_OFFSET_PX = 5;
const SCRATCH_PROBABILITY_SCALE = 0.35;
const SCRATCH_STROKE_WIDTH = 1.4;
const UNDERLINE_STROKE_WIDTH = 1.35;

/** Must match the parser's wrapping safety factor so bold lines stay aligned. */
const BOLD_ADVANCE_MULTIPLIER = 1.04;
const BOLD_STROKE_RATIO = 0.036;
const MIN_BOLD_STROKE_PX = 0.8;
const BALLPOINT_REGULAR_ALPHA = 0.82;
const GEL_REGULAR_ALPHA = 0.9;
const BOLD_INK_ALPHA = 0.97;

const DEG_TO_RAD = Math.PI / 180;
const WHITESPACE_PATTERN = /\s/u;
const FIRST_WORD_PATTERN = /\S+/u;
const VOWELS = 'aeiouAEIOU';
const UPPER_VOWELS = 'AEIOU';
const LOWER_VOWELS = 'aeiou';

const roughGenerator = rough.generator();

/* ------------------------------------------------------------------------- */
/* Public API                                                                */
/* ------------------------------------------------------------------------- */

export function drawPlacedLine(input: DrawLineInput): void {
  const { ctx, line, font, realism, pageSeed, rightLimitPx } = input;

  const weightPass = input.weightPass ?? 'all';
  const drawDecorations = weightPass !== 'bold';
  const regularAlpha =
    realism.penType === 'gel' ? GEL_REGULAR_ALPHA : BALLPOINT_REGULAR_ALPHA;
  const fontSizePx = sanitizeFontSize(line.fontSizePx);
  const strength = sanitizeUnit(realism.glyphPerturbStrength);
  const driftStrength = sanitizeUnit(realism.baselineDrift);
  const scratchFrequency = sanitizeUnit(realism.scratchOutFrequency);
  const lineSeed = `${pageSeed}:${line.pageIndex}:${line.lineIndex}:${line.seedOffset}`;
  const text = line.text ?? '';
  const runs = resolveLineRuns(line);

  // One low-frequency offset for the whole line, plus a gentle per-x slope.
  const lineDrift =
    seededNoise2D(pageSeed, line.pageIndex * 0.17, line.lineIndex * 0.13) *
    BASELINE_DRIFT_MAX_PX *
    driftStrength;

  const baselineAt = (x: number): number => {
    const slope =
      seededNoise2D(pageSeed, x * 0.006, line.lineIndex * 0.21) *
      BASELINE_SLOPE_MAX_PX *
      driftStrength;
    return line.y + clamp(lineDrift + slope, -MAX_BASELINE_OFFSET_PX, MAX_BASELINE_OFFSET_PX);
  };

  // Margin tags sit to the left of the margin rule and are right-aligned.
  if (
    drawDecorations &&
    line.marginTag &&
    line.marginTagX !== undefined &&
    line.marginTag.length > 0
  ) {
    const tagWidth = measureTextAdvance(line.marginTag, font, fontSizePx);
    const tagStart = Math.max(0, line.marginTagX - tagWidth);
    renderGlyphRun({
      ctx,
      runs: [{ text: line.marginTag, bold: false }],
      startX: tagStart,
      font,
      fontSizePx,
      inkHex: line.inkHex,
      strength,
      seedPrefix: `${lineSeed}:tag`,
      baselineAt,
      weightPass,
      regularAlpha,
    });
  }

  const scratch = chooseScratchOut(
    text,
    line,
    font,
    fontSizePx,
    scratchFrequency,
    lineSeed,
    rightLimitPx,
  );

  let renderedEndX = line.x;
  if (text.length > 0) {
    if (scratch) {
      // The typo is not styled text: it advances identically on every pass but
      // is only inked on the regular pass, never thickened by the bold pass.
      const typoEndX = renderGlyphRun({
        ctx,
        runs: [{ text: scratch.typo, bold: false }],
        startX: line.x,
        font,
        fontSizePx,
        inkHex: line.inkHex,
        strength,
        seedPrefix: `${lineSeed}:typo`,
        baselineAt,
        weightPass,
        regularAlpha,
      });
      if (drawDecorations) {
        drawScratchStrokes(
          ctx,
          line.x,
          typoEndX,
          baselineAt((line.x + typoEndX) * 0.5),
          fontSizePx,
          line.inkHex,
          `${lineSeed}:scratch`,
        );
      }
      renderedEndX = renderGlyphRun({
        ctx,
        runs,
        startX: typoEndX + scratch.gapWidth,
        font,
        fontSizePx,
        inkHex: line.inkHex,
        strength,
        seedPrefix: `${lineSeed}:text`,
        baselineAt,
        weightPass,
        regularAlpha,
      });
    } else {
      renderedEndX = renderGlyphRun({
        ctx,
        runs,
        startX: line.x,
        font,
        fontSizePx,
        inkHex: line.inkHex,
        strength,
        seedPrefix: `${lineSeed}:text`,
        baselineAt,
        weightPass,
        regularAlpha,
      });
    }
  }

  if (drawDecorations && line.underline && renderedEndX > line.x) {
    drawRoughUnderline(
      ctx,
      line.x,
      renderedEndX,
      baselineAt((line.x + renderedEndX) * 0.5) + UNDERLINE_OFFSET_PX,
      line.inkHex,
      `${lineSeed}:underline`,
    );
  }
}

export function measureTextAdvance(
  text: string,
  font: Font,
  fontSizePx: number,
  bold = false,
): number {
  if (text.length === 0) {
    return 0;
  }

  const size = sanitizeFontSize(fontSizePx);
  let width = text.length * 0.5 * size;
  try {
    const advance = font.getAdvanceWidth(text, size);
    if (Number.isFinite(advance) && advance >= 0) {
      width = advance;
    }
  } catch {
    // Some malformed / partial fonts throw on missing metrics; keep the estimate.
  }

  return bold ? width * BOLD_ADVANCE_MULTIPLIER : width;
}

/* ------------------------------------------------------------------------- */
/* Glyph run rendering                                                       */
/* ------------------------------------------------------------------------- */

interface GlyphRunInput {
  ctx: Ctx2D;
  runs: readonly StyledRun[];
  startX: number;
  font: Font;
  fontSizePx: number;
  inkHex: string;
  strength: number;
  seedPrefix: string;
  baselineAt: (x: number) => number;
  weightPass: WeightPass;
  regularAlpha: number;
}

/** Falls back to a single regular run when no inline styling is present. */
function resolveLineRuns(line: PlacedLine): readonly StyledRun[] {
  if (line.runs && line.runs.length > 0) {
    return line.runs;
  }
  return [{ text: line.text ?? '', bold: false }];
}

/**
 * Renders a run of glyphs and returns the pen X after the final advance.
 *
 * Both ink passes run the exact same geometry pipeline; `weightPass` only
 * decides whether a glyph's fill/stroke is issued. Advances, kerning, word
 * spacing, baseline lookup and PRNG draws are therefore identical, so the
 * regular and bold passes land every glyph on the same x.
 */
function renderGlyphRun(input: GlyphRunInput): number {
  const { ctx, runs, startX, font, fontSizePx, inkHex, strength, seedPrefix, baselineAt } = input;
  const { weightPass, regularAlpha } = input;

  const unitsPerEm = getUnitsPerEm(font);
  const scale = fontSizePx / unitsPerEm;
  const boldStrokeWidth = Math.max(MIN_BOLD_STROKE_PX, fontSizePx * BOLD_STROKE_RATIO);
  let penX = startX;
  let previousGlyph: Glyph | null = null;
  let glyphIndex = 0;

  ctx.save();
  ctx.fillStyle = inkHex;
  ctx.strokeStyle = inkHex;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (const run of runs) {
    for (const char of run.text) {
      const isBold = run.bold;
      const shouldDraw = weightPass === 'all' || (weightPass === 'bold') === isBold;
      const codePoint = char.codePointAt(0) ?? 0;
      const glyph = font.charToGlyph(char);

      if (previousGlyph) {
        penX += safeKerning(font, previousGlyph, glyph) * scale;
      }

      const advanceUnits = glyph.advanceWidth ?? unitsPerEm * 0.5;
      let advance = advanceUnits * scale;
      if (isBold) {
        advance *= BOLD_ADVANCE_MULTIPLIER;
      }

      if (WHITESPACE_PATTERN.test(char)) {
        const spaceRandom = createSeededRandom(`${seedPrefix}:space:${glyphIndex}:${codePoint}`);
        advance *=
          1 + randomRange(spaceRandom, -WORD_SPACING_VARIANCE, WORD_SPACING_VARIANCE) * strength;
      } else {
        const pathRandom = createSeededRandom(`${seedPrefix}:path:${glyphIndex}:${codePoint}`);
        const motionRandom = createSeededRandom(`${seedPrefix}:motion:${glyphIndex}:${codePoint}`);

        const glyphPath = glyph.getPath(0, 0, fontSizePx);
        const perturbedPath = buildPerturbedPath(glyphPath.commands, pathRandom, fontSizePx, strength);

        const jitter = randomRange(motionRandom, -BASELINE_JITTER_PX, BASELINE_JITTER_PX) * strength;
        const rotation =
          randomRange(motionRandom, -GLYPH_ROTATION_DEG, GLYPH_ROTATION_DEG) * DEG_TO_RAD * strength;
        const baselineY = baselineAt(penX);

        if (shouldDraw) {
          ctx.save();
          ctx.globalAlpha = isBold ? BOLD_INK_ALPHA : regularAlpha;
          // Rotate around the glyph's horizontal midpoint so the advance stays put.
          ctx.translate(penX + advance * 0.5, baselineY + jitter);
          ctx.rotate(rotation);
          ctx.translate(-advance * 0.5, 0);
          ctx.fill(perturbedPath);
          if (isBold) {
            ctx.lineWidth = boldStrokeWidth;
            ctx.stroke(perturbedPath);
          }
          ctx.restore();
        }
      }

      penX += advance;
      previousGlyph = glyph;
      glyphIndex += 1;
    }
  }

  ctx.restore();
  return penX;
}

/**
 * Converts opentype path commands into a `Path2D` with seeded jitter.
 *
 * Control handles move by up to 2.5% of the font size and on-curve anchors by
 * up to 1.0%, both scaled by `strength`. The first `M` anchor of every contour
 * keeps a shared "closure offset"; any later on-curve point that lands on that
 * same start point reuses it. That keeps bowls (`o`, `a`, `e`) closed instead
 * of tearing the final anchor away from the start.
 */
function buildPerturbedPath(
  commands: readonly PathCommand[],
  random: SeededRandom,
  fontSizePx: number,
  strength: number,
): Path2D {
  const path = new Path2D();
  const anchorLimit = ANCHOR_PERTURB_RATIO * fontSizePx * strength;
  const controlLimit = CONTROL_PERTURB_RATIO * fontSizePx * strength;

  let contourStartX = 0;
  let contourStartY = 0;
  let closureOffsetX = 0;
  let closureOffsetY = 0;
  let hasContourStart = false;

  const nextAnchorOffset = (): [number, number] => [
    randomRange(random, -anchorLimit, anchorLimit),
    randomRange(random, -anchorLimit, anchorLimit),
  ];

  const nextControlOffset = (): [number, number] => [
    randomRange(random, -controlLimit, controlLimit),
    randomRange(random, -controlLimit, controlLimit),
  ];

  const endpointOffset = (x: number, y: number): [number, number] => {
    if (
      hasContourStart &&
      Math.abs(x - contourStartX) <= CLOSURE_EPSILON_PX &&
      Math.abs(y - contourStartY) <= CLOSURE_EPSILON_PX
    ) {
      return [closureOffsetX, closureOffsetY];
    }
    return nextAnchorOffset();
  };

  for (const command of commands) {
    switch (command.type) {
      case 'M': {
        const [dx, dy] = nextAnchorOffset();
        contourStartX = command.x;
        contourStartY = command.y;
        closureOffsetX = dx;
        closureOffsetY = dy;
        hasContourStart = true;
        path.moveTo(command.x + dx, command.y + dy);
        break;
      }
      case 'L': {
        const [dx, dy] = endpointOffset(command.x, command.y);
        path.lineTo(command.x + dx, command.y + dy);
        break;
      }
      case 'Q': {
        const [controlX, controlY] = nextControlOffset();
        const [dx, dy] = endpointOffset(command.x, command.y);
        path.quadraticCurveTo(
          command.x1 + controlX,
          command.y1 + controlY,
          command.x + dx,
          command.y + dy,
        );
        break;
      }
      case 'C': {
        const [control1X, control1Y] = nextControlOffset();
        const [control2X, control2Y] = nextControlOffset();
        const [dx, dy] = endpointOffset(command.x, command.y);
        path.bezierCurveTo(
          command.x1 + control1X,
          command.y1 + control1Y,
          command.x2 + control2X,
          command.y2 + control2Y,
          command.x + dx,
          command.y + dy,
        );
        break;
      }
      case 'Z': {
        // Closing commands stay untouched; the shared closure offset keeps the
        // start and end anchors aligned.
        path.closePath();
        hasContourStart = false;
        break;
      }
    }
  }

  return path;
}

function safeKerning(font: Font, left: Glyph, right: Glyph): number {
  try {
    const value = font.getKerningValue(left, right);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------------- */
/* Scratch-outs                                                              */
/* ------------------------------------------------------------------------- */

interface ScratchOut {
  typo: string;
  gapWidth: number;
}

/**
 * Decides whether this line gets a typo and only accepts it when the extra
 * typo word plus its trailing space still fits before `rightLimitPx`.
 */
function chooseScratchOut(
  text: string,
  line: PlacedLine,
  font: Font,
  fontSizePx: number,
  frequency: number,
  lineSeed: string,
  rightLimitPx: number,
): ScratchOut | null {
  if (frequency <= 0 || text.length === 0 || !Number.isFinite(rightLimitPx)) {
    return null;
  }

  const random = createSeededRandom(`${lineSeed}:scratch-decision`);
  if (random() >= frequency * SCRATCH_PROBABILITY_SCALE) {
    return null;
  }

  const firstWord = text.match(FIRST_WORD_PATTERN)?.[0] ?? '';
  const typo = buildTypo(firstWord, random);
  if (!typo) {
    return null;
  }

  const typoWidth = measureTextAdvance(typo, font, fontSizePx);
  const gapWidth = measureTextAdvance(' ', font, fontSizePx);
  const fullLineWidth = measureTextAdvance(text, font, fontSizePx);

  // Typo + space are inserted before the real text, so the whole line shifts
  // right by exactly that much.
  if (line.x + fullLineWidth + typoWidth + gapWidth > rightLimitPx) {
    return null;
  }

  return { typo, gapWidth };
}

/**
 * Builds a 3–4 character near-miss from the first word: transpose two
 * adjacent letters, double a letter, or swap a vowel. Returns `null` for very
 * short words or when the mutation would leave the word unchanged.
 */
function buildTypo(word: string, random: SeededRandom): string | null {
  const letters = Array.from(word);
  if (letters.length < 3) {
    return null;
  }

  const baseLength = letters.length >= 4 && random() >= 0.5 ? 4 : 3;
  const mutated = letters.slice(0, baseLength);
  const canDouble = mutated.length === 3;
  const operation = Math.floor(random() * (canDouble ? 3 : 2));

  if (operation === 0) {
    const index = Math.floor(random() * (mutated.length - 1));
    const first = mutated[index] ?? '';
    mutated[index] = mutated[index + 1] ?? first;
    mutated[index + 1] = first;
  } else if (operation === 1 && canDouble) {
    const index = Math.floor(random() * mutated.length);
    const letter = mutated[index] ?? 'e';
    mutated.splice(index, 0, letter);
  } else {
    const vowelIndexes: number[] = [];
    for (let index = 0; index < mutated.length; index += 1) {
      if (VOWELS.includes(mutated[index] ?? '')) {
        vowelIndexes.push(index);
      }
    }

    if (vowelIndexes.length > 0) {
      const index = vowelIndexes[Math.floor(random() * vowelIndexes.length)] ?? 0;
      const original = mutated[index] ?? 'e';
      const pool = original === original.toUpperCase() ? UPPER_VOWELS : LOWER_VOWELS;
      const choices = Array.from(pool).filter((vowel) => vowel !== original);
      mutated[index] = choices[Math.floor(random() * choices.length)] ?? original;
    } else {
      const index = Math.floor(random() * mutated.length);
      const original = mutated[index] ?? 'e';
      mutated[index] = original === original.toUpperCase() ? 'E' : 'e';
    }
  }

  const typo = mutated.join('');
  return typo === word ? null : typo;
}

/** Two crossing, slightly bowed roughjs diagonals through the typo. */
function drawScratchStrokes(
  ctx: Ctx2D,
  x0: number,
  x1: number,
  baselineY: number,
  fontSizePx: number,
  inkHex: string,
  seedText: string,
): void {
  const width = Math.max(2, x1 - x0);
  const top = baselineY - fontSizePx * 0.72;
  const bottom = baselineY - fontSizePx * 0.06;
  const random = createSeededRandom(`${seedText}:strokes`);

  for (let stroke = 0; stroke < 2; stroke += 1) {
    const fromTop = stroke === 0;
    const startY = fromTop ? top : bottom;
    const endY = fromTop ? bottom : top;
    const startInset = randomRange(random, 0, width * 0.06);
    const endInset = randomRange(random, 0, width * 0.08);
    const middleDrift = randomRange(random, -fontSizePx * 0.08, fontSizePx * 0.08);

    const drawable = roughGenerator.curve(
      [
        [x0 + startInset, startY + randomRange(random, -1.2, 1.2)],
        [
          x0 + width * 0.5 + middleDrift,
          (top + bottom) * 0.5 + randomRange(random, -1.5, 1.5),
        ],
        [x1 - endInset, endY + randomRange(random, -1.2, 1.2)],
      ],
      {
        seed: roughSeed(`${seedText}:${stroke}`),
        stroke: inkHex,
        strokeWidth: SCRATCH_STROKE_WIDTH,
        roughness: 1.15,
        bowing: 0.55,
        disableMultiStroke: true,
      },
    );

    strokeRoughPaths(ctx, roughGenerator.toPaths(drawable));
  }
}

/* ------------------------------------------------------------------------- */
/* Roughjs underline                                                         */
/* ------------------------------------------------------------------------- */

function drawRoughUnderline(
  ctx: Ctx2D,
  x0: number,
  x1: number,
  y: number,
  inkHex: string,
  seedText: string,
): void {
  const width = x1 - x0;
  if (width <= 0) {
    return;
  }

  const middle = x0 + width * 0.5;
  const drawable = roughGenerator.curve(
    [
      [x0, y],
      [middle, y + 0.8],
      [x1, y - 0.6],
    ],
    {
      seed: roughSeed(seedText),
      stroke: inkHex,
      strokeWidth: UNDERLINE_STROKE_WIDTH,
      roughness: 1.05,
      bowing: 0.85,
      disableMultiStroke: false,
    },
  );

  strokeRoughPaths(ctx, roughGenerator.toPaths(drawable));
}

interface RoughPathInfo {
  d: string;
  stroke: string;
  strokeWidth: number;
  fill?: string;
}

function strokeRoughPaths(ctx: Ctx2D, paths: readonly RoughPathInfo[]): void {
  ctx.save();
  for (const info of paths) {
    const path = new Path2D(info.d);
    if (info.fill) {
      ctx.fillStyle = info.fill;
      ctx.fill(path);
    }
    if (info.stroke) {
      ctx.strokeStyle = info.stroke;
      ctx.lineWidth = Math.max(0.5, info.strokeWidth);
      ctx.stroke(path);
    }
  }
  ctx.restore();
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

function sanitizeFontSize(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 16;
}

function sanitizeUnit(value: number): number {
  return Number.isFinite(value) ? clamp(value, 0, 1) : 0;
}

function getUnitsPerEm(font: Font): number {
  return Number.isFinite(font.unitsPerEm) && font.unitsPerEm > 0 ? font.unitsPerEm : 1000;
}

function roughSeed(seedText: string): number {
  // roughjs treats a falsy seed as "pick a random one", so keep it >= 1.
  return (hashString(seedText) % 2147483647) + 1;
}
