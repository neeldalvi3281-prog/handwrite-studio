import type { CornerPoints } from 'scanic';
import type { PageCalibration, SavedSheetTemplate } from '../types';
import {
  canvasToJpegBlob,
  clamp,
  containRect,
  createCanvas,
  roundTo,
} from '../engine/canvas';
import {
  detectCalibration,
  maxLineCount,
  normalizeCalibration,
  type DetectionDiagnostics,
} from '../engine/calibration';
import {
  getFactoryCalibration,
  SHEET_JPEG_QUALITY,
} from '../engine/defaultSheets';
import {
  flattenAuto,
  flattenManual,
  loadSheetPhoto,
  validateCorners,
  type FlattenOutcome,
  type SheetPhoto,
} from '../engine/scanner';
import { saveSheet } from '../storage/db';

/**
 * Interactive sheet calibration modal (FR-1.4).
 *
 * Upload flow: decode -> lazy scanic auto-flatten -> 600 px auto-detection ->
 * calibration overlay. "Adjust 4 Corners" swaps to a draggable corner editor on
 * the raw photo; re-warping re-runs detection.
 *
 * Built-in edit flow: the stored JPEG is reused byte-for-byte (no re-encode) and
 * only the `PageCalibration` is written back, optionally reset to factory values.
 */

type CornerKey = keyof CornerPoints;
type GeometryKey =
  | 'topOffsetPx'
  | 'lineHeightPx'
  | 'lineCount'
  | 'marginXPx'
  | 'rightPaddingPx';
type ViewMode = 'calibrate' | 'corners';
type BannerTone = 'info' | 'warn' | 'error';

export type CalibrationMode =
  | { kind: 'upload'; file: File }
  | { kind: 'calibrate'; template: SavedSheetTemplate };

export interface CalibrationModalOptions {
  mode: CalibrationMode;
  onSaved: (template: SavedSheetTemplate) => void;
  onClose?: () => void;
  notify?: (message: string, tone?: 'info' | 'warn' | 'error') => void;
}

interface FieldSpec {
  key: GeometryKey;
  label: string;
  unit: string;
  step: number;
  min: (calibration: PageCalibration) => number;
  max: (calibration: PageCalibration) => number;
}

interface FieldControl {
  spec: FieldSpec;
  range: HTMLInputElement;
  number: HTMLInputElement;
}

const FIELD_SPECS: readonly FieldSpec[] = [
  {
    key: 'topOffsetPx',
    label: 'Top offset',
    unit: 'px',
    step: 1,
    min: () => 0,
    max: (calibration) => Math.max(0, Math.floor(calibration.imageHeight * 0.5)),
  },
  {
    key: 'lineHeightPx',
    label: 'Line spacing',
    unit: 'px',
    step: 0.5,
    min: () => 8,
    max: (calibration) => Math.max(9, Math.floor(calibration.imageHeight * 0.15)),
  },
  {
    key: 'lineCount',
    label: 'Writable lines',
    unit: '',
    step: 1,
    min: () => 1,
    max: (calibration) => maxLineCount(calibration),
  },
  {
    key: 'marginXPx',
    label: 'Left margin',
    unit: 'px',
    step: 1,
    min: () => 0,
    max: (calibration) => Math.floor(calibration.imageWidth * 0.5),
  },
  {
    key: 'rightPaddingPx',
    label: 'Right padding',
    unit: 'px',
    step: 1,
    min: () => 0,
    max: (calibration) => Math.floor(calibration.imageWidth * 0.3),
  },
];

const CORNER_KEYS: readonly CornerKey[] = [
  'topLeft',
  'topRight',
  'bottomRight',
  'bottomLeft',
];

function requireElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Calibration modal is missing the "${selector}" element.`);
  }
  return element;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function nameFromFile(file: File): string {
  const base = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return (base || 'My Assignment Sheet').slice(0, 64);
}

export class CalibrationModal {
  private readonly options: CalibrationModalOptions;
  private readonly root: HTMLDivElement;
  private readonly dialog: HTMLDivElement;
  private readonly stage: HTMLCanvasElement;
  private readonly stageCtx: CanvasRenderingContext2D;
  private readonly surface: HTMLDivElement;
  private readonly busyOverlay: HTMLDivElement;
  private readonly busyMessage: HTMLSpanElement;
  private readonly banner: HTMLDivElement;
  private readonly hint: HTMLParagraphElement;
  private readonly nameInput: HTMLInputElement;
  private readonly fieldsHost: HTMLDivElement;
  private readonly detectionLabel: HTMLParagraphElement;
  private readonly cornersButton: HTMLButtonElement;
  private readonly autoButton: HTMLButtonElement;
  private readonly rewarpButton: HTMLButtonElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly saveButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly titleElement: HTMLHeadingElement;
  private readonly subtitleElement: HTMLParagraphElement;
  private readonly stepFlatten: HTMLSpanElement;
  private readonly stepCalibrate: HTMLSpanElement;

  private readonly fields: FieldControl[] = [];
  private resizeObserver: ResizeObserver | null = null;
  private drawHandle = 0;
  private destroyed = false;

  private source: SheetPhoto | null = null;
  private corners: CornerPoints | null = null;
  private workingCanvas: HTMLCanvasElement | null = null;
  private existingBlob: Blob | null = null;
  private calibration: PageCalibration | null = null;
  private diagnostics: DetectionDiagnostics | null = null;
  private bannerNote: { tone: BannerTone; message: string } | null = null;
  private factoryCalibration: PageCalibration | null = null;
  private activeTemplate: SavedSheetTemplate | null = null;
  private view: ViewMode = 'calibrate';
  private dragging: CornerKey | null = null;
  private busy = false;
  private saving = false;
  private cornerRect = { x: 0, y: 0, width: 1, height: 1, scale: 1 };

  constructor(options: CalibrationModalOptions) {
    this.options = options;

    this.root = document.createElement('div');
    this.root.className = 'modal-backdrop';
    this.root.innerHTML = `
      <div class="cal-modal" role="dialog" aria-modal="true" aria-labelledby="calibration-title" tabindex="-1" data-view="calibrate">
        <header class="cal-head">
          <div class="cal-heading">
            <span class="eyebrow">Sheet studio</span>
            <h2 id="calibration-title"></h2>
            <p class="cal-subtitle"></p>
          </div>
          <button type="button" class="icon-button" data-close aria-label="Close calibration">&times;</button>
        </header>
        <div class="cal-body">
          <section class="cal-stage" aria-label="Sheet preview">
            <div class="stage-bar">
              <div class="step-pills">
                <span class="step-pill" data-step="flatten"><i>1</i> Flatten</span>
                <span class="step-pill" data-step="calibrate"><i>2</i> Calibrate</span>
              </div>
              <div class="stage-actions">
                <button type="button" class="button button-ghost button-small" data-auto hidden>Auto-detect edges</button>
                <button type="button" class="button button-ghost button-small" data-rewarp hidden>Re-warp &amp; detect</button>
                <button type="button" class="button button-ghost button-small" data-corners hidden>Adjust 4 Corners</button>
              </div>
            </div>
            <div class="stage-surface" data-surface>
              <canvas data-stage></canvas>
              <div class="stage-busy" data-busy hidden>
                <span class="spinner"></span>
                <span data-busy-message>Working&hellip;</span>
              </div>
              <div class="stage-banner" data-banner hidden></div>
            </div>
            <p class="stage-hint" data-hint></p>
          </section>
          <aside class="cal-controls">
            <div class="control-scroll">
              <div class="panel-section">
                <label class="field-label" for="cal-name">Sheet name</label>
                <input type="text" id="cal-name" class="text-input" data-name maxlength="64" autocomplete="off" spellcheck="false" placeholder="Untitled Sheet">
              </div>
              <div class="panel-section">
                <div class="section-title">Page geometry</div>
                <div class="fields" data-fields></div>
              </div>
              <div class="panel-section">
                <div class="section-title">Overlay legend</div>
                <div class="legend">
                  <span><i class="dot dot-line"></i>Ruled lines</span>
                  <span><i class="dot dot-margin"></i>Margin</span>
                  <span><i class="dot dot-padding"></i>Right padding</span>
                  <span><i class="dot dot-header"></i>Header zone</span>
                </div>
                <p class="cal-note" data-detection></p>
              </div>
            </div>
            <div class="cal-footer">
              <button type="button" class="button button-ghost button-small" data-reset hidden>Reset to Default</button>
              <div class="footer-spacer"></div>
              <button type="button" class="button button-ghost" data-cancel>Cancel</button>
              <button type="button" class="button button-primary" data-save>Save Sheet Template</button>
            </div>
          </aside>
        </div>
      </div>
    `;

    this.dialog = requireElement<HTMLDivElement>(this.root, '.cal-modal');
    this.stage = requireElement<HTMLCanvasElement>(this.root, '[data-stage]');
    const stageContext = this.stage.getContext('2d');
    if (!stageContext) {
      throw new Error('Canvas 2D is not available.');
    }
    this.stageCtx = stageContext;
    this.surface = requireElement<HTMLDivElement>(this.root, '[data-surface]');
    this.busyOverlay = requireElement<HTMLDivElement>(this.root, '[data-busy]');
    this.busyMessage = requireElement<HTMLSpanElement>(this.root, '[data-busy-message]');
    this.banner = requireElement<HTMLDivElement>(this.root, '[data-banner]');
    this.hint = requireElement<HTMLParagraphElement>(this.root, '[data-hint]');
    this.nameInput = requireElement<HTMLInputElement>(this.root, '[data-name]');
    this.fieldsHost = requireElement<HTMLDivElement>(this.root, '[data-fields]');
    this.detectionLabel = requireElement<HTMLParagraphElement>(this.root, '[data-detection]');
    this.cornersButton = requireElement<HTMLButtonElement>(this.root, '[data-corners]');
    this.autoButton = requireElement<HTMLButtonElement>(this.root, '[data-auto]');
    this.rewarpButton = requireElement<HTMLButtonElement>(this.root, '[data-rewarp]');
    this.resetButton = requireElement<HTMLButtonElement>(this.root, '[data-reset]');
    this.saveButton = requireElement<HTMLButtonElement>(this.root, '[data-save]');
    this.cancelButton = requireElement<HTMLButtonElement>(this.root, '[data-cancel]');
    this.closeButton = requireElement<HTMLButtonElement>(this.root, '[data-close]');
    this.titleElement = requireElement<HTMLHeadingElement>(this.root, '#calibration-title');
    this.subtitleElement = requireElement<HTMLParagraphElement>(this.root, '.cal-subtitle');
    this.stepFlatten = requireElement<HTMLSpanElement>(this.root, '[data-step="flatten"]');
    this.stepCalibrate = requireElement<HTMLSpanElement>(this.root, '[data-step="calibrate"]');

    this.titleElement.textContent =
      options.mode.kind === 'upload' ? 'Upload assignment sheet' : 'Calibrate sheet';
    this.subtitleElement.textContent =
      options.mode.kind === 'upload'
        ? 'Flatten the photo, verify the ruling, then save it as a reusable template.'
        : 'Fine-tune the ruling and margin for this template. The paper itself is untouched.';

    this.buildFields();
    this.bindEvents();
  }

  open(): void {
    document.body.append(this.root);
    document.body.classList.add('modal-open');
    this.resizeObserver = new ResizeObserver(() => this.scheduleDraw());
    this.resizeObserver.observe(this.surface);
    this.setBusy('Preparing sheet…');
    this.updateInteractivity();
    this.dialog.focus();
    void this.initialize();
  }

  close(): void {
    if (this.busy || this.saving) {
      return;
    }
    this.destroy();
    this.options.onClose?.();
  }

  private destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.drawHandle !== 0) {
      cancelAnimationFrame(this.drawHandle);
      this.drawHandle = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    document.removeEventListener('keydown', this.handleKeyDown);
    document.body.classList.remove('modal-open');
    this.root.remove();
  }

  /* ----------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ----------------------------------------------------------------------- */

  private async initialize(): Promise<void> {
    try {
      if (this.options.mode.kind === 'upload') {
        const file = this.options.mode.file;
        this.nameInput.value = nameFromFile(file);
        this.setBusy('Reading photo…');
        const photo = await loadSheetPhoto(file);
        this.source = photo;
        this.corners = photo.corners;
        this.setBusy('Detecting sheet edges…');
        this.updateInteractivity();
        await nextFrame();
        const outcome = await flattenAuto(photo);
        await this.applyFlatten(outcome, true);
        return;
      }

      const template = this.options.mode.template;
      this.activeTemplate = template;
      this.existingBlob = template.imageBlob;
      this.calibration = { ...template.calibration };
      this.factoryCalibration = template.isBuiltIn
        ? getFactoryCalibration(template.calibration.id)
        : null;
      this.resetButton.hidden = this.factoryCalibration === null;

      this.setBusy('Opening sheet…');
      const bitmap = await createImageBitmap(template.imageBlob);
      const { canvas, ctx } = createCanvas(bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      this.workingCanvas = canvas;
      this.nameInput.value = this.calibration.name;
      this.setBusy(null);
      this.syncInputs();
      this.updateDetectionSummary();
      this.setView('calibrate');
      this.scheduleDraw();
    } catch (error) {
      this.showFailure(error);
    }
  }

  private async applyFlatten(outcome: FlattenOutcome, runDetection: boolean): Promise<void> {
    this.workingCanvas = outcome.canvas;
    this.corners = outcome.corners;
    this.view = 'calibrate';
    const flattenNote =
      outcome.usedFallback || outcome.usedLocalWarp ? outcome.message : null;
    if (flattenNote) {
      this.showBanner('warn', flattenNote);
    } else {
      this.clearBanner();
    }
    this.setView('calibrate');
    this.scheduleDraw();
    this.updateInteractivity();

    if (!runDetection) {
      return;
    }

    this.setBusy('Detecting ruled lines…');
    await nextFrame();
    try {
      const name = this.nameInput.value.trim() || 'My Assignment Sheet';
      const result = detectCalibration(
        outcome.canvas,
        outcome.canvas.width,
        outcome.canvas.height,
        name,
      );
      this.calibration = result.calibration;
      this.diagnostics = result.diagnostics;
      this.nameInput.value = result.calibration.name;
      this.syncInputs();
      this.updateDetectionSummary();
      if (result.diagnostics.confidence === 'low') {
        this.showBanner(
          'warn',
          flattenNote
            ? `${flattenNote} Check the green lines and adjust the sliders.`
            : 'Ruling detection was uncertain. Check the green lines and adjust the sliders.',
        );
      }
    } finally {
      this.setBusy(null);
      this.scheduleDraw();
      this.updateInteractivity();
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Controls                                                                */
  /* ----------------------------------------------------------------------- */

  private buildFields(): void {
    for (const spec of FIELD_SPECS) {
      const row = document.createElement('div');
      row.className = 'field';

      const head = document.createElement('div');
      head.className = 'field-head';

      const label = document.createElement('label');
      label.className = 'field-label';
      label.htmlFor = `cal-${spec.key}`;
      label.textContent = spec.label;

      const numberWrap = document.createElement('div');
      numberWrap.className = 'number-wrap';
      const number = document.createElement('input');
      number.type = 'number';
      number.id = `cal-${spec.key}`;
      number.className = 'number-input';
      number.step = String(spec.step);
      number.inputMode = 'decimal';
      const unit = document.createElement('span');
      unit.className = 'unit';
      unit.textContent = spec.unit;
      numberWrap.append(number, unit);

      head.append(label, numberWrap);

      const range = document.createElement('input');
      range.type = 'range';
      range.className = 'range-input';
      range.step = String(spec.step);
      range.setAttribute('aria-label', spec.label);

      row.append(head, range);
      this.fieldsHost.append(row);
      this.fields.push({ spec, range, number });

      number.addEventListener('input', () => {
        if (number.value.trim() === '') {
          return;
        }
        this.applyFieldValue(spec.key, Number(number.value));
      });
      number.addEventListener('change', () => {
        this.syncInputs();
        this.scheduleDraw();
      });
      range.addEventListener('input', () => {
        this.applyFieldValue(spec.key, Number(range.value));
      });
      range.addEventListener('change', () => this.syncInputs());
    }
  }

  private bindEvents(): void {
    this.closeButton.addEventListener('click', () => this.close());
    this.cancelButton.addEventListener('click', () => this.close());
    this.root.addEventListener('pointerdown', (event) => {
      if (event.target === this.root) {
        this.close();
      }
    });

    this.nameInput.addEventListener('input', () => {
      if (this.calibration) {
        this.calibration.name = this.nameInput.value;
      }
    });

    this.cornersButton.addEventListener('click', () => {
      if (this.view === 'corners') {
        this.setView('calibrate');
      } else if (this.source) {
        this.setView('corners');
      }
    });

    this.autoButton.addEventListener('click', () => {
      void this.handleAutoDetect();
    });
    this.rewarpButton.addEventListener('click', () => {
      void this.handleRewarp();
    });
    this.resetButton.addEventListener('click', () => this.handleReset());
    this.saveButton.addEventListener('click', () => {
      void this.handleSave();
    });

    this.stage.addEventListener('pointerdown', this.handlePointerDown);
    this.stage.addEventListener('pointermove', this.handlePointerMove);
    this.stage.addEventListener('pointerup', this.handlePointerUp);
    this.stage.addEventListener('pointercancel', this.handlePointerUp);
    document.addEventListener('keydown', this.handleKeyDown);
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !this.busy && !this.saving) {
      event.preventDefault();
      this.close();
    }
  };

  private applyFieldValue(key: GeometryKey, value: number): void {
    if (!this.calibration || !Number.isFinite(value)) {
      return;
    }
    const next: PageCalibration = { ...this.calibration, [key]: value };
    if (key === 'topOffsetPx') {
      next.headerZoneBottomPx = value;
    }
    this.calibration = normalizeCalibration(next);
    this.syncInputs(true);
    this.scheduleDraw();
    this.updateGeometryHint();
  }

  private syncInputs(skipFocusedNumber = false): void {
    if (!this.calibration) {
      return;
    }
    const calibration = this.calibration;
    for (const field of this.fields) {
      const min = field.spec.min(calibration);
      const max = Math.max(min, field.spec.max(calibration));
      const value = calibration[field.spec.key];
      field.range.min = String(min);
      field.range.max = String(max);
      field.number.min = String(min);
      field.number.max = String(max);
      field.range.value = String(value);
      if (!(skipFocusedNumber && document.activeElement === field.number)) {
        field.number.value = String(roundTo(value, 1));
      }
    }
    this.updateDetectionSummary();
  }

  private updateGeometryHint(): void {
    if (!this.calibration) {
      return;
    }
    const calibration = this.calibration;
    this.detectionLabel.dataset.dirty = 'true';
    this.detectionLabel.textContent = [
      `${calibration.lineCount} writable lines`,
      `${roundTo(calibration.lineHeightPx, 1)} px spacing`,
      `${calibration.marginXPx} px margin`,
      `${calibration.rightPaddingPx} px right padding`,
    ].join(' · ');
  }

  private updateDetectionSummary(): void {
    if (!this.calibration) {
      return;
    }
    const calibration = this.calibration;
    const diagnostics = this.diagnostics;
    const metrics = [
      `${calibration.lineCount} lines`,
      `${roundTo(calibration.lineHeightPx, 1)} px spacing`,
      `${calibration.marginXPx} px margin`,
    ];
    let prefix = 'Manual calibration';
    if (diagnostics) {
      prefix =
        diagnostics.confidence === 'high'
          ? 'Auto-calibration looks solid'
          : diagnostics.confidence === 'medium'
            ? 'Auto-calibration is approximate'
            : 'Auto-calibration was uncertain';
      if (diagnostics.usedMarginFallback) {
        metrics.push('margin at 12% fallback');
      }
    }
    this.detectionLabel.dataset.dirty = 'false';
    this.detectionLabel.textContent = `${prefix} — ${metrics.join(' · ')}.`;
  }

  private setView(view: ViewMode): void {
    this.view = view;
    this.dialog.dataset.view = view;
    const cornerView = view === 'corners';
    this.root.dataset.dragging = 'false';
    this.cornersButton.hidden = this.source === null;
    this.cornersButton.textContent = cornerView ? 'Back to calibration' : 'Adjust 4 Corners';
    this.autoButton.hidden = !cornerView || this.source === null;
    this.rewarpButton.hidden = !cornerView || this.source === null;
    this.stepFlatten.classList.toggle('is-active', cornerView);
    this.stepCalibrate.classList.toggle('is-active', !cornerView);
    this.hint.textContent = cornerView
      ? 'Drag the four handles onto the sheet corners, then click “Re-warp & detect”.'
      : 'Move the sliders — the overlay redraws immediately. Save when the green lines and red margin match the paper.';
    this.updateInteractivity();
    this.banner.hidden = cornerView || this.bannerNote === null;
    this.scheduleDraw();
  }

  private updateInteractivity(): void {
    const locked = this.busy || this.saving;
    const cornerView = this.view === 'corners';
    const ready = this.workingCanvas !== null && this.calibration !== null;

    this.closeButton.disabled = locked;
    this.cancelButton.disabled = locked;
    this.saveButton.disabled = locked || cornerView || !ready;
    this.cornersButton.disabled = locked || this.source === null;
    this.autoButton.disabled = locked;
    this.rewarpButton.disabled = locked;
    this.resetButton.disabled = locked || cornerView;
    this.nameInput.disabled = locked || cornerView;

    for (const field of this.fields) {
      field.range.disabled = locked || cornerView;
      field.number.disabled = locked || cornerView;
    }
  }

  private setBusy(message: string | null): void {
    this.busy = message !== null;
    this.busyOverlay.hidden = !this.busy;
    if (message !== null) {
      this.busyMessage.textContent = message;
    }
    this.updateInteractivity();
  }

  private showBanner(tone: BannerTone, message: string): void {
    this.bannerNote = { tone, message };
    this.banner.hidden = this.view === 'corners';
    this.banner.className = `stage-banner is-${tone}`;
    this.banner.textContent = message;
  }

  private clearBanner(): void {
    this.bannerNote = null;
    this.banner.hidden = true;
    this.banner.textContent = '';
    this.banner.className = 'stage-banner';
  }

  private showFailure(error: unknown): void {
    this.setBusy(null);
    const message = error instanceof Error ? error.message : String(error);
    this.showBanner('error', `Could not prepare this sheet: ${message}`);
    this.hint.textContent = 'Close the dialog and try another image, or open a built-in sheet.';
    this.saveButton.disabled = true;
    this.scheduleDraw();
  }

  /* ----------------------------------------------------------------------- */
  /* Corner editing                                                          */
  /* ----------------------------------------------------------------------- */

  private async handleAutoDetect(): Promise<void> {
    if (!this.source || this.busy) {
      return;
    }
    this.clearBanner();
    this.setBusy('Detecting sheet edges…');
    await nextFrame();
    try {
      const outcome = await flattenAuto(this.source);
      this.corners = outcome.corners;
      await this.applyFlatten(outcome, true);
    } catch (error) {
      this.showFailure(error);
    } finally {
      this.setBusy(null);
      this.updateInteractivity();
    }
  }

  private async handleRewarp(): Promise<void> {
    if (!this.source || !this.corners || this.busy) {
      return;
    }
    const problem = validateCorners(this.corners, this.source.width, this.source.height);
    if (problem) {
      this.showBanner('error', problem);
      return;
    }
    this.clearBanner();
    this.setBusy('Re-warping sheet…');
    await nextFrame();
    try {
      const outcome = await flattenManual(this.source, this.corners);
      await this.applyFlatten(outcome, true);
    } catch (error) {
      this.showFailure(error);
    } finally {
      this.setBusy(null);
      this.updateInteractivity();
    }
  }

  private cornerScreenPoints(): Array<{ key: CornerKey; x: number; y: number }> {
    if (!this.corners) {
      return [];
    }
    return CORNER_KEYS.map((key) => {
      const point = this.corners![key];
      return {
        key,
        x: this.cornerRect.x + point.x * this.cornerRect.scale,
        y: this.cornerRect.y + point.y * this.cornerRect.scale,
      };
    });
  }

  private pointerPosition(event: PointerEvent): { x: number; y: number } {
    const bounds = this.stage.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (this.view !== 'corners' || !this.source || this.busy) {
      return;
    }
    const position = this.pointerPosition(event);
    let closest: { key: CornerKey; distance: number } | null = null;
    for (const handle of this.cornerScreenPoints()) {
      const distance = Math.hypot(handle.x - position.x, handle.y - position.y);
      if (distance <= 26 && (!closest || distance < closest.distance)) {
        closest = { key: handle.key, distance };
      }
    }
    if (!closest) {
      return;
    }
    event.preventDefault();
    this.dragging = closest.key;
    this.root.dataset.dragging = 'true';
    this.stage.setPointerCapture(event.pointerId);
    this.updateCornerHandle(closest.key, position);
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (!this.dragging || this.view !== 'corners') {
      return;
    }
    event.preventDefault();
    this.updateCornerHandle(this.dragging, this.pointerPosition(event));
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (!this.dragging) {
      return;
    }
    this.dragging = null;
    this.root.dataset.dragging = 'false';
    if (this.stage.hasPointerCapture(event.pointerId)) {
      this.stage.releasePointerCapture(event.pointerId);
    }
  };

  private updateCornerHandle(key: CornerKey, screen: { x: number; y: number }): void {
    if (!this.corners || !this.source) {
      return;
    }
    const x = clamp((screen.x - this.cornerRect.x) / this.cornerRect.scale, 0, this.source.width);
    const y = clamp((screen.y - this.cornerRect.y) / this.cornerRect.scale, 0, this.source.height);
    this.corners = { ...this.corners, [key]: { x, y } };
    this.scheduleDraw();
  }

  /* ----------------------------------------------------------------------- */
  /* Saving & reset                                                          */
  /* ----------------------------------------------------------------------- */

  private handleReset(): void {
    if (!this.factoryCalibration || !this.calibration) {
      return;
    }
    this.calibration = { ...this.factoryCalibration };
    this.nameInput.value = this.calibration.name;
    this.syncInputs();
    this.scheduleDraw();
    this.showBanner('info', 'Factory geometry restored. Save to keep this sheet calibrated.');
  }

  private async handleSave(): Promise<void> {
    if (this.busy || this.saving || !this.workingCanvas || !this.calibration) {
      return;
    }
    const name = this.nameInput.value.trim() || 'Untitled Sheet';
    const calibration = normalizeCalibration({
      ...this.calibration,
      name,
      headerZoneBottomPx: this.calibration.topOffsetPx,
    });

    this.saving = true;
    this.setBusy('Saving sheet…');
    this.updateInteractivity();
    try {
      const blob =
        this.existingBlob ??
        (await canvasToJpegBlob(this.workingCanvas, SHEET_JPEG_QUALITY));
      const template: SavedSheetTemplate = {
        calibration,
        imageBlob: blob,
        isBuiltIn: this.activeTemplate?.isBuiltIn === true,
      };
      const result = await saveSheet(template);
      if (!result.persisted) {
        this.options.notify?.(
          'Sheet saved for this session only — browser storage is unavailable.',
          'warn',
        );
      }
      this.options.onSaved(template);
      this.saving = false;
      this.setBusy(null);
      this.destroy();
      this.options.onClose?.();
    } catch (error) {
      this.saving = false;
      this.setBusy(null);
      const message = error instanceof Error ? error.message : String(error);
      this.showBanner('error', `Could not save this sheet: ${message}`);
      this.updateInteractivity();
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Rendering                                                               */
  /* ----------------------------------------------------------------------- */

  private scheduleDraw(): void {
    if (this.drawHandle !== 0 || this.destroyed) {
      return;
    }
    this.drawHandle = requestAnimationFrame(() => {
      this.drawHandle = 0;
      this.draw();
    });
  }

  private draw(): void {
    const width = this.surface.clientWidth;
    const height = this.surface.clientHeight;
    if (width <= 0 || height <= 0) {
      return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (this.stage.width !== pixelWidth || this.stage.height !== pixelHeight) {
      this.stage.width = pixelWidth;
      this.stage.height = pixelHeight;
    }
    this.stage.style.width = `${width}px`;
    this.stage.style.height = `${height}px`;

    const ctx = this.stageCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (this.view === 'corners') {
      this.drawCornerView(ctx, width, height);
    } else {
      this.drawCalibrationView(ctx, width, height);
    }
  }

  private drawCalibrationView(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    if (!this.workingCanvas || !this.calibration) {
      return;
    }
    const padding = 18;
    const rect = containRect(
      this.workingCanvas.width,
      this.workingCanvas.height,
      width - padding * 2,
      height - padding * 2,
    );
    rect.x += padding;
    rect.y += padding;

    // Cheap shadow slab instead of shadowing the scaled bitmap every frame.
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#0a0d14';
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.restore();

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.workingCanvas, rect.x, rect.y, rect.width, rect.height);

    const calibration = this.calibration;
    const scaleX = rect.width / calibration.imageWidth;
    const scaleY = rect.height / calibration.imageHeight;
    const mapY = (value: number): number => rect.y + value * scaleY;
    const mapX = (value: number): number => rect.x + value * scaleX;

    // Header exclusion zone.
    const headerBottom = clamp(mapY(calibration.headerZoneBottomPx), rect.y, rect.y + rect.height);
    if (headerBottom > rect.y + 1) {
      ctx.save();
      ctx.fillStyle = 'rgba(61, 220, 151, 0.10)';
      ctx.fillRect(rect.x, rect.y, rect.width, headerBottom - rect.y);
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = 'rgba(61, 220, 151, 0.7)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rect.x, headerBottom);
      ctx.lineTo(rect.x + rect.width, headerBottom);
      ctx.stroke();
      ctx.setLineDash([]);
      if (headerBottom - rect.y > 26) {
        ctx.fillStyle = 'rgba(61, 220, 151, 0.85)';
        ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText('HEADER EXCLUDED', rect.x + 10, rect.y + 8);
      }
      ctx.restore();
    }

    // Right-padding guide.
    const paddingX = mapX(calibration.imageWidth - calibration.rightPaddingPx);
    if (paddingX > rect.x && paddingX < rect.x + rect.width) {
      ctx.save();
      ctx.fillStyle = 'rgba(122, 162, 247, 0.06)';
      ctx.fillRect(paddingX, rect.y, rect.x + rect.width - paddingX, rect.height);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(122, 162, 247, 0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(paddingX, rect.y);
      ctx.lineTo(paddingX, rect.y + rect.height);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Green ruled lines.
    ctx.save();
    ctx.strokeStyle = 'rgba(61, 220, 151, 0.82)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const maxDrawn = Math.min(calibration.lineCount, 400);
    for (let index = 0; index < maxDrawn; index += 1) {
      const y = mapY(calibration.topOffsetPx + index * calibration.lineHeightPx);
      if (y < rect.y - 0.5 || y > rect.y + rect.height + 0.5) {
        continue;
      }
      const crisp = Math.round(y) + 0.5;
      ctx.moveTo(rect.x, crisp);
      ctx.lineTo(rect.x + rect.width, crisp);
    }
    ctx.stroke();
    ctx.restore();

    // Red margin.
    const marginX = mapX(calibration.marginXPx);
    if (marginX > rect.x && marginX < rect.x + rect.width) {
      ctx.save();
      ctx.strokeStyle = 'rgba(243, 109, 124, 0.95)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(marginX, rect.y);
      ctx.lineTo(marginX, rect.y + rect.height);
      ctx.stroke();
      ctx.fillStyle = 'rgba(243, 109, 124, 0.95)';
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText('MARGIN', marginX + 6, rect.y + 26);
      ctx.restore();
    }

    // Page border.
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.width - 1, rect.height - 1);
    ctx.restore();
  }

  private drawCornerView(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    if (!this.source || !this.corners) {
      return;
    }
    const padding = 16;
    const rect = containRect(
      this.source.width,
      this.source.height,
      width - padding * 2,
      height - padding * 2,
    );
    rect.x += padding;
    rect.y += padding;
    this.cornerRect = rect;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 20;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#0a0d14';
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.restore();

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.source.canvas, rect.x, rect.y, rect.width, rect.height);

    const handles = this.cornerScreenPoints();

    // Dim everything outside the quad.
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    handles.forEach((handle, index) => {
      if (index === 0) {
        ctx.moveTo(handle.x, handle.y);
      } else {
        ctx.lineTo(handle.x, handle.y);
      }
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(4, 8, 16, 0.58)';
    ctx.fill('evenodd');
    ctx.restore();

    // Quad outline.
    ctx.save();
    ctx.strokeStyle = 'rgba(122, 162, 247, 0.95)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    handles.forEach((handle, index) => {
      if (index === 0) {
        ctx.moveTo(handle.x, handle.y);
      } else {
        ctx.lineTo(handle.x, handle.y);
      }
    });
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    // Handles.
    const labels = ['1', '2', '3', '4'];
    handles.forEach((handle, index) => {
      ctx.save();
      ctx.beginPath();
      ctx.arc(handle.x, handle.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(18, 21, 28, 0.92)';
      ctx.fill();
      ctx.strokeStyle = this.dragging === handle.key ? '#3ddc97' : '#7aa2f7';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(handle.x, handle.y, 2, 0, Math.PI * 2);
      ctx.fillStyle = '#e7ebf3';
      ctx.fill();
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(231, 235, 243, 0.9)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(labels[index], handle.x + 13, handle.y - 12);
      ctx.restore();
    });
  }
}
