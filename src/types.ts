/**
 * Core data contracts — mirrors Section 5 of PRD.md exactly.
 *
 * These interfaces are the persisted shape for IndexedDB and the public API
 * between the sheet engine, calibration UI and (from Milestone 2) the renderer.
 */

/** How an uploaded sheet photo is rendered. */
export type SheetRenderMode = 'overlay' | 'crop';

/** One page-border corner in original-photo pixel coordinates. */
export interface PageCornerPoint {
  x: number;
  y: number;
}

/** The four page-border corners in original-photo pixel coordinates. */
export interface PageCornerQuad {
  topLeft: PageCornerPoint;
  topRight: PageCornerPoint;
  bottomRight: PageCornerPoint;
  bottomLeft: PageCornerPoint;
}

export interface PageCalibration {
  id: string;
  name: string;
  imageWidth: number;
  imageHeight: number;
  topOffsetPx: number; // Y coordinate of first writable ruled line
  lineHeightPx: number; // Average pixel spacing between ruled lines
  lineCount: number; // Total writable lines per page
  marginXPx: number; // Vertical margin X coordinate
  rightPaddingPx: number; // Distance from right edge where wrapping stops
  headerZoneBottomPx: number; // Y boundary above which text will not auto-flow
  /** 'overlay' keeps the original photo; 'crop' flattens. Defaults to 'crop'. */
  renderMode?: SheetRenderMode;
  /** 4 page-border corners in original photo coords (overlay mode). */
  pageQuad?: PageCornerQuad;
  /** Flat coordinate space dimensions used for overlay geometry. */
  flatWidth?: number;
  flatHeight?: number;
}

export interface SavedSheetTemplate {
  calibration: PageCalibration;
  imageBlob: Blob;
  isBuiltIn?: boolean;
  /** Multi-page uploads; page i maps to pages[i % pages.length]. */
  pages?: Array<{ imageBlob: Blob; calibration: PageCalibration }>;
}

export interface RealismConfig {
  seed: number; // Deterministic PRNG seed for entire document
  penType: 'ballpoint' | 'gel';
  primaryInkHex: string; // Default '#1a367c'
  headingInkHex: string; // Default '#1d1e22'
  fontScale: number; // Default 1.0 (0.75 - 1.35)
  glyphPerturbStrength: number; // 0.0 - 1.0
  baselineDrift: number; // 0.0 - 1.0
  scratchOutFrequency: number; // 0.0 - 1.0
  cameraVariance: number; // 0.0 (flat/print) - 1.0 (phone-scan tilt/zoom)
  scannerLutPreset: 'none' | 'natural' | 'camscanner_crisp';
  jpegQuality: number; // Default 0.82
}

export type DocumentBlock =
  | {
      type: 'heading';
      level: 1 | 2;
      marginTag?: string;
      text: string;
      runs?: StyledRun[];
      underline: boolean;
    }
  | {
      type: 'paragraph';
      marginTag?: string;
      text: string;
      runs?: StyledRun[];
      indentLevel: number;
    };

/** Convenience alias; identical to the persisted `SavedSheetTemplate` shape. */
export type SheetTemplate = SavedSheetTemplate;

/** Inline emphasis span: `bold` text is rendered with heavier pen pressure. */
export interface StyledRun {
  text: string;
  bold: boolean;
}

/** One writable line after Markdown parsing, wrapping and pagination. */
export interface PlacedLine {
  pageIndex: number;
  lineIndex: number;
  x: number;
  y: number;
  marginTag?: string;
  marginTagX?: number;
  text: string;
  runs?: StyledRun[];
  fontSizePx: number;
  inkHex: string;
  underline: boolean;
  indentLevel: number;
  seedOffset: number;
}

export type FontCategory = 'neat' | 'cursive' | 'print';

/** One curated, lazily-downloaded handwriting font. */
export interface FontCatalogEntry {
  id: string;
  name: string;
  category: FontCategory;
  url: string;
  cssFamily: string;
  isDefault?: boolean;
}

/** All writable lines belonging to one rendered page. */
export interface PageLayout {
  pageIndex: number;
  lines: PlacedLine[];
}

/** A locally stored handwriting font (built-in Kalam or a user upload). */
export interface SavedFontProfile {
  id: string;
  name: string;
  fontBuffer: ArrayBuffer;
  isBuiltIn?: boolean;
}

/** Editor state persisted between sessions. */
export interface DraftState {
  text: string;
  activeSheetId: string;
  activeFontId: string;
  realism: RealismConfig;
}

/** PRD §5 defaults for the realism controls. */
export const DEFAULT_REALISM_CONFIG: RealismConfig = {
  seed: 4219,
  penType: 'ballpoint',
  primaryInkHex: '#1a367c',
  headingInkHex: '#1d1e22',
  fontScale: 1.0,
  glyphPerturbStrength: 0.5,
  baselineDrift: 0.4,
  scratchOutFrequency: 0.2,
  cameraVariance: 0.5,
  scannerLutPreset: 'none',
  jpegQuality: 0.82,
};
