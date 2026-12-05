import { layoutText } from 'canvas-txt';
import { lexer } from 'marked';
import type { Token, Tokens } from 'marked';
import type { Font } from 'opentype.js';
import type {
  DocumentBlock,
  PageCalibration,
  PageLayout,
  PlacedLine,
  RealismConfig,
} from '../types';
import { hashString } from './prng';

/**
 * Markdown -> handwritten line layout.
 *
 * `parseDocument` turns the editor text into a small, renderer-friendly block
 * list. `layoutDocument` wraps every block with opentype.js advance widths,
 * caches the wrapped lines per paragraph/style/font so an edit only re-wraps
 * the changed paragraph, and then paginates the lines onto ruled sheet slots.
 *
 * canvas-txt is the genuine fallback wrapping path for fonts whose advance
 * metrics are missing or invalid (for example a freshly loaded custom face).
 */

export interface LayoutDocumentInput {
  text: string;
  calibration: PageCalibration;
  realism: RealismConfig;
  font: Font;
}

/* ------------------------------------------------------------------------- */
/* Markdown parsing                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Leading college margin marker. Kept verbatim from the specification: it is
 * case-sensitive and only matches when the marker is followed by whitespace.
 */
const MARGIN_TAG_PATTERN =
  /^(Q\.?\s*\d+[\.\):]?|Ans\.?:?|Sol\.?:?|\d+[\.\)]|\([a-zA-Z0-9]+\))\s+/;

const MAX_INDENT_LEVEL = 3;
const BULLET_MARGIN_TAG = '•';

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function readTokenText(token: Token): string {
  const value = (token as Tokens.Generic).text;
  return typeof value === 'string' ? value : '';
}

function isHeadingToken(token: Token): token is Tokens.Heading {
  return token.type === 'heading';
}

function isParagraphToken(token: Token): token is Tokens.Paragraph {
  return token.type === 'paragraph';
}

function isListToken(token: Token): token is Tokens.List {
  return token.type === 'list';
}

function isBlockquoteToken(token: Token): token is Tokens.Blockquote {
  return token.type === 'blockquote';
}

/** Flattens inline Markdown tokens to their visible text. */
function inlineTokenText(token: Token): string {
  switch (token.type) {
    case 'text': {
      const nested = token.tokens;
      if (nested && nested.length > 0) {
        return flattenTokens(nested);
      }
      return readTokenText(token);
    }
    case 'strong':
    case 'em':
    case 'del':
    case 'link':
    case 'image': {
      const nested = (token as Tokens.Generic).tokens;
      if (Array.isArray(nested) && nested.length > 0) {
        return flattenTokens(nested as Token[]);
      }
      return readTokenText(token);
    }
    case 'codespan':
    case 'escape':
      return readTokenText(token);
    case 'br':
      return ' ';
    case 'html':
      return readTokenText(token).replace(/<[^>]*>/gu, '');
    default:
      return '';
  }
}

function flattenTokens(tokens: readonly Token[] | undefined): string {
  if (!tokens || tokens.length === 0) {
    return '';
  }
  let result = '';
  for (const token of tokens) {
    result += inlineTokenText(token);
  }
  return result;
}

/**
 * Text of one list item, excluding any nested list (which is emitted as its own
 * indented paragraphs by `emitList`).
 */
function listItemContent(item: Tokens.ListItem): string {
  const parts: string[] = [];
  for (const token of item.tokens) {
    switch (token.type) {
      case 'list':
      case 'space':
      case 'checkbox':
        break;
      case 'paragraph':
      case 'text': {
        const nested = flattenTokens(token.tokens);
        parts.push(nested || readTokenText(token));
        break;
      }
      case 'blockquote':
        parts.push(flattenTokens(token.tokens));
        break;
      default:
        parts.push(inlineTokenText(token));
        break;
    }
  }
  return parts.join(' ');
}

function emitList(
  list: Tokens.List,
  blocks: DocumentBlock[],
  depth: number,
): void {
  const indentLevel = Math.min(depth, MAX_INDENT_LEVEL);
  const start =
    typeof list.start === 'number' && Number.isFinite(list.start)
      ? list.start
      : 1;

  list.items.forEach((item, index) => {
    const text = normalizeWhitespace(listItemContent(item));
    if (text.length > 0) {
      const marginTag = list.ordered
        ? `${start + index}.`
        : BULLET_MARGIN_TAG;
      blocks.push({
        type: 'paragraph',
        text,
        indentLevel,
        marginTag,
      });
    }

    for (const child of item.tokens) {
      if (isListToken(child)) {
        emitList(child, blocks, depth + 1);
      }
    }
  });
}

/** Splits an optional leading `Q.1` / `Ans:` / `(a)` prefix off a block. */
function extractMarginTag(text: string): { text: string; marginTag?: string } {
  const match = MARGIN_TAG_PATTERN.exec(text);
  if (!match) {
    return { text };
  }
  const marginTag = match[1].trim();
  const remaining = text.slice(match[0].length).trim();
  if (remaining.length === 0) {
    return { text: '', marginTag };
  }
  return { text: remaining, marginTag };
}

function collectBlocks(
  tokens: readonly Token[],
  blocks: DocumentBlock[],
): void {
  for (const token of tokens) {
    if (isHeadingToken(token)) {
      const raw = normalizeWhitespace(
        flattenTokens(token.tokens) || readTokenText(token),
      );
      const extracted = extractMarginTag(raw);
      if (extracted.text.length === 0) {
        continue;
      }
      const level: 1 | 2 = token.depth === 1 ? 1 : 2;
      blocks.push({
        type: 'heading',
        level,
        text: extracted.text,
        underline: true,
        marginTag: extracted.marginTag,
      });
      continue;
    }

    if (isParagraphToken(token)) {
      const raw = normalizeWhitespace(
        flattenTokens(token.tokens) || readTokenText(token),
      );
      const extracted = extractMarginTag(raw);
      if (extracted.text.length === 0) {
        continue;
      }
      blocks.push({
        type: 'paragraph',
        text: extracted.text,
        indentLevel: 0,
        marginTag: extracted.marginTag,
      });
      continue;
    }

    if (isListToken(token)) {
      emitList(token, blocks, 0);
      continue;
    }

    if (isBlockquoteToken(token)) {
      collectBlocks(token.tokens, blocks);
    }

    // space, hr, code, table, html and unknown tokens are intentionally
    // skipped: they carry no writable prose and never become empty lines.
  }
}

export function parseDocument(text: string): DocumentBlock[] {
  if (text.trim().length === 0) {
    return [];
  }
  const blocks: DocumentBlock[] = [];
  collectBlocks(lexer(text), blocks);
  return blocks;
}

/* ------------------------------------------------------------------------- */
/* Unicode segmentation                                                      */
/* ------------------------------------------------------------------------- */

const segmenterCache = new Map<'word' | 'grapheme', Intl.Segmenter | null>();

function getSegmenter(granularity: 'word' | 'grapheme'): Intl.Segmenter | null {
  const cached = segmenterCache.get(granularity);
  if (cached !== undefined) {
    return cached;
  }

  let segmenter: Intl.Segmenter | null = null;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      segmenter = new Intl.Segmenter(undefined, { granularity });
    }
  } catch {
    segmenter = null;
  }
  segmenterCache.set(granularity, segmenter);
  return segmenter;
}

function segmentWords(text: string): string[] {
  const segmenter = getSegmenter('word');
  if (!segmenter) {
    return text.split(/(\s+)/u).filter((part) => part.length > 0);
  }

  const parts: string[] = [];
  for (const segment of segmenter.segment(text)) {
    if (segment.segment.length > 0) {
      parts.push(segment.segment);
    }
  }
  return parts;
}

function splitGraphemes(text: string): string[] {
  const segmenter = getSegmenter('grapheme');
  if (!segmenter) {
    return Array.from(text);
  }

  const parts: string[] = [];
  for (const segment of segmenter.segment(text)) {
    parts.push(segment.segment);
  }
  return parts;
}

/* ------------------------------------------------------------------------- */
/* Wrapping                                                                  */
/* ------------------------------------------------------------------------- */

const WRAP_SAFETY_FACTOR = 1.04;
const MIN_WRITABLE_WIDTH = 40;
const WHITESPACE_ONLY = /^\s+$/u;
const TRAILING_WHITESPACE = /\s+$/u;

function advanceWidth(
  font: Font,
  text: string,
  fontSizePx: number,
): number | null {
  try {
    const width = font.getAdvanceWidth(text, fontSizePx);
    if (!Number.isFinite(width)) {
      return null;
    }
    // A non-empty visible run with zero advance means the font has no usable
    // glyph metrics; let canvas-txt handle the block instead.
    if (text.trim().length > 0 && width <= 0) {
      return null;
    }
    return width * WRAP_SAFETY_FACTOR;
  } catch {
    return null;
  }
}

function fontHasUsableAdvances(font: Font, fontSizePx: number): boolean {
  const probe = advanceWidth(font, 'Mn0', fontSizePx);
  return probe !== null && probe > 0;
}

/**
 * Greedy Unicode-aware wrap using the opentype.js font metrics. Returns `null`
 * when the font cannot be measured so the caller can switch to canvas-txt.
 */
function wrapWithFont(
  text: string,
  maxWidth: number,
  fontSizePx: number,
  font: Font,
): string[] | null {
  if (!fontHasUsableAdvances(font, fontSizePx)) {
    return null;
  }

  const tokens = segmentWords(text);
  const lines: string[] = [];
  let line = '';

  const pushLine = (): void => {
    const trimmed = line.replace(TRAILING_WHITESPACE, '');
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
    line = '';
  };

  for (const token of tokens) {
    if (token.length === 0) {
      continue;
    }

    if (WHITESPACE_ONLY.test(token)) {
      if (line.length === 0) {
        continue;
      }
      const width = advanceWidth(font, line + token, fontSizePx);
      if (width === null) {
        return null;
      }
      if (width <= maxWidth) {
        line += token;
      } else {
        pushLine();
      }
      continue;
    }

    const candidateWidth = advanceWidth(font, line + token, fontSizePx);
    if (candidateWidth === null) {
      return null;
    }

    if (candidateWidth <= maxWidth) {
      line += token;
      continue;
    }

    if (line.length > 0) {
      pushLine();
    }

    const tokenWidth = advanceWidth(font, token, fontSizePx);
    if (tokenWidth === null) {
      return null;
    }

    if (tokenWidth <= maxWidth) {
      line = token;
      continue;
    }

    // A single word wider than the column: break it on grapheme boundaries.
    for (const grapheme of splitGraphemes(token)) {
      const width = advanceWidth(font, line + grapheme, fontSizePx);
      if (width === null) {
        return null;
      }
      if (width <= maxWidth || line.length === 0) {
        line += grapheme;
      } else {
        pushLine();
        line = grapheme;
      }
    }
  }

  pushLine();
  return lines.length > 0 ? lines : [text];
}

let measureCanvas: HTMLCanvasElement | null = null;
let measureContext: CanvasRenderingContext2D | null = null;

function getMeasureContext(fontSizePx: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') {
    return null;
  }
  if (!measureCanvas) {
    measureCanvas = document.createElement('canvas');
    measureCanvas.width = 8;
    measureCanvas.height = 8;
  }
  if (!measureContext) {
    measureContext = measureCanvas.getContext('2d');
  }
  if (!measureContext) {
    return null;
  }
  measureContext.font = `${fontSizePx}px "Kalam", sans-serif`;
  return measureContext;
}

/** canvas-txt fallback: used when opentype.js advance widths are unusable. */
function wrapWithCanvasTxt(
  text: string,
  maxWidth: number,
  fontSizePx: number,
): string[] {
  const context = getMeasureContext(fontSizePx);
  if (!context) {
    return [text];
  }

  try {
    const layout = layoutText(context, text, {
      width: maxWidth,
      fontSize: fontSizePx,
      align: 'left',
      vAlign: 'top',
      cache: false,
    });
    const lines = layout.lines
      .map((line) => line.text)
      .filter((line) => line.trim().length > 0);
    return lines.length > 0 ? lines : [text];
  } catch {
    return [text];
  }
}

function wrapText(
  text: string,
  maxWidth: number,
  fontSizePx: number,
  font: Font,
): string[] {
  const fontLines = wrapWithFont(text, maxWidth, fontSizePx, font);
  if (fontLines !== null) {
    return fontLines;
  }
  return wrapWithCanvasTxt(text, maxWidth, fontSizePx);
}

/* ------------------------------------------------------------------------- */
/* Layout & pagination                                                       */
/* ------------------------------------------------------------------------- */

const layoutCache = new Map<string, PlacedLine[]>();

export function clearLayoutCache(): void {
  layoutCache.clear();
}

function readLocalizedName(names: unknown, key: string): string | undefined {
  if (!names || typeof names !== 'object') {
    return undefined;
  }
  const record = names as Record<string, unknown>;
  const pick = (container: unknown): string | undefined => {
    if (!container || typeof container !== 'object') {
      return undefined;
    }
    const localized = (container as Record<string, unknown>)[key];
    if (!localized || typeof localized !== 'object') {
      return undefined;
    }
    const en = (localized as Record<string, unknown>).en;
    if (typeof en === 'string' && en.trim().length > 0) {
      return en;
    }
    const first = Object.values(localized as Record<string, unknown>).find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    return first;
  };
  // opentype.js v1 stores names.fullName; v2 stores names.windows.fullName.
  return pick(record) || pick(record.windows) || pick(record.macintosh);
}

function fontIdentity(font: Font): string {
  const names = font.names;
  const fullName = readLocalizedName(names, 'fullName');
  const postScriptName = readLocalizedName(names, 'postScriptName');
  const familyName = readLocalizedName(names, 'fontFamily');
  const label = fullName || postScriptName || familyName || 'font';
  return `${label}:${font.unitsPerEm}`;
}

function makeCacheKey(
  block: DocumentBlock,
  fontId: string,
  fontScale: number,
  writableWidth: number,
  fontSizePx: number,
  indentLevel: number,
  inkHex: string,
  x: number,
): string {
  return JSON.stringify([
    block.type,
    block.type === 'heading' ? block.level : 0,
    fontId,
    fontScale,
    Math.round(writableWidth * 100) / 100,
    fontSizePx,
    indentLevel,
    inkHex,
    Math.round(x * 100) / 100,
    block.text,
  ]);
}

export function layoutDocument(input: LayoutDocumentInput): PageLayout[] {
  const { text, calibration, realism, font } = input;

  const imageWidth = Number.isFinite(calibration.imageWidth)
    ? calibration.imageWidth
    : 0;
  const marginXPx = Number.isFinite(calibration.marginXPx)
    ? calibration.marginXPx
    : 0;
  const rightPaddingPx = Number.isFinite(calibration.rightPaddingPx)
    ? calibration.rightPaddingPx
    : 0;
  const topOffsetPx = Number.isFinite(calibration.topOffsetPx)
    ? calibration.topOffsetPx
    : 0;
  const lineHeightPx =
    Number.isFinite(calibration.lineHeightPx) && calibration.lineHeightPx > 0
      ? calibration.lineHeightPx
      : 44;

  const fontScale = Number.isFinite(realism.fontScale)
    ? realism.fontScale
    : 1;
  const baseFontSize = Math.max(
    9,
    Math.round(lineHeightPx * 0.62 * fontScale),
  );
  const headingFontSize = Math.max(
    9,
    Math.min(
      Math.round(baseFontSize * 1.12),
      Math.round(lineHeightPx * 0.9),
    ),
  );
  const indentStep = Math.max(10, lineHeightPx * 0.55);
  const writableWidth = Math.max(
    MIN_WRITABLE_WIDTH,
    imageWidth - rightPaddingPx - (marginXPx + 12),
  );
  const marginTagX = marginXPx - 8;
  const fontId = fontIdentity(font);
  const pageSlots = Math.max(
    1,
    Math.round(
      Number.isFinite(calibration.lineCount) ? calibration.lineCount : 1,
    ),
  );

  const blocks = parseDocument(text);
  const pages: PageLayout[] = [{ pageIndex: 0, lines: [] }];
  let pageIndex = 0;
  let lineIndex = 0;

  blocks.forEach((block, blockIndex) => {
    const isHeading = block.type === 'heading';
    const fontSizePx = isHeading ? headingFontSize : baseFontSize;
    const inkHex = isHeading
      ? realism.headingInkHex
      : realism.primaryInkHex;
    const indentLevel = isHeading ? 0 : block.indentLevel;
    const x = marginXPx + 12 + indentLevel * indentStep;
    const cacheKey = makeCacheKey(
      block,
      fontId,
      fontScale,
      writableWidth,
      fontSizePx,
      indentLevel,
      inkHex,
      x,
    );

    let cached = layoutCache.get(cacheKey);
    if (!cached) {
      const wrapped = wrapText(block.text, writableWidth, fontSizePx, font);
      cached = wrapped.map((lineText) => ({
        pageIndex: 0,
        lineIndex: 0,
        x,
        y: 0,
        text: lineText,
        fontSizePx,
        inkHex,
        underline: isHeading,
        indentLevel,
        seedOffset: 0,
      }));
      layoutCache.set(cacheKey, cached);
    }

    for (let wrappedIndex = 0; wrappedIndex < cached.length; wrappedIndex += 1) {
      if (lineIndex >= pageSlots) {
        pageIndex += 1;
        lineIndex = 0;
        pages.push({ pageIndex, lines: [] });
      }

      // Clone the cached template so pagination metadata never mutates it.
      const template = cached[wrappedIndex];
      const placed: PlacedLine = {
        ...template,
        pageIndex,
        lineIndex,
        y: topOffsetPx + lineIndex * lineHeightPx,
        seedOffset: hashString(
          `${pageIndex}:${lineIndex}:${blockIndex}:${template.text}`,
        ),
      };

      if (wrappedIndex === 0 && block.marginTag) {
        placed.marginTag = block.marginTag;
        placed.marginTagX = marginTagX;
      }

      pages[pageIndex].lines.push(placed);
      lineIndex += 1;
    }
  });

  return pages;
}
