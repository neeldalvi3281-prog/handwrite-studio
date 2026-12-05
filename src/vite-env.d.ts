/// <reference types="vite/client" />

/**
 * imagetracerjs ships no type declarations. Minimal typed ambient declaration
 * (no `any`): the module exports a singleton ImageTracer instance.
 */
declare module 'imagetracerjs' {
  export interface ImageTracerOptions {
    numberofcolors?: number;
    colorsampling?: number;
    blurradius?: number;
    ltres?: number;
    qtres?: number;
    pathomit?: number;
    rightangleenhance?: boolean;
    roundcoords?: number;
    colorquantcycles?: number;
    mincolorratio?: number;
    blurdelta?: number;
    strokewidth?: number;
    linefilter?: boolean;
    scale?: number;
    layering?: number;
    pal?: Array<{ r: number; g: number; b: number; a: number }>;
  }

  export interface TracedData {
    width: number;
    height: number;
    layers: unknown[];
  }

  export interface ImageTracer {
    imagedataToSVG(imageData: ImageData, options?: ImageTracerOptions): string;
    imagedataToTracedata(imageData: ImageData, options?: ImageTracerOptions): TracedData;
    getsvgstring(tracedata: TracedData, options?: ImageTracerOptions): string;
  }

  const ImageTracer: ImageTracer;
  export default ImageTracer;
}

/**
 * Tauri 2 plugins are only installed when building the desktop shell; these
 * ambient signatures keep the web build type-safe without shipping them.
 */
declare module '@tauri-apps/plugin-dialog' {
  export interface SaveDialogOptions {
    title?: string;
    defaultPath?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }
  export function save(options?: SaveDialogOptions): Promise<string | null>;
}

declare module '@tauri-apps/plugin-fs' {
  export function writeFile(path: string, data: Uint8Array): Promise<void>;
}
