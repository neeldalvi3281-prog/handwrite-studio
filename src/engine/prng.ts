import { createNoise2D, type NoiseFunction2D } from 'simplex-noise';

/**
 * Deterministic pseudo-random number generation.
 *
 * Guardrail: nothing in the rendering pipeline may call `Math.random()`. All
 * procedural paper grain, glyph jitter and camera variance is derived from a
 * seed through this module.
 */

export type SeededRandom = () => number;

/** FNV-1a 32-bit hash. Stable across engines, returns an unsigned integer. */
export function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: tiny, fast, fully deterministic 32-bit PRNG. */
export function mulberry32(seed: number): SeededRandom {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Accepts either a numeric seed or a human-readable seed string. */
export function createSeededRandom(seed: number | string): SeededRandom {
  return mulberry32(typeof seed === 'string' ? hashString(seed) : seed);
}

/** Uniform value in [min, max). */
export function randomRange(random: SeededRandom, min: number, max: number): number {
  return min + random() * (max - min);
}

const noise2DCache = new Map<number, NoiseFunction2D>();

/**
 * Deterministic 2D Simplex noise in [-1, 1], seeded through Mulberry32.
 *
 * The generator is cached per seed because building the permutation table is
 * the expensive part; sampling itself is cheap enough for per-glyph and
 * per-pixel use. Used for low-frequency baseline drift and the tileable
 * ballpoint dry-skip mask.
 */
export function seededNoise2D(seed: number, x: number, y: number): number {
  const normalizedSeed = seed >>> 0;
  let generator = noise2DCache.get(normalizedSeed);
  if (!generator) {
    generator = createNoise2D(mulberry32(normalizedSeed));
    noise2DCache.set(normalizedSeed, generator);
  }
  return generator(x, y);
}
