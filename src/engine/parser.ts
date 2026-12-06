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
  StyledRun,
} from '../types';
import { hashString } from './prng';

/**
 * Markdown -> handwritten line layout.
 *
 * `parseDocument` turns the editor text into a small, renderer-friendly block
 * list, keeping inline `**bold**` / `__bold__` emphasis as `StyledRun[]` runs.
 * `layoutDocument` wraps every block with opentype.js advance widths (bold runs
 * get a small extra advance), caches the wrapped lines per paragraph/style/font
 * so an edit only re-wraps the changed paragraph, and then paginates the lines
 * onto ruled sheet slots.
 *
 * canvas-txt is the genuine fallback wrapping path for fonts whose advance
 * metrics are missing or invalid (for example a freshly loaded custom face).
 */

export interface LayoutDocumentInput {
  text: string;
  calibration: PageCalibration | PageCalibration[];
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
const WHITESPACE_CHAR = /\s/u;

/** One UTF-16 code unit plus the emphasis state that applies to it. */
interface StyledChar {
  ch: string;
  bold: boolean;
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

function pushStyledText(out: StyledChar[], value: string, bold: boolean): void {
  for (let index = 0; index < value.length; index += 1) {
    out.push({ ch: value[index], bold });
  }
}

/**
 * Flattens one inline token into styled characters. Only `strong` turns bold
 * on; every other visible token keeps the emphasis it inherited (so `em`,
 * `codespan`, `escape`, `link`, `html` and `del` stay normal outside `strong`).
 */
function collectInlineChars(
  token: Token,
  bold: boolean,
  out: StyledChar[],
): void {
  switch (token.type) {
    case 'text': {
      const nested = token.tokens;
      if (nested && nested.length > 0) {
        collectTokenChars(nested, bold, out);
      } else {
        pushStyledText(out, readTokenText(token), bold);
      }
      return;
    }
    case 'strong': {
      const nested = (token as Tokens.Generic).tokens;
      if (Array.isArray(nested) && nested.length > 0) {
        collectTokenChars(nested as Token[], true, out);
      } else {
        pushStyledText(out, readTokenText(token), true);
      }
      return;
    }
    case 'em':
    case 'del':
    case 'link':
    case 'image': {
      const nested = (token as Tokens.Generic).tokens;
      if (Array.isArray(nested) && nested.length > 0) {
        collectTokenChars(nested as Token[], bold, out);
      } else {
        pushStyledText(out, readTokenText(token), bold);
      }
      return;
    }
    case 'codespan':
    case 'escape':
      pushStyledText(out, readTokenText(token), bold);
      return;
    case 'br':
      pushStyledText(out, ' ', bold);
      return;
    case 'html':
      pushStyledText(out, readTokenText(token).replace(/<[^>]*>/gu, ''), bold);
      return;
    default:
      return;
  }
}

function collectTokenChars(
  tokens: readonly Token[] | undefined,
  bold: boolean,
  out: StyledChar[],
): void {
  if (!tokens || tokens.length === 0) {
    return;
  }
  for (const token of tokens) {
    collectInlineChars(token, bold, out);
  }
}

function styledText(chars: readonly StyledChar[]): string {
  let text = '';
  for (const char of chars) {
    text += char.ch;
  }
  return text;
}

/**
 * Collapses runs of whitespace to one space and trims the ends, keeping each
 * character's emphasis. This matches `normalizeWhitespace` exactly while
 * preserving a bold flag per remaining code unit.
 */
function normalizeStyledChars(chars: readonly StyledChar[]): StyledChar[] {
  const out: StyledChar[] = [];
  let pendingSpace: StyledChar | null = null;
  for (const char of chars) {
    if (WHITESPACE_CHAR.test(char.ch)) {
      if (out.length > 0) {
        pendingSpace = { ch: ' ', bold: char.bold };
      }
      continue;
    }
    if (pendingSpace) {
      out.push(pendingSpace);
      pendingSpace = null;
    }
    out.push(char);
  }
  return out;
}

/** Splits an optional leading `Q.1` / `Ans:` / `(a)` prefix off a block. */
function extractMarginTagChars(chars: readonly StyledChar[]): {
  chars: StyledChar[];
  marginTag?: string;
} {
  const text = styledText(chars);
  const match = MARGIN_TAG_PATTERN.exec(text);
  if (!match) {
    return { chars: chars.slice() };
  }
  const marginTag = match[1].trim();
  let start = match[0].length;
  while (start < text.length && WHITESPACE_CHAR.test(text[start])) {
    start += 1;
  }
  return { chars: chars.slice(start), marginTag };
}

/** Merges adjacent characters that share the same emphasis, dropping empties. */
function styledCharsToRuns(chars: readonly StyledChar[]): StyledRun[] {
  const runs: StyledRun[] = [];
  for (const char of chars) {
    const last = runs[runs.length - 1];
    if (last && last.bold === char.bold) {
      last.text += char.ch;
    } else {
      runs.push({ text: char.ch, bold: char.bold });
    }
  }
  return runs;
}

/**
 * Styled text of one list item, excluding any nested list (which is emitted as
 * its own indented paragraphs by `emitList`).
 */
function listItemChars(item: Tokens.ListItem): StyledChar[] {
  const parts: StyledChar[][] = [];
  for (const token of item.tokens) {
    switch (token.type) {
      case 'list':
      case 'space':
      case 'checkbox':
        break;
      case 'paragraph':
      case 'text': {
        const nested: StyledChar[] = [];
        collectTokenChars(token.tokens, false, nested);
        if (nested.length === 0) {
          pushStyledText(nested, readTokenText(token), false);
        }
        if (nested.length > 0) {
          parts.push(nested);
        }
        break;
      }
      case 'blockquote': {
        const nested: StyledChar[] = [];
        collectTokenChars(token.tokens, false, nested);
        parts.push(nested);
        break;
      }
      default: {
        const nested: StyledChar[] = [];
        collectInlineChars(token, false, nested);
        parts.push(nested);
        break;
      }
    }
  }

  const out: StyledChar[] = [];
  parts.forEach((part, index) => {
    if (index > 0) {
      out.push({ ch: ' ', bold: false });
    }
    for (const char of part) {
      out.push(char);
    }
  });
  return out;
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
    const chars = normalizeStyledChars(listItemChars(item));
    const text = styledText(chars);
    if (text.length > 0) {
      const marginTag = list.ordered
        ? `${start + index}.`
        : BULLET_MARGIN_TAG;
      blocks.push({
        type: 'paragraph',
        text,
        runs: styledCharsToRuns(chars),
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

function collectBlocks(
  tokens: readonly Token[],
  blocks: DocumentBlock[],
): void {
  for (const token of tokens) {
    if (isHeadingToken(token)) {
      const chars: StyledChar[] = [];
      collectTokenChars(token.tokens, true, chars);
      if (chars.length === 0) {
        pushStyledText(chars, readTokenText(token), true);
      }
      const extracted = extractMarginTagChars(normalizeStyledChars(chars));
      const text = styledText(extracted.chars);
      if (text.length === 0) {
        continue;
      }
      const level: 1 | 2 = token.depth === 1 ? 1 : 2;
      blocks.push({
        type: 'heading',
        level,
        text,
        runs: styledCharsToRuns(extracted.chars),
        underline: true,
        marginTag: extracted.marginTag,
      });
      continue;
    }

    if (isParagraphToken(token)) {
      const chars: StyledChar[] = [];
      collectTokenChars(token.tokens, false, chars);
      if (chars.length === 0) {
        pushStyledText(chars, readTokenText(token), false);
      }
      const extracted = extractMarginTagChars(normalizeStyledChars(chars));
      const text = styledText(extracted.chars);
      if (text.length === 0) {
        continue;
      }
      blocks.push({
        type: 'paragraph',
        text,
        runs: styledCharsToRuns(extracted.chars),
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

interface TextRange {
  start: number;
  end: number;
}

/** Unicode word segments as UTF-16 ranges so wrapping can track offsets. */
function segmentWordRanges(text: string): TextRange[] {
  const segmenter = getSegmenter('word');
  if (!segmenter) {
    const ranges: TextRange[] = [];
    const pattern = /\s+|\S+/gu;
    let match = pattern.exec(text);
    while (match !== null) {
      ranges.push({ start: match.index, end: match.index + match[0].length });
      match = pattern.exec(text);
    }
    return ranges;
  }

  const ranges: TextRange[] = [];
  for (const segment of segmenter.segment(text)) {
    if (segment.segment.length > 0) {
      ranges.push({
        start: segment.index,
        end: segment.index + segment.segment.length,
      });
    }
  }
  return ranges;
}

function segmentGraphemeRanges(
  text: string,
  start: number,
  end: number,
): TextRange[] {
  const value = text.slice(start, end);
  const segmenter = getSegmenter('grapheme');
  if (!segmenter) {
    const ranges: TextRange[] = [];
    let index = 0;
    while (index < value.length) {
      const codePoint = value.codePointAt(index);
      const length = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
      ranges.push({ start: start + index, end: start + index + length });
      index += length;
    }
    return ranges;
  }

  const ranges: TextRange[] = [];
  for (const segment of segmenter.segment(value)) {
    ranges.push({
      start: start + segment.index,
      end: start + segment.index + segment.segment.length,
    });
  }
  return ranges;
}

/* ------------------------------------------------------------------------- */
/* Wrapping                                                                  */
/* ------------------------------------------------------------------------- */

const WRAP_SAFETY_FACTOR = 1.04;
const BOLD_EXTRA_FACTOR = 0.04;
const MIN_WRITABLE_WIDTH = 40;
const WHITESPACE_ONLY = /^\s+$/u;

/** Raw opentype advance width without the global safety factor. */
function measureRawAdvance(
  font: Font,
  text: string,
  fontSizePx: number,
): number | null {
  try {
    const width = font.getAdvanceWidth(text, fontSizePx);
    return Number.isFinite(width) ? width : null;
  } catch {
    return null;
  }
}

function advanceWidth(
  font: Font,
  text: string,
  fontSizePx: number,
): number | null {
  const width = measureRawAdvance(font, text, fontSizePx);
  if (width === null) {
    return null;
  }
  // A non-empty visible run with zero advance means the font has no usable
  // glyph metrics; let canvas-txt handle the block instead.
  if (text.trim().length > 0 && width <= 0) {
    return null;
  }
  return width * WRAP_SAFETY_FACTOR;
}

function fontHasUsableAdvances(font: Font, fontSizePx: number): boolean {
  const probe = advanceWidth(font, 'Mn0', fontSizePx);
  return probe !== null && probe > 0;
}

/** Per-code-unit raw advances (second half of a surrogate pair stays zero). */
function measureCharAdvances(
  font: Font,
  text: string,
  fontSizePx: number,
): number[] | null {
  const advances = new Array<number>(text.length).fill(0);
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index);
    const length = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    const width = measureRawAdvance(
      font,
      text.slice(index, index + length),
      fontSizePx,
    );
    if (width === null) {
      return null;
    }
    advances[index] = width;
    index += length;
  }
  return advances;
}

/**
 * Prefix sum of safety-scaled advances for bold characters only. The 4% bold
 * compensation multiplies the already-scaled advance, so a bold character is
 * effectively 1.04x wider on top of the global 1.04x wrap safety factor.
 */
function buildBoldAdvancePrefix(
  advances: readonly number[],
  boldFlags: readonly boolean[],
): number[] {
  const prefix = new Array<number>(advances.length + 1).fill(0);
  for (let index = 0; index < advances.length; index += 1) {
    prefix[index + 1] =
      prefix[index] +
      (boldFlags[index] ? advances[index] * WRAP_SAFETY_FACTOR : 0);
  }
  return prefix;
}

/**
 * Width of `text[start, end)`: kerning-aware advance plus a 4% extra advance
 * for every bold character in the range, on top of the global safety factor.
 */
function measureRange(
  text: string,
  boldAdvancePrefix: readonly number[],
  start: number,
  end: number,
  fontSizePx: number,
  font: Font,
): number | null {
  const base = advanceWidth(font, text.slice(start, end), fontSizePx);
  if (base === null) {
    return null;
  }
  const boldExtra =
    BOLD_EXTRA_FACTOR *
    (boldAdvancePrefix[end] - boldAdvancePrefix[start]);
  return base + boldExtra;
}

/**
 * Greedy Unicode-aware wrap that tracks offsets and carries emphasis into the
 * width. Returns `null` when the font cannot be measured so the caller can
 * switch to canvas-txt.
 */
function wrapWithFont(
  text: string,
  boldFlags: readonly boolean[],
  maxWidth: number,
  fontSizePx: number,
  font: Font,
): TextRange[] | null {
  if (!fontHasUsableAdvances(font, fontSizePx)) {
    return null;
  }
  const advances = measureCharAdvances(font, text, fontSizePx);
  if (advances === null) {
    return null;
  }
  const boldAdvancePrefix = buildBoldAdvancePrefix(advances, boldFlags);

  const measure = (start: number, end: number): number | null =>
    measureRange(text, boldAdvancePrefix, start, end, fontSizePx, font);

  const lines: TextRange[] = [];
  let lineStart = -1;
  let lineEnd = -1;

  const pushLine = (): void => {
    if (lineStart >= 0) {
      let end = lineEnd;
      while (end > lineStart && WHITESPACE_CHAR.test(text[end - 1])) {
        end -= 1;
      }
      if (end > lineStart) {
        lines.push({ start: lineStart, end });
      }
    }
    lineStart = -1;
    lineEnd = -1;
  };

  for (const token of segmentWordRanges(text)) {
    const tokenText = text.slice(token.start, token.end);
    if (tokenText.length === 0) {
      continue;
    }

    if (WHITESPACE_ONLY.test(tokenText)) {
      if (lineStart < 0) {
        continue;
      }
      const width = measure(lineStart, token.end);
      if (width === null) {
        return null;
      }
      if (width <= maxWidth) {
        lineEnd = token.end;
      } else {
        pushLine();
      }
      continue;
    }

    if (lineStart >= 0) {
      const candidateWidth = measure(lineStart, token.end);
      if (candidateWidth === null) {
        return null;
      }
      if (candidateWidth <= maxWidth) {
        lineEnd = token.end;
        continue;
      }
      pushLine();
    }

    const tokenWidth = measure(token.start, token.end);
    if (tokenWidth === null) {
      return null;
    }
    if (tokenWidth <= maxWidth) {
      lineStart = token.start;
      lineEnd = token.end;
      continue;
    }

    // A single word wider than the column: break it on grapheme boundaries.
    for (const grapheme of segmentGraphemeRanges(
      text,
      token.start,
      token.end,
    )) {
      if (lineStart < 0) {
        lineStart = grapheme.start;
        lineEnd = grapheme.end;
        continue;
      }
      const width = measure(lineStart, grapheme.end);
      if (width === null) {
        return null;
      }
      if (width <= maxWidth) {
        lineEnd = grapheme.end;
      } else {
        pushLine();
        lineStart = grapheme.start;
        lineEnd = grapheme.end;
      }
    }
  }

  pushLine();
  return lines.length > 0 ? lines : [{ start: 0, end: text.length }];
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

interface WrappedLine {
  text: string;
  runs: StyledRun[];
}

/** Parallel bold flags for a block's plain text, derived from its runs. */
function boldFlagsForBlock(block: DocumentBlock): boolean[] {
  const heading = block.type === 'heading';
  const runs = block.runs;
  if (!runs || runs.length === 0) {
    return new Array<boolean>(block.text.length).fill(heading);
  }

  const flags: boolean[] = [];
  for (const run of runs) {
    for (let index = 0; index < run.text.length; index += 1) {
      flags.push(run.bold);
    }
  }
  if (flags.length !== block.text.length) {
    return new Array<boolean>(block.text.length).fill(heading);
  }
  return flags;
}

function sliceRuns(
  text: string,
  boldFlags: readonly boolean[],
  start: number,
  end: number,
): StyledRun[] {
  const runs: StyledRun[] = [];
  for (let index = start; index < end; index += 1) {
    const bold = boldFlags[index] === true;
    const last = runs[runs.length - 1];
    if (last && last.bold === bold) {
      last.text += text[index];
    } else {
      runs.push({ text: text[index], bold });
    }
  }
  return runs;
}

function wrapBlock(
  block: DocumentBlock,
  maxWidth: number,
  fontSizePx: number,
  font: Font,
): WrappedLine[] {
  const heading = block.type === 'heading';
  const boldFlags = boldFlagsForBlock(block);
  const ranges = wrapWithFont(block.text, boldFlags, maxWidth, fontSizePx, font);

  if (ranges !== null) {
    return ranges.map((range) => {
      const lineText = block.text.slice(range.start, range.end);
      const runs = sliceRuns(block.text, boldFlags, range.start, range.end);
      return {
        text: lineText,
        runs:
          runs.length > 0 ? runs : [{ text: lineText, bold: heading }],
      };
    });
  }

  return wrapWithCanvasTxt(block.text, maxWidth, fontSizePx).map((lineText) => ({
    text: lineText,
    runs: [{ text: lineText, bold: heading }],
  }));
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
    block.runs ?? null,
  ]);
}

export interface PageGeom {
  imageWidth: number;
  marginXPx: number;
  rightPaddingPx: number;
  topOffsetPx: number;
  lineHeightPx: number;
  slots: number;
  baseFontSize: number;
  headingFontSize: number;
  indentStep: number;
  writableWidth: number;
  marginTagX: number;
}

/** Derives all per-page geometry, honouring overlay-mode flat dimensions. */
function derivePageGeom(
  calibration: PageCalibration,
  fontScale: number,
): PageGeom {
  const flatWidth = calibration.flatWidth ?? calibration.imageWidth;
  const imageWidth = Number.isFinite(flatWidth) ? flatWidth : 0;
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
  const slots = Math.max(
    1,
    Math.round(
      Number.isFinite(calibration.lineCount) ? calibration.lineCount : 1,
    ),
  );
  return {
    imageWidth,
    marginXPx,
    rightPaddingPx,
    topOffsetPx,
    lineHeightPx,
    slots,
    baseFontSize,
    headingFontSize,
    indentStep,
    writableWidth,
    marginTagX: marginXPx - 8,
  };
}

export function layoutDocument(input: LayoutDocumentInput): PageLayout[] {
  const { text, calibration, realism, font } = input;
  const calibrations = Array.isArray(calibration) ? calibration : [calibration];
  const fontScale = Number.isFinite(realism.fontScale)
    ? realism.fontScale
    : 1;
  const fontId = fontIdentity(font);
  const geomFor = (pageIndex: number): PageGeom =>
    derivePageGeom(calibrations[pageIndex % calibrations.length], fontScale);

  const blocks = parseDocument(text);
  const pages: PageLayout[] = [{ pageIndex: 0, lines: [] }];
  let pageIndex = 0;
  let lineIndex = 0;

  blocks.forEach((block, blockIndex) => {
    let remaining: DocumentBlock = block;

    for (;;) {
      const geom = geomFor(pageIndex);
      const isHeading = remaining.type === 'heading';
      const fontSizePx = isHeading ? geom.headingFontSize : geom.baseFontSize;
      const inkHex = isHeading
        ? realism.headingInkHex
        : realism.primaryInkHex;
      const indentLevel =
        remaining.type === 'heading' ? 0 : remaining.indentLevel;
      const x = geom.marginXPx + 12 + indentLevel * geom.indentStep;
      const cacheKey = makeCacheKey(
        remaining,
        fontId,
        fontScale,
        geom.writableWidth,
        fontSizePx,
        indentLevel,
        inkHex,
        x,
      );

      let cached = layoutCache.get(cacheKey);
      if (!cached) {
        const wrapped = wrapBlock(
          remaining,
          geom.writableWidth,
          fontSizePx,
          font,
        );
        cached = wrapped.map((line) => ({
          pageIndex: 0,
          lineIndex: 0,
          x,
          y: 0,
          text: line.text,
          runs: line.runs,
          fontSizePx,
          inkHex,
          underline: isHeading,
          indentLevel,
          seedOffset: 0,
        }));
        layoutCache.set(cacheKey, cached);
      }

      let consumed = 0;
      for (
        let wrappedIndex = 0;
        wrappedIndex < cached.length;
        wrappedIndex += 1
      ) {
        if (lineIndex >= geom.slots) {
          break;
        }

        // Clone the cached template so pagination metadata never mutates it.
        const template = cached[wrappedIndex];
        const placed: PlacedLine = {
          ...template,
          pageIndex,
          lineIndex,
          y: geom.topOffsetPx + lineIndex * geom.lineHeightPx,
          seedOffset: hashString(
            `${pageIndex}:${lineIndex}:${blockIndex}:${template.text}`,
          ),
        };

        if (wrappedIndex === 0 && remaining.marginTag) {
          placed.marginTag = remaining.marginTag;
          placed.marginTagX = geom.marginTagX;
        }

        pages[pageIndex].lines.push(placed);
        lineIndex += 1;
        consumed += 1;
      }

      if (consumed >= cached.length) {
        break;
      }

      // Page filled with lines still pending: rebuild the remainder and re-wrap
      // it against the next page's geometry (photos may differ in size/angle).
      const leftover = cached.slice(consumed);
      const leftoverRuns: StyledRun[] = [];
      leftover.forEach((line, index) => {
        if (index > 0) {
          leftoverRuns.push({ text: ' ', bold: isHeading });
        }
        for (const run of line.runs ?? []) {
          leftoverRuns.push({ ...run });
        }
      });
      remaining = {
        ...remaining,
        text: leftover.map((line) => line.text).join(' '),
        runs: leftoverRuns,
        marginTag: undefined,
      };
      pageIndex += 1;
      lineIndex = 0;
      pages.push({ pageIndex, lines: [] });
    }
  });

  return pages;
}
