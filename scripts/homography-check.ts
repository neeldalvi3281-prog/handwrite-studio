import {
  solveHomography,
  projectPoint,
  estimateFlatDimensions,
} from '../src/engine/homography.ts';
import type { PageCornerQuad } from '../src/types.ts';

const src: PageCornerQuad = {
  topLeft: { x: 0, y: 0 },
  topRight: { x: 100, y: 0 },
  bottomRight: { x: 100, y: 200 },
  bottomLeft: { x: 0, y: 200 },
};
const dst: PageCornerQuad = {
  topLeft: { x: 40, y: 30 },
  topRight: { x: 520, y: 70 },
  bottomRight: { x: 480, y: 760 },
  bottomLeft: { x: 20, y: 700 },
};

const h = solveHomography(src, dst);
const pairs: Array<[keyof PageCornerQuad, number, number]> = [
  ['topLeft', 0, 0],
  ['topRight', 100, 0],
  ['bottomRight', 100, 200],
  ['bottomLeft', 0, 200],
];
let maxError = 0;
for (const [key, x, y] of pairs) {
  const p = projectPoint(h, x, y);
  const target = dst[key];
  maxError = Math.max(maxError, Math.hypot(p.x - target.x, p.y - target.y));
}
if (maxError > 1e-6) {
  throw new Error(`homography round-trip error ${maxError}`);
}

const dims = estimateFlatDimensions(dst, 2200);
if (!(dims.width > 0 && dims.height > 0 && dims.width <= 2200 && dims.height <= 2200)) {
  throw new Error(`bad flat dims ${JSON.stringify(dims)}`);
}

let threw = false;
try {
  solveHomography(
    { topLeft: { x: 0, y: 0 }, topRight: { x: 0, y: 0 }, bottomRight: { x: 0, y: 0 }, bottomLeft: { x: 0, y: 0 } },
    dst,
  );
} catch {
  threw = true;
}
if (!threw) {
  throw new Error('degenerate quad did not throw');
}

console.log(`homography checks passed (maxError=${maxError.toExponential(2)}, flat=${dims.width}x${dims.height})`);
