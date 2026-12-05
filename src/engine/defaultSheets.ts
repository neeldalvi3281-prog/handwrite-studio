import type { PageCalibration, SavedSheetTemplate } from '../types';
import { canvasToJpegBlob, clamp, createCanvas } from './canvas';
import { createSeededRandom } from './prng';

/**
 * Built-in procedural sheets (FR-1.1).
 *
 * Every sheet is painted from scratch with Canvas 2D at 1240 x 1754 px. There
 * are no static image assets: the A4 JPEG is generated once on first launch and
 * seeded into IndexedDB. The calibration metrics below are the exact geometry
 * used to paint the page, so the overlay and the printed rules can never drift
 * apart.
 */

export const PAGE_WIDTH = 1240;
export const PAGE_HEIGHT = 1754;
export const SHEET_JPEG_QUALITY = 0.92;

export const BUILT_IN_TEMPLATE_IDS = [
  'sheet_classic_college',
  'sheet_a4_assignment',
  'sheet_lab_practical',
] as const;

export type BuiltInTemplateId = (typeof BUILT_IN_TEMPLATE_IDS)[number];

const SHEET_NAMES: Record<BuiltInTemplateId, string> = {
  sheet_classic_college: 'Classic College Ruled Sheet',
  sheet_a4_assignment: 'A4 Assignment Sheet',
  sheet_lab_practical: 'Blank Practical / Lab Sheet',
};

const HEADER_INK = 'rgba(108, 118, 132, 0.62)';
const LABEL_FONT = '600 21px "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const HIDDEN_CANVAS_BACKGROUND = '#ffffff';

export function isBuiltInTemplateId(value: string): value is BuiltInTemplateId {
  return (BUILT_IN_TEMPLATE_IDS as readonly string[]).includes(value);
}

/** Fresh copy of the factory calibration so callers can never mutate the source. */
export function getFactoryCalibration(id: string): PageCalibration | null {
  if (!isBuiltInTemplateId(id)) {
    return null;
  }
  return factoryCalibration(id);
}

function factoryCalibration(id: BuiltInTemplateId): PageCalibration {
  switch (id) {
    case 'sheet_classic_college':
      return {
        id,
        name: SHEET_NAMES[id],
        imageWidth: PAGE_WIDTH,
        imageHeight: PAGE_HEIGHT,
        topOffsetPx: 260,
        lineHeightPx: 44,
        lineCount: 33,
        marginXPx: 145,
        rightPaddingPx: 80,
        headerZoneBottomPx: 260,
      };
    case 'sheet_a4_assignment':
      return {
        id,
        name: SHEET_NAMES[id],
        imageWidth: PAGE_WIDTH,
        imageHeight: PAGE_HEIGHT,
        topOffsetPx: 250,
        lineHeightPx: 46,
        lineCount: 32,
        marginXPx: 135,
        rightPaddingPx: 80,
        headerZoneBottomPx: 250,
      };
    case 'sheet_lab_practical':
      return {
        id,
        name: SHEET_NAMES[id],
        imageWidth: PAGE_WIDTH,
        imageHeight: PAGE_HEIGHT,
        topOffsetPx: 240,
        lineHeightPx: 48,
        lineCount: 31,
        marginXPx: 149,
        rightPaddingPx: 72,
        headerZoneBottomPx: 240,
      };
  }
}

/* ------------------------------------------------------------------------- */
/* Painting primitives                                                       */
/* ------------------------------------------------------------------------- */

function paintPaper(
  ctx: CanvasRenderingContext2D,
  base: readonly [number, number, number],
  amplitude: number,
  seed: string,
): void {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = `rgb(${base[0]}, ${base[1]}, ${base[2]})`;
  ctx.fillRect(0, 0, width, height);

  const image = ctx.createImageData(width, height);
  const data = image.data;
  const random = createSeededRandom(`${seed}:grain`);
  for (let index = 0; index < data.length; index += 4) {
    // Slightly warm, correlated grain: one sample shared by all channels.
    const fine = (random() - 0.5) * 2 * amplitude;
    data[index] = base[0] + fine;
    data[index + 1] = base[1] + fine * 0.97;
    data[index + 2] = base[2] + fine * 0.92;
    data[index + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
}

function paintMottle(ctx: CanvasRenderingContext2D, seed: string): void {
  const { width, height } = ctx.canvas;
  const random = createSeededRandom(`${seed}:mottle`);
  ctx.save();
  for (let index = 0; index < 6; index += 1) {
    const x = random() * width;
    const y = random() * height;
    const radius = 220 + random() * 620;
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    const light = random() > 0.5;
    gradient.addColorStop(
      0,
      light ? 'rgba(255, 255, 255, 0.026)' : 'rgba(112, 92, 62, 0.024)',
    );
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

function paintAmbientLight(ctx: CanvasRenderingContext2D): void {
  const { width, height } = ctx.canvas;
  const light = ctx.createRadialGradient(
    width * 0.1,
    height * 0.02,
    width * 0.04,
    width * 0.3,
    height * 0.2,
    height * 1.05,
  );
  light.addColorStop(0, 'rgba(255, 251, 238, 0.17)');
  light.addColorStop(0.5, 'rgba(255, 255, 255, 0.035)');
  light.addColorStop(1, 'rgba(44, 35, 26, 0.075)');
  ctx.save();
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

interface HorizontalRuleOptions {
  startY: number;
  spacing: number;
  count: number;
  x0: number;
  x1: number;
  color: string;
  alpha: number;
  thickness?: number;
  alphaJitter?: number;
  seed: string;
}

function paintHorizontalRules(
  ctx: CanvasRenderingContext2D,
  options: HorizontalRuleOptions,
): void {
  const random = createSeededRandom(options.seed);
  ctx.save();
  ctx.fillStyle = options.color;
  for (let index = 0; index < options.count; index += 1) {
    const y = Math.round(options.startY + index * options.spacing);
    const jitter = 1 + (random() - 0.5) * (options.alphaJitter ?? 0.08);
    ctx.globalAlpha = clamp(options.alpha * jitter, 0, 1);
    ctx.fillRect(options.x0, y, options.x1 - options.x0, options.thickness ?? 1);
  }
  ctx.restore();
}

function paintVerticalRule(
  ctx: CanvasRenderingContext2D,
  x: number,
  y0: number,
  y1: number,
  color: string,
  alpha: number,
  thickness: number,
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.fillRect(Math.round(x), y0, thickness, y1 - y0);
  ctx.restore();
}

function paintHeaderField(
  ctx: CanvasRenderingContext2D,
  label: string,
  x: number,
  baselineY: number,
  endX: number,
  color = HEADER_INK,
): void {
  ctx.save();
  ctx.font = LABEL_FONT;
  ctx.fillStyle = color;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(label, x, baselineY);
  const textWidth = ctx.measureText(label).width;
  const underlineStart = Math.min(endX, x + textWidth + 14);
  ctx.globalAlpha = 0.5;
  ctx.fillRect(underlineStart, baselineY + 10, Math.max(0, endX - underlineStart), 1);
  ctx.restore();
}

/* ------------------------------------------------------------------------- */
/* Sheet painters                                                            */
/* ------------------------------------------------------------------------- */

function paintClassicCollege(ctx: CanvasRenderingContext2D): void {
  paintPaper(ctx, [252, 247, 235], 3.2, 'classic');
  paintMottle(ctx, 'classic');
  paintAmbientLight(ctx);

  // Horizontal ruling: exactly 33 writable lines starting at y = 260.
  paintHorizontalRules(ctx, {
    startY: 260,
    spacing: 44,
    count: 33,
    x0: 0,
    x1: PAGE_WIDTH - 44,
    color: '#9cbddd',
    alpha: 0.72,
    thickness: 1,
    alphaJitter: 0.1,
    seed: 'classic:rules',
  });

  // Double crimson margin at x = 145.
  paintVerticalRule(ctx, 145, 92, 1702, '#b03a3a', 0.72, 2);
  paintVerticalRule(ctx, 151, 92, 1702, '#b03a3a', 0.5, 1);

  // Printed header block, entirely above the first ruled line (y = 260).
  paintHeaderField(ctx, 'Name:', 145, 128, 470);
  paintHeaderField(ctx, 'Roll No:', 560, 128, 862);
  paintHeaderField(ctx, 'Date:', 930, 128, 1140);
  paintHeaderField(ctx, 'Subject:', 145, 198, 714);
}

function paintA4Assignment(ctx: CanvasRenderingContext2D): void {
  paintPaper(ctx, [247, 249, 252], 2.2, 'a4');
  paintMottle(ctx, 'a4');
  paintAmbientLight(ctx);

  paintHorizontalRules(ctx, {
    startY: 250,
    spacing: 46,
    count: 32,
    x0: 0,
    x1: PAGE_WIDTH - 44,
    color: '#aab1bd',
    alpha: 0.62,
    thickness: 1,
    alphaJitter: 0.08,
    seed: 'a4:rules',
  });

  paintVerticalRule(ctx, 135, 70, 1690, '#b4463f', 0.62, 1);

  // Top-right date / page box.
  ctx.save();
  ctx.strokeStyle = 'rgba(118, 130, 148, 0.6)';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(930.5, 72.5, 220, 104);
  ctx.beginPath();
  ctx.moveTo(931, 124.5);
  ctx.lineTo(1150, 124.5);
  ctx.stroke();

  ctx.fillStyle = 'rgba(104, 116, 133, 0.68)';
  ctx.font = '600 17px "Segoe UI", "Helvetica Neue", Arial, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('Date:', 948, 103);
  ctx.fillText('Page:', 948, 157);

  ctx.globalAlpha = 0.45;
  ctx.fillRect(998, 108, 136, 1);
  ctx.fillRect(998, 162, 136, 1);
  ctx.restore();
}

function paintLabPractical(ctx: CanvasRenderingContext2D): void {
  paintPaper(ctx, [253, 249, 240], 2.8, 'lab');
  paintMottle(ctx, 'lab');

  // A few deterministic paper fibres to make the cream stock feel physical.
  const random = createSeededRandom('lab:fibres');
  ctx.save();
  ctx.strokeStyle = 'rgba(162, 141, 100, 0.05)';
  ctx.lineWidth = 1;
  for (let index = 0; index < 150; index += 1) {
    const x = random() * PAGE_WIDTH;
    const y = random() * PAGE_HEIGHT;
    const length = 6 + random() * 34;
    const angle = (random() - 0.5) * 0.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(angle) * length, y + Math.sin(angle) * length);
    ctx.stroke();
  }
  ctx.restore();

  paintAmbientLight(ctx);

  // Crimson frame.
  ctx.save();
  ctx.strokeStyle = 'rgba(178, 58, 58, 0.5)';
  ctx.lineWidth = 2;
  ctx.strokeRect(48.5, 48.5, PAGE_WIDTH - 97, PAGE_HEIGHT - 97);
  ctx.strokeStyle = 'rgba(178, 58, 58, 0.18)';
  ctx.lineWidth = 1;
  ctx.strokeRect(53.5, 53.5, PAGE_WIDTH - 107, PAGE_HEIGHT - 107);
  ctx.restore();

  // Faint square grid inside the frame, 48 px pitch.
  paintHorizontalRules(ctx, {
    startY: 240,
    spacing: 48,
    count: 31,
    x0: 56,
    x1: PAGE_WIDTH - 56,
    color: '#96a6ba',
    alpha: 0.24,
    thickness: 1,
    alphaJitter: 0.12,
    seed: 'lab:rows',
  });

  ctx.save();
  ctx.fillStyle = '#96a6ba';
  ctx.globalAlpha = 0.07;
  for (let x = 56; x <= PAGE_WIDTH - 56; x += 48) {
    ctx.fillRect(x, 240, 1, 1680 - 240);
  }
  ctx.restore();
}

/* ------------------------------------------------------------------------- */
/* Factory                                                                   */
/* ------------------------------------------------------------------------- */

function renderSheet(id: BuiltInTemplateId): HTMLCanvasElement {
  const { canvas, ctx } = createCanvas(PAGE_WIDTH, PAGE_HEIGHT);
  ctx.fillStyle = HIDDEN_CANVAS_BACKGROUND;
  ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);

  switch (id) {
    case 'sheet_classic_college':
      paintClassicCollege(ctx);
      break;
    case 'sheet_a4_assignment':
      paintA4Assignment(ctx);
      break;
    case 'sheet_lab_practical':
      paintLabPractical(ctx);
      break;
  }
  return canvas;
}

/**
 * Paints and encodes the requested built-in sheets. `ids` defaults to all three,
 * so first launch produces the complete starter library in one pass.
 */
export async function buildDefaultSheetTemplates(
  ids: readonly BuiltInTemplateId[] = BUILT_IN_TEMPLATE_IDS,
): Promise<SavedSheetTemplate[]> {
  const templates: SavedSheetTemplate[] = [];
  for (const id of ids) {
    const canvas = renderSheet(id);
    const imageBlob = await canvasToJpegBlob(canvas, SHEET_JPEG_QUALITY);
    templates.push({
      calibration: factoryCalibration(id),
      imageBlob,
      isBuiltIn: true,
    });
    // Drop the large backing store before painting the next page.
    canvas.width = 1;
    canvas.height = 1;
  }
  return templates;
}
