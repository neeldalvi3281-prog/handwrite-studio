import type { Font } from 'opentype.js';
import type {
  DraftState,
  PageLayout,
  RealismConfig,
  SavedFontProfile,
  SavedSheetTemplate,
} from '../types';
import { DEFAULT_REALISM_CONFIG } from '../types';
import { clamp } from '../engine/canvas';
import {
  FONT_CATALOG,
  getCatalogFont,
  loadCatalogFontBuffer,
} from '../engine/fontCatalog';
import { listFonts, saveFont } from '../storage/db';
import { FontPickerPopover, type FontPickerItem } from './FontPickerPopover';
import type { LayoutDocumentInput } from '../engine/parser';
import type { RenderPageInput } from '../engine/inkCompositor';

/**
 * Split-screen workspace (Milestone 2).
 *
 * Left: structured Markdown editor, quick-insert row and handwriting font
 * picker. Right: high-DPI live preview of the active calibrated sheet, page
 * navigation and a collapsible realism drawer.
 *
 * The Workspace owns only `options.host`; the top toolbar (sheet selection,
 * calibration, upload, export) stays with main.ts.
 */

const BUILT_IN_FONT_ID = 'font_kalam_regular';
const BUILT_IN_FONT_URL = '/fonts/default-handwriting.ttf';
const REDRAW_DELAY_MS = 120;

const SAMPLE_ASSIGNMENT = `# Operating Systems — Assignment 3

Q.1 Explain the difference between a **process** and a **thread**, and describe what happens during a context switch.

**Main points:**

- A **process** owns an isolated virtual address space; threads **share that space** with their siblings.
- A thread keeps a private program counter, stack and register set, so switching threads inside one process avoids changing page tables.
- A **context switch** saves the outgoing task's registers and restores the incoming task's saved state.

Ans: A process is the unit of **resource ownership**, while a thread is the unit of **CPU scheduling**. Each process receives its own address space, open file table and signal handlers, so a fault in one process cannot corrupt another. Threads inside the same process share those resources but keep private execution state, which makes them **cheaper to create, synchronise and switch between**.

When the scheduler preempts the running task, the kernel stores its general-purpose registers, stack pointer and program counter in the task control block. If the next task belongs to a different process, the memory management unit is pointed at the new page table and the translation lookaside buffer is flushed or tagged. The restored task then continues from the instruction after the one that was interrupted, so user code never observes the handover.

Q.2 Give two situations where a multithreaded design beats running several processes.

- A web server that keeps thousands of short-lived connections alive at once.
- A desktop editor that indexes files in the background while the interface stays responsive.

Ans: Threads share the connection pool and document buffers without copying them, so a threaded server avoids the per-request memory cost of forking. In the editor case, the indexing worker can read the same in-memory document as the UI and report progress through a shared queue, which keeps **typing latency low** without any inter-process serialisation.
`;

/** Preview zoom: `fit` keeps the whole sheet inside the stage; manual modes use a numeric scale. */
type ZoomMode = 'fit' | number;

/** Discrete manual zoom steps offered by `+` / `-`. */
const ZOOM_STEPS: readonly number[] = [1, 1.25, 1.5, 2];

/** Advance zoom mode by `delta` (+1 / -1), clamping to `fit` at the low end. */
function stepZoomMode(current: ZoomMode, delta: number): ZoomMode {
  if (current === 'fit') {
    return delta > 0 ? ZOOM_STEPS[0] : 'fit';
  }
  const index = ZOOM_STEPS.indexOf(current);
  if (delta > 0) {
    return index < ZOOM_STEPS.length - 1 ? ZOOM_STEPS[index + 1] : ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  return index > 0 ? ZOOM_STEPS[index - 1] : 'fit';
}

/* Lazily-loaded rendering pipeline + opentype.js, kept out of the boot bundle. */

type LayoutDocumentFn = (input: LayoutDocumentInput) => PageLayout[];
type RenderPageFn = (input: RenderPageInput) => void;

interface RenderPipeline {
  layoutDocument: LayoutDocumentFn;
  renderPageComposite: RenderPageFn;
}

let pipelinePromise: Promise<RenderPipeline> | null = null;

function loadPipeline(): Promise<RenderPipeline> {
  if (!pipelinePromise) {
    pipelinePromise = Promise.all([
      import('../engine/parser'),
      import('../engine/inkCompositor'),
    ]).then(([parser, ink]) => ({
      layoutDocument: parser.layoutDocument,
      renderPageComposite: ink.renderPageComposite,
    }));
  }
  return pipelinePromise;
}

let opentypePromise: Promise<typeof import('opentype.js')> | null = null;

function loadOpentype(): Promise<typeof import('opentype.js')> {
  if (!opentypePromise) {
    opentypePromise = import('opentype.js');
  }
  return opentypePromise;
}

export interface WorkspaceOptions {
  host: HTMLElement;
  initialText?: string;
  initialRealism?: RealismConfig;
  initialFontId?: string;
  initialSheetId?: string;
  onDraftChange?: (draft: DraftState) => void;
  onStatus?: (message: string, tone?: 'info' | 'warn' | 'error') => void;
}

function query<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Workspace is missing the "${selector}" element.`);
  }
  return element;
}

function normalizeRealism(input: RealismConfig | undefined): RealismConfig {
  const merged: RealismConfig = { ...DEFAULT_REALISM_CONFIG, ...(input ?? {}) };
  return {
    ...merged,
    seed: Number.isFinite(merged.seed) ? merged.seed >>> 0 : DEFAULT_REALISM_CONFIG.seed,
    penType: merged.penType === 'gel' ? 'gel' : 'ballpoint',
    primaryInkHex: /^#[0-9a-f]{6}$/i.test(merged.primaryInkHex)
      ? merged.primaryInkHex
      : DEFAULT_REALISM_CONFIG.primaryInkHex,
    headingInkHex: /^#[0-9a-f]{6}$/i.test(merged.headingInkHex)
      ? merged.headingInkHex
      : DEFAULT_REALISM_CONFIG.headingInkHex,
    fontScale: clamp(merged.fontScale, 0.75, 1.35),
    glyphPerturbStrength: clamp(merged.glyphPerturbStrength, 0, 1),
    baselineDrift: clamp(merged.baselineDrift, 0, 1),
    scratchOutFrequency: clamp(merged.scratchOutFrequency, 0, 1),
    cameraVariance: clamp(merged.cameraVariance, 0, 1),
    jpegQuality: clamp(merged.jpegQuality, 0.1, 1),
    scannerLutPreset:
      merged.scannerLutPreset === 'natural' || merged.scannerLutPreset === 'camscanner_crisp'
        ? merged.scannerLutPreset
        : 'none',
  };
}

function sortFontProfiles(fonts: SavedFontProfile[]): SavedFontProfile[] {
  return [...fonts].sort((left, right) => left.name.localeCompare(right.name));
}

/** FNV-1a over a sparse sample of the font bytes — stable across sessions. */
function hashBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hash = 0x811c9dc5;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let index = 0; index < bytes.length; index += step) {
    hash ^= bytes[index];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= bytes.length;
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Reads a font's fullName across opentype.js v1 (names.fullName) and v2 (names.windows.fullName). */
function readFontFullName(names: unknown): string {
  if (!names || typeof names !== 'object') {
    return '';
  }
  const record = names as Record<string, unknown>;
  const pick = (container: unknown): string => {
    if (!container || typeof container !== 'object') {
      return '';
    }
    const fullName = (container as Record<string, unknown>).fullName;
    if (!fullName || typeof fullName !== 'object') {
      return '';
    }
    const en = (fullName as Record<string, unknown>).en;
    if (typeof en === 'string') {
      return en;
    }
    const first = Object.values(fullName as Record<string, unknown>).find(
      (value): value is string => typeof value === 'string',
    );
    return first ?? '';
  };
  return pick(record) || pick(record.windows) || pick(record.macintosh) || '';
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'custom'
  );
}

/** Deterministic per-page seed derived from the document seed. */
function pageSeedFor(seed: number, pageIndex: number): number {
  let value = (seed >>> 0) ^ 0x9e3779b9;
  value = Math.imul(value ^ (value >>> 16), 0x21f0aaad) >>> 0;
  value = (value + Math.imul(pageIndex + 1, 0x85ebca6b)) >>> 0;
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

export class Workspace {
  private readonly options: WorkspaceOptions;
  private readonly host: HTMLElement;

  private readonly textarea: HTMLTextAreaElement;
  private readonly insertButtons: HTMLButtonElement[];
  private readonly fontPickerHost: HTMLDivElement;
  private readonly fontHint: HTMLParagraphElement;

  private readonly canvas: HTMLCanvasElement;
  private readonly previewCtx: CanvasRenderingContext2D;
  private readonly stage: HTMLDivElement;
  private readonly emptyState: HTMLDivElement;
  private readonly emptyTitle: HTMLHeadingElement;
  private readonly emptyMessage: HTMLParagraphElement;

  private readonly sheetName: HTMLSpanElement;
  private readonly sheetDetail: HTMLSpanElement;
  private readonly pageLabel: HTMLSpanElement;
  private readonly prevButton: HTMLButtonElement;
  private readonly nextButton: HTMLButtonElement;
  private readonly zoomButton: HTMLButtonElement;
  private readonly zoomOutButton: HTMLButtonElement;
  private readonly zoomInButton: HTMLButtonElement;

  private readonly drawer: HTMLDivElement;
  private readonly drawerToggle: HTMLButtonElement;
  private readonly drawerSummary: HTMLSpanElement;
  private readonly penButtons: HTMLButtonElement[];
  private readonly primaryInk: HTMLInputElement;
  private readonly headingInk: HTMLInputElement;
  private readonly primaryInkValue: HTMLSpanElement;
  private readonly headingInkValue: HTMLSpanElement;
  private readonly scaleRange: HTMLInputElement;
  private readonly scaleValue: HTMLSpanElement;
  private readonly messRange: HTMLInputElement;
  private readonly messValue: HTMLSpanElement;
  private readonly driftRange: HTMLInputElement;
  private readonly driftValue: HTMLSpanElement;
  private readonly scratchRange: HTMLInputElement;
  private readonly scratchValue: HTMLSpanElement;
  private readonly cameraRange: HTMLInputElement;
  private readonly cameraValue: HTMLSpanElement;
  private readonly scannerSelect: HTMLSelectElement;
  private readonly seedValue: HTMLSpanElement;
  private readonly rerollButton: HTMLButtonElement;

  private text: string;
  private realism: RealismConfig;
  private activeSheetId: string;
  private activeFontId: string;

  private template: SavedSheetTemplate | null = null;
  private bitmaps: ImageBitmap[] = [];
  private sheetToken = 0;

  private fonts: SavedFontProfile[] = [];
  private font: Font | null = null;
  private readonly parsedFonts = new Map<string, Font>();
  private readonly catalogBuffers = new Map<string, ArrayBuffer>();
  private fontPicker: FontPickerPopover | null = null;
  private fontError = false;

  private pageIndex = 0;
  private pageCount = 1;
  private zoomMode: ZoomMode = 'fit';
  private pageCanvas: HTMLCanvasElement | null = null;
  private displayedCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;

  private renderTimer: number | null = null;
  private drawHandle = 0;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;

  constructor(options: WorkspaceOptions) {
    this.options = options;
    this.host = options.host;
    this.text = options.initialText ?? SAMPLE_ASSIGNMENT;
    this.realism = normalizeRealism(options.initialRealism);
    this.activeSheetId = options.initialSheetId ?? '';
    this.activeFontId = options.initialFontId ?? BUILT_IN_FONT_ID;

    const root = document.createElement('div');
    root.className = 'studio workspace';
    root.innerHTML = `
      <section class="studio-editor" aria-label="Assignment editor">
        <header class="studio-editor-head">
          <span class="eyebrow">Assignment</span>
          <h2>Write once, render in ink</h2>
          <p>Structured Markdown flows onto the calibrated sheet. Headings, <code>Q.1</code> tags, bullets and <code>Ans:</code> prefixes are laid out automatically.</p>
        </header>

        <div class="studio-inserts" role="group" aria-label="Quick insert">
          <button type="button" class="button button-ghost button-small" data-insert="q">+ Q.1</button>
          <button type="button" class="button button-ghost button-small" data-insert="ans">+ Ans:</button>
          <button type="button" class="button button-ghost button-small" data-insert="heading">+ Heading</button>
          <button type="button" class="button button-ghost button-small editor-bold-btn" data-bold aria-label="Bold (Ctrl+B)" title="Bold (Ctrl+B)"><strong>B</strong></button>
        </div>

        <textarea class="studio-textarea" data-text spellcheck="false" aria-label="Assignment text"></textarea>

        <div class="studio-font-row">
          <div class="studio-font-select">
            <span class="studio-control-label">Handwriting font</span>
            <div data-font-picker></div>
          </div>
        </div>
        <p class="studio-font-hint" data-font-hint aria-live="polite">Loading handwriting font…</p>
      </section>

      <section class="studio-preview" aria-label="Handwriting preview">
        <header class="studio-preview-head">
          <div class="studio-sheet-info">
            <span class="studio-sheet-name" data-sheet-name>No sheet selected</span>
            <span class="studio-sheet-detail" data-sheet-detail></span>
          </div>
          <div class="studio-pager">
            <button type="button" class="button button-ghost button-small" data-prev aria-label="Previous page">‹ Prev</button>
            <span class="studio-page-label" data-page-label>Page 1 of 1</span>
            <button type="button" class="button button-ghost button-small" data-next aria-label="Next page">Next ›</button>
            <div class="studio-zoom" role="group" aria-label="Preview zoom">
              <button type="button" class="button button-ghost button-small" data-zoom-out aria-label="Zoom out">−</button>
              <button type="button" class="button button-ghost button-small" data-zoom aria-label="Reset preview zoom">Fit</button>
              <button type="button" class="button button-ghost button-small" data-zoom-in aria-label="Zoom in">+</button>
            </div>
          </div>
        </header>

        <div class="preview-stage" data-stage>
          <div class="preview-stage-inner" data-canvas-wrap>
            <canvas class="studio-canvas" data-canvas aria-label="Handwritten page preview"></canvas>
          </div>
          <div class="studio-empty" data-empty>
            <h3 data-empty-title>No sheet selected</h3>
            <p data-empty-message>Choose a sheet template in the top bar to start the preview.</p>
          </div>
        </div>

        <div class="studio-drawer realism-panel" data-drawer data-open="true">
          <button type="button" class="studio-drawer-toggle" data-drawer-toggle aria-expanded="true">
            <span>Realism</span>
            <span class="studio-drawer-summary" data-drawer-summary>Ballpoint · Seed 4219</span>
          </button>
          <div class="studio-drawer-body">
            <div class="studio-control studio-control-wide">
              <span class="studio-control-label">Pen type</span>
              <div class="studio-segment" role="group" aria-label="Pen type">
                <button type="button" data-pen="ballpoint" aria-pressed="true">Ballpoint</button>
                <button type="button" data-pen="gel" aria-pressed="false">Gel</button>
              </div>
            </div>

            <div class="studio-control">
              <label class="studio-control-label" for="studio-primary-ink">Primary ink</label>
              <div class="studio-color">
                <input type="color" id="studio-primary-ink" data-primary-ink />
                <span class="studio-color-value" data-primary-ink-value>#1a367c</span>
              </div>
            </div>

            <div class="studio-control">
              <label class="studio-control-label" for="studio-heading-ink">Heading ink</label>
              <div class="studio-color">
                <input type="color" id="studio-heading-ink" data-heading-ink />
                <span class="studio-color-value" data-heading-ink-value>#1d1e22</span>
              </div>
            </div>

            <div class="studio-control">
              <div class="studio-control-head">
                <label for="studio-scale">Font scale</label>
                <span class="studio-control-value" data-scale-value>1.00×</span>
              </div>
              <input type="range" class="range-input" id="studio-scale" data-scale min="0.75" max="1.35" step="0.01" />
            </div>

            <div class="studio-control">
              <div class="studio-control-head">
                <label for="studio-mess">Messiness</label>
                <span class="studio-control-value" data-mess-value>50%</span>
              </div>
              <input type="range" class="range-input" id="studio-mess" data-mess min="0" max="100" step="1" />
            </div>

            <div class="studio-control">
              <div class="studio-control-head">
                <label for="studio-drift">Baseline drift</label>
                <span class="studio-control-value" data-drift-value>40%</span>
              </div>
              <input type="range" class="range-input" id="studio-drift" data-drift min="0" max="100" step="1" />
            </div>

            <div class="studio-control">
              <div class="studio-control-head">
                <label for="studio-scratch">Scratch-outs</label>
                <span class="studio-control-value" data-scratch-value>20%</span>
              </div>
              <input type="range" class="range-input" id="studio-scratch" data-scratch min="0" max="100" step="1" />
            </div>

            <div class="studio-control">
              <div class="studio-control-head">
                <label for="studio-camera">Camera variance</label>
                <span class="studio-control-value" data-camera-value>50%</span>
              </div>
              <input type="range" class="range-input" id="studio-camera" data-camera min="0" max="100" step="1" />
            </div>

            <div class="studio-control">
              <label class="studio-control-label" for="studio-scanner">Scanner filter</label>
              <div class="select-wrap">
                <select id="studio-scanner" data-scanner aria-label="Scanner filter">
                  <option value="none">None</option>
                  <option value="natural">Natural</option>
                  <option value="camscanner_crisp">CamScanner Crisp</option>
                </select>
              </div>
            </div>

            <div class="studio-control studio-control-wide studio-seed-row">
              <span class="studio-control-label">Deterministic seed</span>
              <div class="studio-seed-actions">
                <span class="studio-seed-value" data-seed>4219</span>
                <button type="button" class="button button-ghost button-small" data-reroll>Re-Roll Seed</button>
              </div>
            </div>
          </div>
        </div>
      </section>
    `;

    this.textarea = query<HTMLTextAreaElement>(root, '[data-text]');
    this.insertButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-insert]'));
    this.fontPickerHost = query<HTMLDivElement>(root, '[data-font-picker]');
    this.fontHint = query<HTMLParagraphElement>(root, '[data-font-hint]');

    this.canvas = query<HTMLCanvasElement>(root, '[data-canvas]');
    const previewContext = this.canvas.getContext('2d');
    if (!previewContext) {
      throw new Error('Canvas 2D is not available in this browser.');
    }
    this.previewCtx = previewContext;
    this.stage = query<HTMLDivElement>(root, '[data-stage]');
    this.emptyState = query<HTMLDivElement>(root, '[data-empty]');
    this.emptyTitle = query<HTMLHeadingElement>(root, '[data-empty-title]');
    this.emptyMessage = query<HTMLParagraphElement>(root, '[data-empty-message]');

    this.sheetName = query<HTMLSpanElement>(root, '[data-sheet-name]');
    this.sheetDetail = query<HTMLSpanElement>(root, '[data-sheet-detail]');
    this.pageLabel = query<HTMLSpanElement>(root, '[data-page-label]');
    this.prevButton = query<HTMLButtonElement>(root, '[data-prev]');
    this.nextButton = query<HTMLButtonElement>(root, '[data-next]');
    this.zoomButton = query<HTMLButtonElement>(root, '[data-zoom]');
    this.zoomOutButton = query<HTMLButtonElement>(root, '[data-zoom-out]');
    this.zoomInButton = query<HTMLButtonElement>(root, '[data-zoom-in]');

    this.drawer = query<HTMLDivElement>(root, '[data-drawer]');
    this.drawerToggle = query<HTMLButtonElement>(root, '[data-drawer-toggle]');
    this.drawerSummary = query<HTMLSpanElement>(root, '[data-drawer-summary]');
    this.penButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-pen]'));
    this.primaryInk = query<HTMLInputElement>(root, '[data-primary-ink]');
    this.headingInk = query<HTMLInputElement>(root, '[data-heading-ink]');
    this.primaryInkValue = query<HTMLSpanElement>(root, '[data-primary-ink-value]');
    this.headingInkValue = query<HTMLSpanElement>(root, '[data-heading-ink-value]');
    this.scaleRange = query<HTMLInputElement>(root, '[data-scale]');
    this.scaleValue = query<HTMLSpanElement>(root, '[data-scale-value]');
    this.messRange = query<HTMLInputElement>(root, '[data-mess]');
    this.messValue = query<HTMLSpanElement>(root, '[data-mess-value]');
    this.driftRange = query<HTMLInputElement>(root, '[data-drift]');
    this.driftValue = query<HTMLSpanElement>(root, '[data-drift-value]');
    this.scratchRange = query<HTMLInputElement>(root, '[data-scratch]');
    this.scratchValue = query<HTMLSpanElement>(root, '[data-scratch-value]');
    this.cameraRange = query<HTMLInputElement>(root, '[data-camera]');
    this.cameraValue = query<HTMLSpanElement>(root, '[data-camera-value]');
    this.scannerSelect = query<HTMLSelectElement>(root, '[data-scanner]');
    this.seedValue = query<HTMLSpanElement>(root, '[data-seed]');
    this.rerollButton = query<HTMLButtonElement>(root, '[data-reroll]');

    this.textarea.value = this.text;

    this.fontPicker = new FontPickerPopover({
      host: this.fontPickerHost,
      items: [],
      activeId: this.activeFontId,
      inkHex: this.realism.primaryInkHex,
      onSelect: (id) => this.handleFontChange(id),
      onLoadFile: (file) => {
        void this.handleFontFile(file);
      },
      onError: (message) => this.status(message, 'error'),
    });

    this.syncRealismUi();
    this.updateSheetHeader();
    this.updatePager();
    this.updateZoomButton();
    this.showEmpty(
      'No sheet selected',
      'Choose a sheet template in the top bar to start the preview.',
    );

    this.host.replaceChildren(root);
    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.scheduleDraw());
    this.resizeObserver.observe(this.stage);
    void this.initializeFonts();
  }

  /* ----------------------------------------------------------------------- */
  /* Public API                                                              */
  /* ----------------------------------------------------------------------- */

  async setSheet(template: SavedSheetTemplate): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const nextId = template.calibration.id;
    const changed = nextId !== this.activeSheetId;
    this.template = template;
    this.activeSheetId = nextId;
    if (changed) {
      this.pageIndex = 0;
    }
    this.updateSheetHeader();
    this.updatePager();

    const token = ++this.sheetToken;
    this.showEmpty('Loading sheet…', 'Decoding the paper texture for the preview.');
    try {
      const sources =
        template.pages && template.pages.length > 0
          ? template.pages
          : [{ imageBlob: template.imageBlob, calibration: template.calibration }];
      const bitmaps: ImageBitmap[] = [];
      for (const source of sources) {
        bitmaps.push(await createImageBitmap(source.imageBlob));
      }
      if (this.destroyed || token !== this.sheetToken) {
        bitmaps.forEach((decoded) => decoded.close());
        return;
      }
      this.bitmaps.forEach((previous) => previous.close());
      this.bitmaps = bitmaps;
      this.pageIndex = clamp(this.pageIndex, 0, Math.max(0, this.pageCount - 1));
      this.updatePager();
      this.emitDraft();
      this.renderNow();
    } catch (error) {
      if (this.destroyed || token !== this.sheetToken) {
        return;
      }
      this.bitmaps.forEach((previous) => previous.close());
      this.bitmaps = [];
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not open that sheet image: ${message}`, 'error');
      this.showEmpty('Sheet unavailable', 'The selected sheet image could not be decoded.');
    }
  }

  getDraft(): DraftState {
    return {
      text: this.text,
      activeSheetId: this.activeSheetId,
      activeFontId: this.activeFontId,
      realism: { ...this.realism },
    };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.drawHandle !== 0) {
      cancelAnimationFrame(this.drawHandle);
      this.drawHandle = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.fontPicker?.destroy();
    this.fontPicker = null;
    this.bitmaps.forEach((previous) => previous.close());
    this.bitmaps = [];
    this.pageCanvas = null;
    this.font = null;
    this.parsedFonts.clear();
    this.host.replaceChildren();
  }

  /* ----------------------------------------------------------------------- */
  /* Fonts                                                                   */
  /* ----------------------------------------------------------------------- */

  private async initializeFonts(): Promise<void> {
    try {
      const response = await fetch(BUILT_IN_FONT_URL);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const buffer = await response.arrayBuffer();
      const { parse } = await loadOpentype();
      this.parsedFonts.set(BUILT_IN_FONT_ID, parse(buffer));
      this.catalogBuffers.set(BUILT_IN_FONT_ID, buffer);
    } catch {
      // loadFontById retries the catalog fetch if the default face is missing.
    }

    let stored: SavedFontProfile[] = [];
    try {
      stored = await listFonts();
    } catch {
      stored = [];
    }
    if (this.destroyed) {
      return;
    }

    this.fonts = sortFontProfiles(
      stored.filter((profile) => profile.id !== BUILT_IN_FONT_ID),
    );
    this.syncFontPicker();

    const preferredId = this.resolvePreferredFontId(this.activeFontId);
    this.activeFontId = preferredId;
    this.fontPicker?.setActive(preferredId);

    const loaded = await this.loadFontById(preferredId);
    this.fontError = !loaded;
    this.updateFontHint();
    if (!loaded) {
      this.status(
        'No handwriting font could be loaded. Pick another font or upload a .ttf/.otf file.',
        'error',
      );
    }
    this.emitDraft();
    this.renderNow();
  }

  private resolvePreferredFontId(id: string): string {
    if (id === BUILT_IN_FONT_ID) {
      return id;
    }
    if (this.fonts.some((profile) => profile.id === id)) {
      return id;
    }
    if (getCatalogFont(id)) {
      return id;
    }
    return BUILT_IN_FONT_ID;
  }

  private syncFontPicker(): void {
    const items: FontPickerItem[] = FONT_CATALOG.map((entry) => ({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      cssFamily: entry.cssFamily,
      url: entry.url,
      isDefault: entry.isDefault,
      isCustom: false,
    }));
    for (const profile of this.fonts) {
      items.push({
        id: profile.id,
        name: profile.name,
        category: 'neat',
        cssFamily: `HS Custom ${profile.id}`,
        buffer: profile.fontBuffer,
        isCustom: true,
      });
    }
    this.fontPicker?.setItems(items);
    this.fontPicker?.setActive(this.activeFontId);
  }

  private async loadFontById(id: string): Promise<boolean> {
    const cached = this.parsedFonts.get(id);
    if (cached) {
      this.font = cached;
      return true;
    }

    const profile = this.fonts.find((entry) => entry.id === id);
    if (profile) {
      return this.loadFontProfile(profile);
    }

    const entry = getCatalogFont(id);
    if (!entry) {
      return false;
    }

    try {
      const buffer = await loadCatalogFontBuffer(id);
      const { parse } = await loadOpentype();
      const parsed = parse(buffer);
      this.catalogBuffers.set(id, buffer);
      this.parsedFonts.set(id, parsed);
      this.font = parsed;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not load the font "${entry.name}": ${message}`, 'error');
      return false;
    }
  }

  private async loadFontProfile(profile: SavedFontProfile): Promise<boolean> {
    const cached = this.parsedFonts.get(profile.id);
    if (cached) {
      this.font = cached;
      return true;
    }
    try {
      const { parse } = await loadOpentype();
      const parsed = parse(profile.fontBuffer);
      this.parsedFonts.set(profile.id, parsed);
      this.font = parsed;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not parse the font "${profile.name}": ${message}`, 'error');
      return false;
    }
  }

  private async handleFontChange(fontId: string): Promise<void> {
    if (fontId === this.activeFontId) {
      return;
    }
    const loaded = await this.loadFontById(fontId);
    if (!loaded) {
      throw new Error('That handwriting font could not be loaded.');
    }
    this.activeFontId = fontId;
    this.fontPicker?.setActive(fontId);
    this.updateFontHint();
    this.emitDraft();
    this.renderNow();
  }

  private async handleFontFile(file: File): Promise<void> {
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) {
      this.status('Choose a TrueType (.ttf) or OpenType (.otf) font file.', 'warn');
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength === 0) {
        throw new Error('The file is empty.');
      }
      const { parse } = await loadOpentype();
      const parsed = parse(buffer);
      const nameCandidate = readFontFullName(parsed.names);
      const derived = nameCandidate.trim() || file.name.replace(/\.[^.]+$/, '').trim();
      const name = (derived || 'Custom Handwriting').slice(0, 64);
      const id = `font_${slugify(name)}_${hashBuffer(buffer)}`;
      const profile: SavedFontProfile = {
        id,
        name,
        fontBuffer: buffer,
        isBuiltIn: false,
      };

      const existingIndex = this.fonts.findIndex((entry) => entry.id === id);
      if (existingIndex >= 0) {
        this.fonts[existingIndex] = profile;
      } else {
        this.fonts.push(profile);
      }
      this.fonts = sortFontProfiles(this.fonts);
      this.parsedFonts.set(id, parsed);

      let persisted = true;
      try {
        const result = await saveFont(profile);
        persisted = result.persisted;
      } catch (error) {
        persisted = false;
        const message = error instanceof Error ? error.message : String(error);
        this.status(`Could not save "${name}" to this browser: ${message}`, 'warn');
      }

      this.activeFontId = id;
      this.font = parsed;
      this.syncFontPicker();
      this.updateFontHint();
      this.status(
        persisted
          ? `Loaded "${name}".`
          : `"${name}" is available for this session only — browser storage is unavailable.`,
        persisted ? 'info' : 'warn',
      );
      this.emitDraft();
      this.renderNow();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not load that font: ${message}`, 'error');
    }
  }

  private updateFontHint(): void {
    const catalogEntry = getCatalogFont(this.activeFontId);
    const profile = this.fonts.find((entry) => entry.id === this.activeFontId);
    if (catalogEntry) {
      this.fontHint.textContent = catalogEntry.isDefault
        ? 'Built-in Kalam Regular — no download required.'
        : `Catalog font · ${catalogEntry.name} — downloaded once and cached.`;
      return;
    }
    if (profile) {
      this.fontHint.textContent = `Custom font · ${profile.name}`;
      return;
    }
    this.fontHint.textContent = this.fontError
      ? 'No handwriting font loaded.'
      : 'Loading handwriting font…';
  }

  /* ----------------------------------------------------------------------- */
  /* Events                                                                  */
  /* ----------------------------------------------------------------------- */

  private bindEvents(): void {
    this.textarea.addEventListener('input', () => {
      this.text = this.textarea.value;
      this.emitDraft();
      this.scheduleRender();
    });

    for (const button of this.insertButtons) {
      button.addEventListener('click', () => {
        const kind = button.dataset.insert;
        if (kind === 'q') {
          this.insertSnippet('Q.1 ');
        } else if (kind === 'ans') {
          this.insertSnippet('Ans: ');
        } else if (kind === 'heading') {
          this.insertSnippet('# ');
        }
      });
    }

    const boldButton = query<HTMLButtonElement>(this.host, '[data-bold]');
    boldButton.addEventListener('click', () => this.applyBold());
    this.textarea.addEventListener('keydown', (event) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'b'
      ) {
        event.preventDefault();
        this.applyBold();
      }
    });

    this.prevButton.addEventListener('click', () => {
      if (this.pageIndex > 0) {
        this.pageIndex -= 1;
        this.updatePager();
        if (this.stage) this.stage.scrollTo(0, 0);
        this.scheduleRender();
      }
    });
    this.nextButton.addEventListener('click', () => {
      if (this.pageIndex < this.pageCount - 1) {
        this.pageIndex += 1;
        this.updatePager();
        if (this.stage) this.stage.scrollTo(0, 0);
        this.scheduleRender();
      }
    });
    const stepZoom = (delta: number): void => {
      const next = stepZoomMode(this.zoomMode, delta);
      if (next === this.zoomMode) return;
      this.zoomMode = next;
      this.updateZoomButton();
      if (this.stage) this.stage.scrollTo(0, 0);
      this.scheduleDraw();
    };
    this.zoomButton.addEventListener('click', () => {
      this.zoomMode = 'fit';
      this.updateZoomButton();
      if (this.stage) this.stage.scrollTo(0, 0);
      this.scheduleDraw();
    });
    this.zoomInButton.addEventListener('click', () => stepZoom(1));
    this.zoomOutButton.addEventListener('click', () => stepZoom(-1));

    // Drag-to-pan on the stage when zoomed in.
    let panning = false;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let startScrollTop = 0;
    this.stage.addEventListener('mousedown', (event) => {
      if (this.zoomMode === 'fit') return;
      if (event.button !== 0) return;
      panning = true;
      startX = event.clientX;
      startY = event.clientY;
      startScrollLeft = this.stage.scrollLeft;
      startScrollTop = this.stage.scrollTop;
      this.stage.style.cursor = 'grabbing';
      event.preventDefault();
    });
    window.addEventListener('mousemove', (event) => {
      if (!panning) return;
      this.stage.scrollLeft = startScrollLeft - (event.clientX - startX);
      this.stage.scrollTop = startScrollTop - (event.clientY - startY);
    });
    const endPan = (): void => {
      if (!panning) return;
      panning = false;
      this.stage.style.cursor = '';
    };
    window.addEventListener('mouseup', endPan);
    window.addEventListener('mouseleave', endPan);

    // Ctrl/Cmd + wheel zooms in/out.
    this.stage.addEventListener(
      'wheel',
      (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        stepZoom(event.deltaY < 0 ? 1 : -1);
      },
      { passive: false },
    );

    this.drawerToggle.addEventListener('click', () => {
      const open = this.drawer.dataset.open !== 'true';
      this.drawer.dataset.open = String(open);
      this.drawerToggle.setAttribute('aria-expanded', String(open));
    });

    for (const button of this.penButtons) {
      button.addEventListener('click', () => {
        const pen = button.dataset.pen;
        if (pen === 'ballpoint' || pen === 'gel') {
          this.setRealism({ penType: pen });
        }
      });
    }

    this.primaryInk.addEventListener('input', () => {
      this.setRealism({ primaryInkHex: this.primaryInk.value });
    });
    this.headingInk.addEventListener('input', () => {
      this.setRealism({ headingInkHex: this.headingInk.value });
    });

    this.scaleRange.addEventListener('input', () => {
      const value = Number(this.scaleRange.value);
      if (Number.isFinite(value)) {
        this.setRealism({ fontScale: value });
      }
    });
    this.messRange.addEventListener('input', () => {
      const value = Number(this.messRange.value);
      if (Number.isFinite(value)) {
        this.setRealism({ glyphPerturbStrength: value / 100 });
      }
    });
    this.driftRange.addEventListener('input', () => {
      const value = Number(this.driftRange.value);
      if (Number.isFinite(value)) {
        this.setRealism({ baselineDrift: value / 100 });
      }
    });
    this.scratchRange.addEventListener('input', () => {
      const value = Number(this.scratchRange.value);
      if (Number.isFinite(value)) {
        this.setRealism({ scratchOutFrequency: value / 100 });
      }
    });
    this.cameraRange.addEventListener('input', () => {
      const value = Number(this.cameraRange.value);
      if (Number.isFinite(value)) {
        this.setRealism({ cameraVariance: value / 100 });
      }
    });
    this.scannerSelect.addEventListener('change', () => {
      const value = this.scannerSelect.value;
      if (value === 'natural' || value === 'camscanner_crisp' || value === 'none') {
        this.setRealism({ scannerLutPreset: value });
      }
    });

    this.rerollButton.addEventListener('click', () => {
      const nextSeed =
        (Math.imul(this.realism.seed, 1664525) + 1013904223) >>> 0;
      this.setRealism({ seed: nextSeed });
    });
  }

  private insertSnippet(snippet: string): void {
    const textarea = this.textarea;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.setRangeText(snippet, start, end, 'end');
    textarea.focus();
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Wraps/unwraps the selection in `**…**`, or inserts a bold placeholder. */
  private applyBold(): void {
    const textarea = this.textarea;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const value = textarea.value;
    const selected = value.slice(start, end);

    if (selected.length === 0) {
      const placeholder = 'bold text';
      textarea.setRangeText(`**${placeholder}**`, start, end, 'end');
      textarea.setSelectionRange(start + 2, start + 2 + placeholder.length);
    } else if (selected.length >= 4 && selected.startsWith('**') && selected.endsWith('**')) {
      const inner = selected.slice(2, -2);
      textarea.setRangeText(inner, start, end, 'end');
      textarea.setSelectionRange(start, start + inner.length);
    } else if (
      value.slice(start - 2, start) === '**' &&
      value.slice(end, end + 2) === '**'
    ) {
      textarea.setRangeText(selected, start - 2, end + 2, 'end');
      textarea.setSelectionRange(start - 2, start - 2 + selected.length);
    } else {
      textarea.setRangeText(`**${selected}**`, start, end, 'end');
      textarea.setSelectionRange(start + 2, end + 2);
    }

    textarea.focus();
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /* ----------------------------------------------------------------------- */
  /* Realism                                                                 */
  /* ----------------------------------------------------------------------- */

  private setRealism(patch: Partial<RealismConfig>): void {
    this.realism = normalizeRealism({ ...this.realism, ...patch });
    this.syncRealismUi();
    this.emitDraft();
    this.scheduleRender();
  }

  private syncRealismUi(): void {
    const realism = this.realism;
    for (const button of this.penButtons) {
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.pen === realism.penType),
      );
    }
    this.primaryInk.value = realism.primaryInkHex;
    this.headingInk.value = realism.headingInkHex;
    this.primaryInkValue.textContent = realism.primaryInkHex;
    this.headingInkValue.textContent = realism.headingInkHex;
    this.fontPicker?.setInkColor(realism.primaryInkHex);
    this.scaleRange.value = realism.fontScale.toFixed(2);
    this.scaleValue.textContent = `${realism.fontScale.toFixed(2)}×`;
    this.messRange.value = String(Math.round(realism.glyphPerturbStrength * 100));
    this.messValue.textContent = `${Math.round(realism.glyphPerturbStrength * 100)}%`;
    this.driftRange.value = String(Math.round(realism.baselineDrift * 100));
    this.driftValue.textContent = `${Math.round(realism.baselineDrift * 100)}%`;
    this.scratchRange.value = String(Math.round(realism.scratchOutFrequency * 100));
    this.scratchValue.textContent = `${Math.round(realism.scratchOutFrequency * 100)}%`;
    this.cameraRange.value = String(Math.round(realism.cameraVariance * 100));
    this.cameraValue.textContent = `${Math.round(realism.cameraVariance * 100)}%`;
    this.scannerSelect.value = realism.scannerLutPreset;
    this.seedValue.textContent = String(realism.seed);
    this.drawerSummary.textContent = `${
      realism.penType === 'gel' ? 'Gel' : 'Ballpoint'
    } · Seed ${realism.seed}`;
  }

  /* ----------------------------------------------------------------------- */
  /* Rendering                                                               */
  /* ----------------------------------------------------------------------- */

  private emitDraft(): void {
    this.options.onDraftChange?.(this.getDraft());
  }

  private status(message: string, tone: 'info' | 'warn' | 'error' = 'info'): void {
    this.options.onStatus?.(message, tone);
  }

  private scheduleRender(delay = REDRAW_DELAY_MS): void {
    if (this.destroyed) {
      return;
    }
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
    }
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      this.renderNow();
    }, delay);
  }

  private async renderNow(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }

    const template = this.template;
    const bitmaps = this.bitmaps;
    if (!template || bitmaps.length === 0) {
      this.pageCanvas = null;
      this.pageCount = 1;
      this.pageIndex = 0;
      this.updateSheetHeader();
      this.updatePager();
      this.clearPreviewSurface();
      this.showEmpty(
        'No sheet selected',
        'Choose a sheet template in the top bar to start the preview.',
      );
      return;
    }

    const font = this.font;
    if (!font) {
      this.showEmpty(
        this.fontError ? 'No handwriting font' : 'Preparing handwriting font…',
        this.fontError
          ? 'Upload a .ttf or .otf handwriting font on the left to continue.'
          : 'The built-in Kalam profile is still loading.',
      );
      return;
    }

    const calibrations =
      template.pages && template.pages.length > 0
        ? template.pages.map((page) => page.calibration)
        : [template.calibration];
    let pipeline: RenderPipeline;
    try {
      pipeline = await loadPipeline();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not load the rendering pipeline: ${message}`, 'error');
      this.showEmpty('Render failed', message);
      return;
    }

    let pages: PageLayout[];
    try {
      pages = pipeline.layoutDocument({
        text: this.text,
        calibration: calibrations,
        realism: this.realism,
        font,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not lay out this text: ${message}`, 'error');
      this.showEmpty('Layout failed', message);
      return;
    }

    this.pageCount = Math.max(1, pages.length);
    this.pageIndex = clamp(this.pageIndex, 0, this.pageCount - 1);
    const layout: PageLayout =
      pages[this.pageIndex] ?? { pageIndex: this.pageIndex, lines: [] };

    const pageCal = calibrations[this.pageIndex % calibrations.length];
    const sheetBitmap = bitmaps[this.pageIndex % bitmaps.length];
    const width = Math.max(1, Math.round(pageCal.imageWidth));
    const height = Math.max(1, Math.round(pageCal.imageHeight));
    let pageCanvas = this.pageCanvas;
    if (!pageCanvas || pageCanvas.width !== width || pageCanvas.height !== height) {
      pageCanvas = document.createElement('canvas');
      pageCanvas.width = width;
      pageCanvas.height = height;
      this.pageCanvas = pageCanvas;
    }
    const pageCtx = pageCanvas.getContext('2d');
    if (!pageCtx) {
      this.showEmpty('Preview unavailable', 'Canvas 2D is not available in this browser.');
      return;
    }
    pageCtx.setTransform(1, 0, 0, 1, 0, 0);
    pageCtx.clearRect(0, 0, width, height);

    try {
      pipeline.renderPageComposite({
        target: pageCanvas,
        sheet: sheetBitmap,
        calibration: pageCal,
        layout,
        font,
        realism: this.realism,
        pageSeed: pageSeedFor(this.realism.seed, this.pageIndex),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status(`Could not render this page: ${message}`, 'error');
      this.showEmpty('Render failed', message);
      return;
    }

    // Milestone 3: per-page camera variance + scanner LUT on the composited page.
    try {
      const { applyCameraVarianceAndLut } = await import('../engine/cameraVariance');
      this.displayedCanvas = applyCameraVarianceAndLut(pageCanvas, this.pageIndex, this.realism);
    } catch {
      this.displayedCanvas = pageCanvas;
    }

    this.hideEmpty();
    this.updateSheetHeader();
    this.updatePager();
    this.scheduleDraw();
  }

  private scheduleDraw(): void {
    if (this.destroyed || this.drawHandle !== 0) {
      return;
    }
    this.drawHandle = requestAnimationFrame(() => {
      this.drawHandle = 0;
      this.drawPreview();
    });
  }

  private clearPreviewSurface(): void {
    this.previewCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.previewCtx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private drawPreview(): void {
    const pageCanvas = (this.displayedCanvas ?? this.pageCanvas);
    if (!pageCanvas) {
      return;
    }
    const sheetW = Math.max(1, pageCanvas.width);
    const sheetH = Math.max(1, pageCanvas.height);

    // Expanded preview stage whenever in manual zoom (`zoomMode !== 'fit'`)
    // or the effective scale already exceeds the fitted scale.
    const manual = this.zoomMode !== 'fit';

    // Stage padding is 16px on every side; reserve it before fitting.
    const STAGE_PADDING = 16;
    const setExpanded = (on: boolean): void => {
      this.stage.classList.toggle('preview-stage--expanded', on);
      this.stage.dataset.zoomed = on ? 'true' : 'false';
    };
    setExpanded(manual);

    const stageWidth = Math.max(1, this.stage.clientWidth);
    const stageHeight = Math.max(1, this.stage.clientHeight);
    if (stageWidth <= 1 || stageHeight <= 1) {
      return;
    }

    const availableW = Math.max(1, stageWidth - STAGE_PADDING * 2);
    const availableH = Math.max(1, stageHeight - STAGE_PADDING * 2);
    // fitScale: whole sheet visible, zero cropping, computed from live size.
    const fitScale = clamp(Math.min(availableW / sheetW, availableH / sheetH), 0.01, 1000);

    const effectiveScale = manual ? (this.zoomMode as number) : fitScale;
    // Expand when manual zoom OR scale clearly above the fitted scale.
    setExpanded(manual || effectiveScale > fitScale * 1.02);

    const cssWidth = Math.max(1, Math.round(sheetW * effectiveScale));
    const cssHeight = Math.max(1, Math.round(sheetH * effectiveScale));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
    const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));

    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
    }
    // Explicit layout size; never CSS `transform: scale()`.
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;

    const ctx = this.previewCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 12;
    ctx.fillStyle = '#070910';
    ctx.fillRect(0, 0, cssWidth, cssHeight);
    ctx.restore();

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pageCanvas, 0, 0, cssWidth, cssHeight);

    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, cssWidth - 1, cssHeight - 1);
    ctx.restore();
  }

  /* ----------------------------------------------------------------------- */
  /* Header / pager / empty state                                            */
  /* ----------------------------------------------------------------------- */

  private updateSheetHeader(): void {
    const template = this.template;
    if (!template) {
      this.sheetName.textContent = 'No sheet selected';
      this.sheetDetail.textContent = '';
      return;
    }
    const calibration = template.calibration;
    this.sheetName.textContent = calibration.name;
    this.sheetDetail.textContent = `${calibration.imageWidth} × ${calibration.imageHeight} px · ${calibration.lineCount} ruled lines`;
  }

  private updatePager(): void {
    this.pageLabel.textContent = `Page ${this.pageIndex + 1} of ${this.pageCount}`;
    this.prevButton.disabled = this.pageIndex <= 0;
    this.nextButton.disabled = this.pageIndex >= this.pageCount - 1;
  }

  private updateZoomButton(): void {
    const fit = this.zoomMode === 'fit';
    const label = fit ? 'Fit' : `${this.zoomMode}x`;
    this.zoomButton.textContent = label;
    this.zoomButton.title = 'Reset to fit-to-panel';
    this.zoomButton.setAttribute('aria-pressed', String(!fit));
    this.zoomOutButton.disabled = fit;
    this.zoomInButton.disabled =
      !fit && (this.zoomMode as number) >= ZOOM_STEPS[ZOOM_STEPS.length - 1];
    this.stage.dataset.zoomed = fit ? 'false' : 'true';
    this.stage.classList.toggle('preview-stage--expanded', !fit);
  }

  private showEmpty(title: string, message: string): void {
    this.emptyTitle.textContent = title;
    this.emptyMessage.textContent = message;
    this.emptyState.hidden = false;
  }

  private hideEmpty(): void {
    this.emptyState.hidden = true;
  }

  /* Milestone 3: streaming PDF export + font studio hooks --------------- */

  async exportPdf(onProgress?: (progress: { current: number; total: number }) => void): Promise<Blob> {
    const template = this.template;
    if (!template || this.bitmaps.length === 0) throw new Error('No sheet is active.');
    if (!this.font) throw new Error('No handwriting font is loaded.');
    const calibrations =
      template.pages && template.pages.length > 0
        ? template.pages.map((page) => page.calibration)
        : [template.calibration];
    const pipeline = await loadPipeline();
    const pages = pipeline.layoutDocument({
      text: this.text,
      calibration: calibrations,
      realism: this.realism,
      font: this.font,
    });
    const fontBuffer = await this.resolveActiveFontBuffer();
    const sources =
      template.pages && template.pages.length > 0
        ? template.pages
        : [{ imageBlob: template.imageBlob, calibration: template.calibration }];
    const sheetPages = await Promise.all(
      sources.map(async (source) => ({
        sheetBitmap: await createImageBitmap(source.imageBlob),
        calibration: source.calibration,
      })),
    );
    const { exportPdf } = await import('../engine/pdfExporter');
    return exportPdf(
      { sheetPages, pages, fontBuffer, realism: { ...this.realism } },
      onProgress,
    );
  }

  /** Buffer for the active font: catalog cache, custom profile or fallback. */
  private async resolveActiveFontBuffer(): Promise<ArrayBuffer> {
    const cached = this.catalogBuffers.get(this.activeFontId);
    if (cached) {
      return cached.slice(0);
    }
    const profile = this.fonts.find((entry) => entry.id === this.activeFontId);
    if (profile) {
      return profile.fontBuffer.slice(0);
    }
    if (getCatalogFont(this.activeFontId)) {
      return loadCatalogFontBuffer(this.activeFontId);
    }
    const response = await fetch(BUILT_IN_FONT_URL);
    return response.arrayBuffer();
  }

  async refreshFonts(selectId?: string): Promise<void> {
    await this.initializeFonts();
    if (
      selectId &&
      (this.fonts.some((profile) => profile.id === selectId) ||
        getCatalogFont(selectId))
    ) {
      await this.handleFontChange(selectId);
    }
  }

  async selectFont(id: string): Promise<void> {
    await this.handleFontChange(id);
  }
}
