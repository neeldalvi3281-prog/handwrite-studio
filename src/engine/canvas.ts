/** Small Canvas 2D helpers shared by the sheet factory, scanner and UI. */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function roundTo(value: number, decimals = 0): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export interface CanvasSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

export function createCanvas(
  width: number,
  height: number,
  options: { alpha?: boolean } = {},
): CanvasSurface {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d', { alpha: options.alpha ?? false });
  if (!ctx) {
    throw new Error('Canvas 2D is not available in this browser.');
  }
  return { canvas, ctx };
}

export function canvasToJpegBlob(canvas: HTMLCanvasElement, quality = 0.92): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('The browser could not encode the sheet as a JPEG.'));
        }
      },
      'image/jpeg',
      quality,
    );
  });
}

/** Returns the source unchanged when it already fits within `maxSide`. */
export function scaleCanvasToMax(
  source: HTMLCanvasElement,
  maxSide: number,
  background = '#ffffff',
): HTMLCanvasElement {
  const largest = Math.max(source.width, source.height);
  if (largest <= maxSide) {
    return source;
  }
  const scale = maxSide / largest;
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const { canvas, ctx } = createCanvas(width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

/** Contain-fit rectangle, returned in CSS pixels. */
export function containRect(
  contentWidth: number,
  contentHeight: number,
  boxWidth: number,
  boxHeight: number,
): { x: number; y: number; width: number; height: number; scale: number } {
  const scale = Math.min(boxWidth / contentWidth, boxHeight / contentHeight);
  const width = contentWidth * scale;
  const height = contentHeight * scale;
  return {
    x: (boxWidth - width) / 2,
    y: (boxHeight - height) / 2,
    width,
    height,
    scale,
  };
}
