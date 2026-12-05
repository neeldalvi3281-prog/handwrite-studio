import { createStore, del, get, getMany, keys, set } from 'idb-keyval';
import type { DraftState, SavedFontProfile, SavedSheetTemplate } from '../types';
import {
  BUILT_IN_TEMPLATE_IDS,
  buildDefaultSheetTemplates,
  isBuiltInTemplateId,
  type BuiltInTemplateId,
} from '../engine/defaultSheets';

/**
 * IndexedDB persistence for sheet templates.
 *
 * The store is deliberately tiny: one record per `PageCalibration.id`, holding
 * the JPEG blob and its calibration. `ensureDefaultSheetsSeeded()` is the only
 * startup writer and is idempotent, so a built-in sheet whose calibration the
 * user has edited in place is never overwritten.
 */

export const SHEET_STORE = createStore('handwrite_studio_db', 'sheets');
export const FONT_STORE = createStore('handwrite_studio_fonts', 'fonts');
export const DRAFT_STORE = createStore('handwrite_studio_drafts', 'drafts');

const DRAFT_KEY = 'current';

const memoryStore = new Map<string, SavedSheetTemplate>();
const memoryFonts = new Map<string, SavedFontProfile>();
let memoryDraft: DraftState | null = null;
const BUILT_IN_ORDER = new Map<string, number>(
  BUILT_IN_TEMPLATE_IDS.map((id, index) => [id, index]),
);

let persistent = true;
let lastStorageError: unknown = null;

export interface SheetLibrary {
  templates: SavedSheetTemplate[];
  persistent: boolean;
}

export interface WriteResult {
  persisted: boolean;
}

function markStorageUnavailable(error: unknown): void {
  persistent = false;
  lastStorageError = error;
  console.warn('[handwrite-studio] IndexedDB unavailable, using in-memory sheets.', error);
}

export function getLastStorageError(): unknown {
  return lastStorageError;
}

function isValidTemplate(value: unknown): value is SavedSheetTemplate {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const template = value as Partial<SavedSheetTemplate>;
  const calibration = template.calibration;
  if (!calibration || typeof calibration !== 'object') {
    return false;
  }
  if (typeof calibration.id !== 'string' || calibration.id.length === 0) {
    return false;
  }
  if (typeof calibration.name !== 'string') {
    return false;
  }
  const numericKeys: Array<keyof typeof calibration> = [
    'imageWidth',
    'imageHeight',
    'topOffsetPx',
    'lineHeightPx',
    'lineCount',
    'marginXPx',
    'rightPaddingPx',
    'headerZoneBottomPx',
  ];
  for (const key of numericKeys) {
    const metric = calibration[key];
    if (typeof metric !== 'number' || !Number.isFinite(metric)) {
      return false;
    }
  }
  return (
    typeof Blob !== 'undefined' &&
    template.imageBlob instanceof Blob &&
    template.imageBlob.size > 0
  );
}

function builtInRank(template: SavedSheetTemplate): number {
  if (!template.isBuiltIn) {
    return 1000;
  }
  return BUILT_IN_ORDER.get(template.calibration.id) ?? 900;
}

function sortTemplates(templates: SavedSheetTemplate[]): SavedSheetTemplate[] {
  return [...templates].sort((left, right) => {
    const rank = builtInRank(left) - builtInRank(right);
    if (rank !== 0) {
      return rank;
    }
    return left.calibration.name.localeCompare(right.calibration.name);
  });
}

async function readAll(): Promise<SavedSheetTemplate[]> {
  try {
    const allKeys = await keys(SHEET_STORE);
    if (allKeys.length === 0) {
      memoryStore.clear();
      persistent = true;
      return [];
    }
    const values = await getMany<SavedSheetTemplate>(allKeys, SHEET_STORE);
    const templates: SavedSheetTemplate[] = [];
    memoryStore.clear();
    for (const value of values) {
      if (isValidTemplate(value)) {
        templates.push(value);
        memoryStore.set(value.calibration.id, value);
      }
    }
    persistent = true;
    return templates;
  } catch (error) {
    markStorageUnavailable(error);
    return [...memoryStore.values()];
  }
}

export async function listSheets(): Promise<SavedSheetTemplate[]> {
  return sortTemplates(await readAll());
}

export async function getSheet(id: string): Promise<SavedSheetTemplate | null> {
  try {
    const value = await get<SavedSheetTemplate>(id, SHEET_STORE);
    if (isValidTemplate(value)) {
      memoryStore.set(value.calibration.id, value);
      return value;
    }
  } catch (error) {
    markStorageUnavailable(error);
  }
  return memoryStore.get(id) ?? null;
}

export async function saveSheet(template: SavedSheetTemplate): Promise<WriteResult> {
  if (!isValidTemplate(template)) {
    throw new Error('Refusing to save an invalid sheet template.');
  }
  memoryStore.set(template.calibration.id, template);
  try {
    await set(template.calibration.id, template, SHEET_STORE);
    persistent = true;
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}

export async function deleteSheet(id: string): Promise<WriteResult> {
  if (isBuiltInTemplateId(id)) {
    throw new Error('Built-in sheets cannot be deleted.');
  }
  memoryStore.delete(id);
  try {
    await del(id, SHEET_STORE);
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}

/**
 * Ensures the three factory sheets exist, then returns the complete library in
 * a stable order (built-ins first, uploads alphabetically).
 *
 * Only missing built-ins are regenerated. If a user re-calibrates a built-in,
 * the stored record keeps the same id and the seeder leaves it untouched.
 */
export async function ensureDefaultSheetsSeeded(): Promise<SheetLibrary> {
  const existing = await readAll();
  const byId = new Map(existing.map((template) => [template.calibration.id, template]));

  const missing = BUILT_IN_TEMPLATE_IDS.filter(
    (id: BuiltInTemplateId) => !byId.has(id),
  );

  if (missing.length > 0) {
    const generated = await buildDefaultSheetTemplates(missing);
    for (const template of generated) {
      const result = await saveSheet(template);
      if (!result.persisted) {
        persistent = false;
      }
      byId.set(template.calibration.id, template);
    }
  }

  const templates = sortTemplates([...byId.values()]);
  memoryStore.clear();
  for (const template of templates) {
    memoryStore.set(template.calibration.id, template);
  }
  return { templates, persistent };
}

/* ------------------------------------------------------------------------- */
/* Handwriting fonts                                                         */
/* ------------------------------------------------------------------------- */

function isValidFontProfile(value: unknown): value is SavedFontProfile {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const profile = value as Partial<SavedFontProfile>;
  return (
    typeof profile.id === 'string' &&
    profile.id.length > 0 &&
    typeof profile.name === 'string' &&
    profile.fontBuffer instanceof ArrayBuffer &&
    profile.fontBuffer.byteLength > 0
  );
}

function sortFonts(fonts: SavedFontProfile[]): SavedFontProfile[] {
  return [...fonts].sort((left, right) => {
    if (left.isBuiltIn !== right.isBuiltIn) {
      return left.isBuiltIn ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
}

export async function listFonts(): Promise<SavedFontProfile[]> {
  try {
    const allKeys = await keys(FONT_STORE);
    const values = await getMany<SavedFontProfile>(allKeys, FONT_STORE);
    const fonts: SavedFontProfile[] = [];
    memoryFonts.clear();
    for (const value of values) {
      if (isValidFontProfile(value)) {
        fonts.push(value);
        memoryFonts.set(value.id, value);
      }
    }
    return sortFonts(fonts);
  } catch (error) {
    markStorageUnavailable(error);
    return sortFonts([...memoryFonts.values()]);
  }
}

export async function getFont(id: string): Promise<SavedFontProfile | null> {
  try {
    const value = await get<SavedFontProfile>(id, FONT_STORE);
    if (isValidFontProfile(value)) {
      memoryFonts.set(value.id, value);
      return value;
    }
  } catch (error) {
    markStorageUnavailable(error);
  }
  return memoryFonts.get(id) ?? null;
}

export async function saveFont(profile: SavedFontProfile): Promise<WriteResult> {
  if (!isValidFontProfile(profile)) {
    throw new Error('Refusing to save an invalid font profile.');
  }
  memoryFonts.set(profile.id, profile);
  try {
    await set(profile.id, profile, FONT_STORE);
    persistent = true;
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}

export async function deleteFont(id: string): Promise<WriteResult> {
  const existing = await getFont(id);
  if (existing?.isBuiltIn) {
    throw new Error('Built-in fonts cannot be deleted.');
  }
  memoryFonts.delete(id);
  try {
    await del(id, FONT_STORE);
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}

/* ------------------------------------------------------------------------- */
/* Catalog font cache (downloaded on demand, never boot)                     */
/* ------------------------------------------------------------------------- */

export const CATALOG_FONT_STORE = createStore(
  'handwrite_studio_catalog_fonts',
  'fonts',
);

const memoryCatalogFonts = new Map<string, ArrayBuffer>();

export async function getCachedCatalogFont(id: string): Promise<ArrayBuffer | null> {
  try {
    const value = await get<ArrayBuffer>(id, CATALOG_FONT_STORE);
    if (value instanceof ArrayBuffer && value.byteLength > 0) {
      memoryCatalogFonts.set(id, value);
      return value;
    }
  } catch (error) {
    markStorageUnavailable(error);
  }
  return memoryCatalogFonts.get(id) ?? null;
}

export async function saveCachedCatalogFont(
  id: string,
  buffer: ArrayBuffer,
): Promise<WriteResult> {
  if (buffer.byteLength === 0) {
    throw new Error('Refusing to cache an empty font buffer.');
  }
  memoryCatalogFonts.set(id, buffer);
  try {
    await set(id, buffer, CATALOG_FONT_STORE);
    persistent = true;
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}

/* ------------------------------------------------------------------------- */
/* Editor draft                                                              */
/* ------------------------------------------------------------------------- */

function isValidDraft(value: unknown): value is DraftState {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const draft = value as Partial<DraftState>;
  const realism = draft.realism;
  return (
    typeof draft.text === 'string' &&
    typeof draft.activeSheetId === 'string' &&
    typeof draft.activeFontId === 'string' &&
    !!realism &&
    typeof realism === 'object' &&
    typeof realism.seed === 'number' &&
    (realism.penType === 'ballpoint' || realism.penType === 'gel') &&
    typeof realism.primaryInkHex === 'string' &&
    typeof realism.headingInkHex === 'string' &&
    typeof realism.fontScale === 'number' &&
    typeof realism.glyphPerturbStrength === 'number' &&
    typeof realism.baselineDrift === 'number' &&
    typeof realism.scratchOutFrequency === 'number' &&
    typeof realism.cameraVariance === 'number' &&
    (realism.scannerLutPreset === 'none' ||
      realism.scannerLutPreset === 'natural' ||
      realism.scannerLutPreset === 'camscanner_crisp') &&
    typeof realism.jpegQuality === 'number'
  );
}

export async function loadDraft(): Promise<DraftState | null> {
  try {
    const value = await get<DraftState>(DRAFT_KEY, DRAFT_STORE);
    if (isValidDraft(value)) {
      memoryDraft = value;
      return value;
    }
  } catch (error) {
    markStorageUnavailable(error);
  }
  return memoryDraft;
}

export async function saveDraft(draft: DraftState): Promise<WriteResult> {
  if (!isValidDraft(draft)) {
    throw new Error('Refusing to save an invalid draft.');
  }
  const snapshot: DraftState = { ...draft, realism: { ...draft.realism } };
  memoryDraft = snapshot;
  try {
    await set(DRAFT_KEY, snapshot, DRAFT_STORE);
    persistent = true;
    return { persisted: true };
  } catch (error) {
    markStorageUnavailable(error);
    return { persisted: false };
  }
}
