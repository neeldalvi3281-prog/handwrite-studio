import type { SavedFontProfile } from '../types';
import { saveFont } from '../storage/db';
import {
  downloadCalibrationGridPdf,
  extractCustomFontFromGrid,
} from '../engine/fontForge';

/**
 * Stage 3.2 — Custom Handwriting Font Studio (lazy-loaded).
 *
 * Step 1: download a printable 1-page A4 calibration grid PDF.
 * Step 2: upload a photographed filled grid (scanic flatten + optional
 *         4-corner adjustment), trace, compile `.otf`, preview every traced
 *         glyph on mini canvases, name + save (IndexedDB) and select it.
 */

export interface FontStudioModalOptions {
  onFontSaved?: (fontId: string) => void;
  onStatus?: (message: string, tone?: 'info' | 'warn' | 'error') => void;
}

// Re-export a preview ordering source (populated lazily from fontForge).
const PREVIEW_GLYPHS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,?!;:\'"()-/'.split('');

export class FontStudioModal {
  private readonly options: FontStudioModalOptions;
  private readonly root: HTMLDivElement;
  private readonly dialog: HTMLDivElement;
  private nameInput!: HTMLInputElement;
  private statusEl!: HTMLParagraphElement;
  private previewEl!: HTMLDivElement;
  private saveButton!: HTMLButtonElement;
  private cornersToggle!: HTMLInputElement;
  private cornerInputs!: { el: HTMLInputElement; key: 'x' | 'y' }[];
  private pendingBuffer: ArrayBuffer | null = null;
  private closed = false;

  constructor(options: FontStudioModalOptions = {}) {
    this.options = options;
    this.root = document.createElement('div');
    this.root.className = 'modal-backdrop font-studio-backdrop';
    this.dialog = document.createElement('div');
    this.dialog.className = 'font-studio-modal';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-label', 'Custom Handwriting Font Studio');
    this.root.append(this.dialog);
  }

  open(): void {
    if (this.closed) return;
    this.render();
    document.body.append(this.root);
  }

  close(): void {
    this.closed = true;
    this.root.remove();
  }

  private status(message: string, tone: 'info' | 'warn' | 'error' = 'info'): void {
    if (this.statusEl) this.statusEl.textContent = message;
    this.options.onStatus?.(message, tone);
  }

  private render(): void {
    this.dialog.replaceChildren();

    const header = document.createElement('header');
    header.className = 'font-studio-head';
    const title = document.createElement('h2');
    title.textContent = 'Custom Handwriting Font Studio';
    const sub = document.createElement('p');
    sub.className = 'cal-subtitle';
    sub.textContent = 'Turn a photographed handwriting grid into a reusable .otf font — fully offline.';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => this.close());
    header.append(title, sub, closeBtn);

    // Step 1
    const step1 = document.createElement('section');
    step1.className = 'font-studio-step';
    const step1Title = document.createElement('h3');
    step1Title.textContent = '1 · Print & fill the grid';
    const step1Help = document.createElement('p');
    step1Help.className = 'cal-note';
    step1Help.textContent = 'Download the printable A4 grid, fill every box with a dark black pen on white paper, keep inside the boxes, and align the four corner squares.';
    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'button button-ghost';
    downloadBtn.textContent = 'Download Printable Grid (PDF)';
    downloadBtn.addEventListener('click', () => {
      void downloadCalibrationGridPdf().catch((error) => {
        this.status(error instanceof Error ? error.message : String(error), 'error');
      });
    });
    step1.append(step1Title, step1Help, downloadBtn);

    // Step 2
    const step2 = document.createElement('section');
    step2.className = 'font-studio-step';
    const step2Title = document.createElement('h3');
    step2Title.textContent = '2 · Upload filled grid photo';
    const uploadBtn = document.createElement('button');
    uploadBtn.type = 'button';
    uploadBtn.className = 'button button-ghost';
    uploadBtn.textContent = 'Upload Filled Grid Photo';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/jpeg,image/png,image/webp,image/*';
    fileInput.hidden = true;
    uploadBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) void this.handleFile(file);
    });
    
    // optional 4-corner adjustment
    const cornersWrap = document.createElement('label');
    cornersWrap.className = 'studio-control-head';
    this.cornersToggle = document.createElement('input');
    this.cornersToggle.type = 'checkbox';
    const cornersText = document.createElement('span');
    cornersText.textContent = 'Adjust 4 corners manually';
    cornersWrap.append(this.cornersToggle, cornersText);

    const cornersGrid = document.createElement('div');
    cornersGrid.className = 'font-studio-corners';
    this.cornerInputs = [];
    const cornerOrder = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'] as const;
    for (const corner of cornerOrder) {
      for (const key of ['x', 'y'] as const) {
        const label = document.createElement('label');
        label.className = 'studio-control';
        const span = document.createElement('span');
        span.className = 'studio-control-label';
        span.textContent = `${corner}.${key}`;
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'text-input';
        input.value = key === 'x' ? '0' : '0';
        label.append(span, input);
        cornersGrid.append(label);
        this.cornerInputs.push({ el: input, key });
        void corner;
      }
    }

    step2.append(step2Title, uploadBtn, cornersWrap, cornersGrid, fileInput);

    // Step 3
    const step3 = document.createElement('section');
    step3.className = 'font-studio-step';
    const step3Title = document.createElement('h3');
    step3Title.textContent = '3 · Preview, name & save';
    const nameWrap = document.createElement('label');
    nameWrap.className = 'studio-control';
    const nameLabel = document.createElement('span');
    nameLabel.className = 'studio-control-label';
    nameLabel.textContent = 'Font name';
    this.nameInput = document.createElement('input');
    this.nameInput.type = 'text';
    this.nameInput.className = 'text-input';
    this.nameInput.value = 'My Handwriting';
    this.nameInput.maxLength = 64;
    nameWrap.append(nameLabel, this.nameInput);

    this.previewEl = document.createElement('div');
    this.previewEl.className = 'font-studio-preview';
    this.previewEl.textContent = 'Upload a filled grid to preview traced glyphs.';

    this.saveButton = document.createElement('button');
    this.saveButton.type = 'button';
    this.saveButton.className = 'button button-primary';
    this.saveButton.textContent = 'Save Custom Font';
    this.saveButton.disabled = true;
    this.saveButton.addEventListener('click', () => void this.saveFont());

    step3.append(step3Title, nameWrap, this.previewEl, this.saveButton);

    this.statusEl = document.createElement('p');
    this.statusEl.className = 'font-studio-status cal-note';
    this.statusEl.setAttribute('aria-live', 'polite');

    const footer = document.createElement('footer');
    footer.className = 'cal-footer';
    const spacer = document.createElement('span');
    spacer.className = 'footer-spacer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'button button-ghost';
    cancelBtn.textContent = 'Close';
    cancelBtn.addEventListener('click', () => this.close());
    footer.append(spacer, cancelBtn);

    this.dialog.append(header, step1, step2, step3, this.statusEl, footer);
    
  }

  private async handleFile(file: File): Promise<void> {
    if (file.size === 0) { this.status('That file is empty.', 'error'); return; }
    if (file.type && !file.type.startsWith('image/')) { this.status('Choose an image file.', 'error'); return; }
    this.status('Flattening + tracing grid…');
    try {
      const corners = this.cornersToggle?.checked ? this.readCorners(file) : undefined;
      const fontName = this.nameInput?.value?.trim() || 'My Handwriting';
      const buffer = await extractCustomFontFromGrid(file, fontName, corners);
      this.pendingBuffer = buffer;
      this.saveButton.disabled = false;
      await this.renderPreview(buffer);
      this.status('Traced. Review the glyphs, then Save Custom Font.');
    } catch (error) {
      this.status(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  private readCorners(file: File): { topLeft: {x:number;y:number}; topRight: {x:number;y:number}; bottomRight: {x:number;y:number}; bottomLeft: {x:number;y:number} } | undefined {
    void file;
    const nums = this.cornerInputs.map((c) => Number(c.el.value) || 0);
    // order: topLeft x,y, topRight x,y, bottomRight x,y, bottomLeft x,y
    const [tlx, tly, trx, try_, brx, bry, blx, bly] = nums;
    if (nums.every((n) => n === 0)) return undefined;
    return {
      topLeft: { x: tlx, y: tly },
      topRight: { x: trx, y: try_ },
      bottomRight: { x: brx, y: bry },
      bottomLeft: { x: blx, y: bly },
    };
  }

  private async renderPreview(buffer: ArrayBuffer): Promise<void> {
    const opentype = await import('opentype.js');
    const font = opentype.parse(buffer);
    this.previewEl.replaceChildren();
    for (const ch of PREVIEW_GLYPHS) {
      const cell = document.createElement('div');
      cell.className = 'font-studio-glyph';
      const label = document.createElement('span');
      label.className = 'font-studio-glyph-label';
      label.textContent = ch === ' ' ? '␣' : ch;
      const canvas = document.createElement('canvas');
      canvas.width = 48; canvas.height = 56;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 48, 56);
        ctx.fillStyle = '#111111';
        const glyph = font.charToGlyph(ch);
        const path = glyph.getPath(4, 42, 34);
        path.draw(ctx);
        ctx.fill();
      }
      cell.append(canvas, label);
      this.previewEl.append(cell);
    }
  }

  private async saveFont(): Promise<void> {
    if (!this.pendingBuffer) return;
    const name = (this.nameInput?.value?.trim() || 'My Handwriting').slice(0, 64);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'custom';
    const profile: SavedFontProfile = {
      id: `font_${slug}_${(this.pendingBuffer.byteLength >>> 0).toString(16)}`,
      name,
      fontBuffer: this.pendingBuffer.slice(0),
      isBuiltIn: false,
    };
    try {
      const result = await saveFont(profile);
      this.options.onFontSaved?.(profile.id);
      this.status(
        result.persisted ? `Saved "${name}".` : `"${name}" saved for this session only.`,
        result.persisted ? 'info' : 'warn',
      );
    } catch (error) {
      this.status(error instanceof Error ? error.message : String(error), 'error');
    }
  }
}
