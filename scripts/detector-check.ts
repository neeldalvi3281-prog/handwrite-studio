/**
 * Synthetic-pixel checks for the pure-TypeScript sheet detector.
 *
 * Run with: npm run test:detector
 *
 * The analyser is fed hand-built RGBA frames (no DOM, no browser) so ruled,
 * marginless and completely blank sheets can be verified deterministically.
 */

import { analyzeFrame, type DetectorFrame } from '../src/engine/calibration.ts';

const WIDTH = 424;
const HEIGHT = 600;

interface RuledLines {
  start: number;
  spacing: number;
  count: number;
  color: [number, number, number];
}

interface SheetOptions {
  base: [number, number, number];
  lines?: RuledLines;
  margin?: { x: number; color: [number, number, number] };
  gradient?: number;
  noise?: number;
  seed?: number;
}

function makeFrame(options: SheetOptions): DetectorFrame {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  let state = (options.seed ?? 1) >>> 0;
  const random = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const [baseRed, baseGreen, baseBlue] = options.base;
  const noise = options.noise ?? 2.5;
  const gradient = options.gradient ?? 0;

  for (let y = 0; y < HEIGHT; y += 1) {
    const shade = gradient * (y / HEIGHT);
    for (let x = 0; x < WIDTH; x += 1) {
      const index = (y * WIDTH + x) * 4;
      const fine = (random() - 0.5) * 2 * noise;
      data[index] = baseRed + fine - shade;
      data[index + 1] = baseGreen + fine - shade;
      data[index + 2] = baseBlue + fine - shade;
      data[index + 3] = 255;
    }
  }

  if (options.lines) {
    const { start, spacing, count, color } = options.lines;
    for (let line = 0; line < count; line += 1) {
      const y = Math.round(start + line * spacing);
      if (y < 0 || y >= HEIGHT) {
        continue;
      }
      for (let x = 0; x < WIDTH; x += 1) {
        const index = (y * WIDTH + x) * 4;
        data[index] = color[0];
        data[index + 1] = color[1];
        data[index + 2] = color[2];
      }
    }
  }

  if (options.margin) {
    const { x, color } = options.margin;
    for (let y = 16; y < HEIGHT - 16; y += 1) {
      for (let offset = 0; offset < 2; offset += 1) {
        const column = x + offset;
        if (column < 0 || column >= WIDTH) {
          continue;
        }
        const index = (y * WIDTH + column) * 4;
        data[index] = color[0];
        data[index + 1] = color[1];
        data[index + 2] = color[2];
      }
    }
  }

  return { width: WIDTH, height: HEIGHT, data };
}

let checks = 0;

function expect(condition: boolean, message: string): void {
  checks += 1;
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }
}

function expectNear(actual: number, expected: number, tolerance: number, label: string): void {
  checks += 1;
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
    throw new Error(
      `FAILED: ${label} — expected ${expected} ± ${tolerance}, received ${actual.toFixed(2)}`,
    );
  }
}

function report(name: string, frame: DetectorFrame): void {
  const analysis = analyzeFrame(frame);
  const marginState = analysis.margin.found ? `found @ ${analysis.margin.x.toFixed(1)}` : 'fallback';
  console.log(
    `  ${name.padEnd(11)} spacing=${analysis.lines.spacing.toFixed(2)} ` +
      `top=${analysis.lines.top.toFixed(1)} lines=${analysis.lines.count} ` +
      `margin=${marginState} confidence=${analysis.lines.confidence.toFixed(2)}`,
  );
}

console.log('Synthetic detector checks');

// 1. A normal ruled sheet with a crimson margin.
const ruledFrame = makeFrame({
  base: [247, 247, 245],
  lines: { start: 90, spacing: 15, count: 34, color: [168, 178, 196] },
  margin: { x: 64, color: [186, 64, 72] },
  gradient: 6,
  noise: 2.2,
  seed: 42,
});
report('ruled', ruledFrame);
const ruled = analyzeFrame(ruledFrame);
expectNear(ruled.lines.spacing, 15, 0.6, 'ruled spacing');
expectNear(ruled.lines.top, 90, 2, 'ruled top offset');
expect(!ruled.lines.usedFallback, 'ruled sheet must not use geometry fallback');
expect(ruled.lines.count >= 30, `ruled sheet must report most lines (got ${ruled.lines.count})`);
expect(ruled.margin.found, 'crimson margin must be detected');
expectNear(ruled.margin.x, 64, 1.5, 'margin x');

// 2. Same ruling, but no margin: must fall back to 12% of the page width.
const marginlessFrame = makeFrame({
  base: [252, 248, 238],
  lines: { start: 120, spacing: 18, count: 26, color: [172, 180, 190] },
  gradient: 3,
  noise: 2.4,
  seed: 7,
});
report('marginless', marginlessFrame);
const marginless = analyzeFrame(marginlessFrame);
expectNear(marginless.lines.spacing, 18, 0.7, 'marginless spacing');
expectNear(marginless.lines.top, 120, 2, 'marginless top offset');
expect(!marginless.margin.found, 'unruled margin must not be reported as found');
expectNear(marginless.margin.x, Math.round(WIDTH * 0.12), 1, 'margin fallback is 12% width');

// 3. A completely blank sheet: no lines, no margin, only paper and lighting.
const blankFrame = makeFrame({
  base: [250, 250, 248],
  gradient: 10,
  noise: 3.2,
  seed: 99,
});
report('blank', blankFrame);
const blank = analyzeFrame(blankFrame);
expect(blank.lines.usedFallback, 'blank sheet must use the geometry fallback');
expect(blank.lines.spacing >= 9, 'fallback spacing must be positive');
expect(blank.lines.count >= 1, 'fallback must still produce writable lines');
expect(!blank.margin.found, 'blank sheet must use the margin fallback');

// 4. A weak, low-contrast ruling should still be found instead of panicking.
const faintFrame = makeFrame({
  base: [251, 251, 249],
  lines: { start: 100, spacing: 14, count: 35, color: [226, 228, 232] },
  gradient: 8,
  noise: 1.2,
  seed: 2024,
});
report('low-contrast', faintFrame);
const faint = analyzeFrame(faintFrame);
expect(faint.lines.count >= 20, 'faint rules must still yield a usable line count');
expect(faint.margin.found === false, 'no margin exists on the faint sheet');

console.log(`All ${checks} detector assertions passed.`);
