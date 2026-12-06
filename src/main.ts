import './style.css';
import type { DraftState, SavedSheetTemplate } from './types';
import {
  deleteSheet,
  ensureDefaultSheetsSeeded,
  loadDraft,
  saveDraft,
} from './storage/db';
import type { CalibrationMode } from './ui/CalibrationModal';
import { Workspace } from './ui/Workspace';
import { savePdf } from './storage/fileSave';

type ToastTone = 'info' | 'warn' | 'error' | 'success';

const DRAFT_SAVE_DELAY_MS = 600;

function query<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Workspace is missing the "${selector}" element.`);
  }
  return element;
}

const sheetSelect = query<HTMLSelectElement>('#sheet-select');
const calibrateButton = query<HTMLButtonElement>('#calibrate-btn');
const uploadButton = query<HTMLButtonElement>('#upload-btn');
const deleteButton = query<HTMLButtonElement>('#delete-btn');
const uploadInput = query<HTMLInputElement>('#upload-input');
const fontStudioButton = query<HTMLButtonElement>('#font-studio-btn');
const exportPdfButton = query<HTMLButtonElement>('#export-pdf-btn');
const exportProgress = query<HTMLElement>('#export-progress');
const exportProgressLabel = query<HTMLSpanElement>('#export-progress-label');
const exportProgressBar = query<HTMLProgressElement>('#export-progress-bar');
const studioRoot = query<HTMLElement>('#studio-root');
const storageStatus = query<HTMLSpanElement>('#storage-status');
const statusDot = query<HTMLSpanElement>('#status-dot');
const toasts = query<HTMLDivElement>('#toasts');

let templates: SavedSheetTemplate[] = [];
let activeId: string | null = null;
let ready = false;
let modalOpen = false;
let workspace: Workspace | null = null;
let draftTimer: number | null = null;
let pendingDraft: DraftState | null = null;

function getActiveTemplate(): SavedSheetTemplate | undefined {
  return templates.find((template) => template.calibration.id === activeId);
}

function toast(message: string, tone: ToastTone = 'info', duration = 4600): void {
  const element = document.createElement('div');
  element.className = `toast is-${tone}`;
  element.setAttribute('role', 'status');
  element.textContent = message;
  toasts.append(element);
  requestAnimationFrame(() => element.classList.add('is-visible'));
  window.setTimeout(() => {
    element.classList.remove('is-visible');
    window.setTimeout(() => element.remove(), 260);
  }, duration);
}

function updateStorageStatus(persistent: boolean): void {
  storageStatus.textContent = persistent
    ? 'Saved on this device'
    : 'Session only — browser storage blocked';
  statusDot.classList.toggle('is-warn', !persistent);
  statusDot.title = persistent
    ? 'IndexedDB is available'
    : 'IndexedDB is unavailable; sheets will not survive a reload';
}

function updateButtons(): void {
  const active = getActiveTemplate();
  calibrateButton.disabled = !ready || !active || modalOpen;
  uploadButton.disabled = !ready || modalOpen;
  deleteButton.disabled = !ready || !active || active.isBuiltIn === true || modalOpen;
  sheetSelect.disabled = !ready || modalOpen;
  fontStudioButton.disabled = !ready || modalOpen;
  exportPdfButton.disabled = !ready || !workspace || modalOpen;
}

function renderSelect(): void {
  sheetSelect.replaceChildren();
  for (const template of templates) {
    const option = document.createElement('option');
    option.value = template.calibration.id;
    option.textContent = template.isBuiltIn
      ? template.calibration.name
      : `${template.calibration.name} (upload)`;
    sheetSelect.append(option);
  }
  if (activeId) {
    sheetSelect.value = activeId;
  }
}

function flushDraft(): void {
  if (draftTimer !== null) {
    window.clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (!pendingDraft) {
    return;
  }
  const draft = pendingDraft;
  pendingDraft = null;
  void saveDraft(draft).then((result) => {
    if (!result.persisted) {
      updateStorageStatus(false);
    }
  });
}

function queueDraftSave(draft: DraftState): void {
  pendingDraft = draft;
  if (draftTimer !== null) {
    window.clearTimeout(draftTimer);
  }
  draftTimer = window.setTimeout(() => {
    draftTimer = null;
    flushDraft();
  }, DRAFT_SAVE_DELAY_MS);
}

function showFatal(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const panel = document.createElement('section');
  panel.className = 'studio-fatal';
  const heading = document.createElement('h2');
  heading.textContent = 'Handwrite Studio could not start';
  const detail = document.createElement('p');
  detail.textContent = message;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'button button-primary';
  retry.textContent = 'Reload studio';
  retry.addEventListener('click', () => window.location.reload());
  panel.append(heading, detail, retry);
  studioRoot.replaceChildren(panel);
  toast('Startup failed. Reload the studio to retry.', 'error', 8000);
  updateButtons();
}

async function activate(id: string): Promise<void> {
  const template = templates.find((entry) => entry.calibration.id === id);
  if (!template) {
    return;
  }
  activeId = id;
  sheetSelect.value = id;
  updateButtons();
  if (workspace) {
    try {
      await workspace.setSheet(template);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast(`This sheet could not be prepared: ${message}`, 'error', 7000);
    }
  }
}

async function loadLibrary(): Promise<void> {
  try {
    const [library, draft] = await Promise.all([ensureDefaultSheetsSeeded(), loadDraft()]);
    templates = library.templates;
    updateStorageStatus(library.persistent);
    if (templates.length === 0) {
      throw new Error('No templates were generated.');
    }

    const preferred =
      templates.find((template) => template.calibration.id === draft?.activeSheetId) ??
      templates[0];
    activeId = preferred.calibration.id;
    renderSelect();

    workspace = new Workspace({
      host: studioRoot,
      initialText: draft?.text,
      initialRealism: draft?.realism,
      initialFontId: draft?.activeFontId,
      initialSheetId: preferred.calibration.id,
      onDraftChange: (next) => queueDraftSave(next),
      onStatus: (message, tone) => toast(message, tone ?? 'info'),
    });

    ready = true;
    updateButtons();
    await workspace.setSheet(preferred);

    if (!library.persistent) {
      toast(
        'IndexedDB is unavailable — changes will last for this session only.',
        'warn',
        8000,
      );
    }
  } catch (error) {
    showFatal(error);
  }
}

async function openCalibration(mode: CalibrationMode): Promise<void> {
  if (modalOpen) {
    return;
  }
  modalOpen = true;
  updateButtons();
  try {
    const { CalibrationModal } = await import('./ui/CalibrationModal');
    const modal = new CalibrationModal({
      mode,
      onSaved: (template) => {
        const index = templates.findIndex(
          (entry) => entry.calibration.id === template.calibration.id,
        );
        if (index >= 0) {
          templates[index] = template;
        } else {
          templates = [...templates, template];
        }
        renderSelect();
        void activate(template.calibration.id);
        toast(
          mode.kind === 'upload' ? 'Assignment sheet added.' : 'Sheet calibration saved.',
          'success',
        );
      },
      onClose: () => {
        modalOpen = false;
        updateButtons();
      },
      notify: (message, tone) => toast(message, tone ?? 'info'),
    });
    modal.open();
  } catch (error) {
    modalOpen = false;
    updateButtons();
    const message = error instanceof Error ? error.message : String(error);
    toast(`Could not open the sheet studio: ${message}`, 'error');
  }
}

async function handleDelete(): Promise<void> {
  const active = getActiveTemplate();
  if (!active || active.isBuiltIn) {
    return;
  }
  const confirmed = window.confirm(
    `Delete "${active.calibration.name}"? This cannot be undone.`,
  );
  if (!confirmed) {
    return;
  }

  deleteButton.disabled = true;
  try {
    const result = await deleteSheet(active.calibration.id);
    templates = templates.filter((entry) => entry.calibration.id !== active.calibration.id);
    const fallback = templates.find((template) => template.isBuiltIn) ?? templates[0];
    renderSelect();
    if (fallback) {
      await activate(fallback.calibration.id);
    } else {
      activeId = null;
      updateButtons();
    }
    if (!result.persisted) {
      updateStorageStatus(false);
      toast('Template removed for this session only.', 'warn');
    } else {
      toast('Sheet template deleted.', 'info');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast(`Could not delete this sheet: ${message}`, 'error');
  } finally {
    updateButtons();
  }
}

function handleUploadFiles(files: File[]): void {
  if (files.length === 0) {
    return;
  }
  for (const file of files) {
    if (file.size === 0) {
      toast('One of those files is empty.', 'error');
      return;
    }
    if (file.type && !file.type.startsWith('image/')) {
      toast('Choose image files (JPEG, PNG or WebP).', 'error');
      return;
    }
  }
  void openCalibration({ kind: 'upload', files });
}

function bindUi(): void {
  fontStudioButton.addEventListener('click', () => {
    void openFontStudio();
  });
  exportPdfButton.addEventListener('click', () => {
    void exportPdf();
  });

  sheetSelect.addEventListener('change', () => {
    void activate(sheetSelect.value);
  });

  calibrateButton.addEventListener('click', () => {
    const template = getActiveTemplate();
    if (template) {
      void openCalibration({ kind: 'calibrate', template });
    }
  });

  uploadButton.addEventListener('click', () => {
    uploadInput.click();
  });

  uploadInput.addEventListener('change', () => {
    const files = uploadInput.files ? Array.from(uploadInput.files) : [];
    uploadInput.value = '';
    if (files.length > 0) {
      handleUploadFiles(files);
    }
  });

  deleteButton.addEventListener('click', () => {
    void handleDelete();
  });

  window.addEventListener('beforeunload', () => {
    flushDraft();
    workspace?.destroy();
  });

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.documentElement.classList.add('reduce-motion');
  }
}

async function openFontStudio(): Promise<void> {
  if (modalOpen) return;
  modalOpen = true;
  updateButtons();
  try {
    const { FontStudioModal } = await import('./ui/FontStudioModal');
    const modal = new FontStudioModal({
      onFontSaved: (fontId) => {
        void workspace?.refreshFonts(fontId);
      },
      onStatus: (message, tone) => toast(message, tone ?? 'info'),
    });
    // close restores toolbar state; FontStudioModal close button removes itself.
    modal.open();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast(message, 'error');
  } finally {
    modalOpen = false;
    updateButtons();
  }
}

async function exportPdf(): Promise<void> {
  if (!workspace) return;
  exportPdfButton.disabled = true;
  exportProgress.hidden = false;
  exportProgressBar.value = 0;
  exportProgressLabel.textContent = 'Exporting PDF...';
  try {
    const blob = await workspace.exportPdf((p) => {
      const pct = p.total > 0 ? Math.round((p.current / p.total) * 100) : 0;
      exportProgressBar.value = pct;
      exportProgressLabel.textContent = `Exporting page ${p.current} of ${p.total}...`;
    });
    const name = (getActiveTemplate()?.calibration.name ?? 'handwrite').replace(/[^a-z0-9]+/gi, '_');
    const saved = await savePdf(blob, `${name}.pdf`);
    toast(saved ? 'PDF exported.' : 'Export cancelled.', saved ? 'success' : 'info');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast(`Could not export PDF: ${message}`, 'error', 7000);
  } finally {
    exportProgress.hidden = true;
    updateButtons();
  }
}

bindUi();
void loadLibrary();
