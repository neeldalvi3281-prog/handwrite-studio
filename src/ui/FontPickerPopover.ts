import type { FontCategory } from '../types';
import {
  getFavoriteFontIds,
  toggleFavoriteFontId,
} from '../engine/fontCatalog';

/**
 * v1.1 handwriting font picker.
 *
 * Replaces the plain `<select>` with a searchable, favoritable preview grid.
 * Font faces are injected lazily the first time the panel opens, so a cold
 * page load never requests a catalog `.ttf`.
 */

export interface FontPickerItem {
  id: string;
  name: string;
  category: FontCategory;
  cssFamily: string;
  url?: string; // catalog static asset
  buffer?: ArrayBuffer; // custom/user or Font Studio font bytes
  isDefault?: boolean;
  isCustom?: boolean;
}

export interface FontPickerOptions {
  host: HTMLElement; // trigger is mounted here (replaces the old <select>)
  items: FontPickerItem[];
  activeId: string;
  inkHex: string;
  onSelect: (id: string) => Promise<void> | void;
  onLoadFile: (file: File) => void;
  onError?: (message: string) => void;
}

type FilterId = 'all' | FontCategory | 'favorites' | 'custom';

const FILTERS: readonly { id: FilterId; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'neat', label: 'Neat' },
  { id: 'cursive', label: 'Cursive' },
  { id: 'print', label: 'Print' },
  { id: 'favorites', label: '★ Favorites' },
  { id: 'custom', label: 'My Fonts' },
];

const SAMPLE_TEXT = 'Quick fox 25';

function createButton(className: string, text?: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  if (text !== undefined) {
    button.textContent = text;
  }
  return button;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cssSafe(value: string): string {
  return value.replace(/["\\]/g, '');
}

export class FontPickerPopover {
  private readonly options: FontPickerOptions;
  private readonly root: HTMLDivElement;
  private readonly trigger: HTMLButtonElement;
  private readonly triggerLabel: HTMLSpanElement;
  private readonly swatch: HTMLSpanElement;
  private readonly panel: HTMLDivElement;
  private readonly searchInput: HTMLInputElement;
  private readonly pillsEl: HTMLDivElement;
  private readonly gridEl: HTMLDivElement;
  private readonly emptyEl: HTMLParagraphElement;
  private readonly fileInput: HTMLInputElement;
  private readonly owned = new AbortController();

  private items: FontPickerItem[];
  private activeId: string;
  private filter: FilterId = 'all';
  private query = '';
  private isOpen = false;
  private destroyed = false;
  private pendingId: string | null = null;
  private styleEl: HTMLStyleElement | null = null;
  private openAbort: AbortController | null = null;
  private readonly injectedFaceIds = new Set<string>();
  private readonly blobUrls = new Map<string, string>();

  /** Document-level listeners exist only while the panel is open. */
  private readonly handleDocPointerDown = (event: PointerEvent): void => {
    if (!(event.target instanceof Node)) return;
    if (!this.root.contains(event.target)) {
      this.closePanel(true);
    }
  };

  private readonly handleDocKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      this.closePanel(true);
    }
  };

  constructor(options: FontPickerOptions) {
    this.options = options;
    this.items = options.items;
    this.activeId = options.activeId;

    const { signal } = this.owned;

    this.root = document.createElement('div');
    this.root.className = 'font-picker';

    this.trigger = createButton('font-picker-trigger');
    this.trigger.setAttribute('aria-haspopup', 'dialog');
    this.trigger.setAttribute('aria-expanded', 'false');
    this.swatch = document.createElement('span');
    this.swatch.className = 'font-picker-swatch';
    this.triggerLabel = document.createElement('span');
    this.triggerLabel.className = 'font-picker-trigger-label';
    const chevron = document.createElement('span');
    chevron.className = 'font-picker-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    this.trigger.append(this.swatch, this.triggerLabel, chevron);
    this.trigger.addEventListener(
      'click',
      () => {
        if (this.isOpen) {
          this.closePanel(true);
        } else {
          this.openPanel();
        }
      },
      { signal },
    );

    this.panel = document.createElement('div');
    this.panel.className = 'font-picker-panel';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Handwriting font picker');
    this.panel.hidden = true;

    this.searchInput = document.createElement('input');
    this.searchInput.type = 'search';
    this.searchInput.className = 'font-picker-search';
    this.searchInput.placeholder = 'Search fonts…';
    this.searchInput.setAttribute('aria-label', 'Search fonts');
    this.searchInput.addEventListener(
      'input',
      () => {
        this.query = this.searchInput.value;
        this.renderGrid();
      },
      { signal },
    );

    this.pillsEl = document.createElement('div');
    this.pillsEl.className = 'font-picker-pills';
    this.pillsEl.setAttribute('role', 'group');
    this.pillsEl.setAttribute('aria-label', 'Font categories');
    this.renderPills();

    this.gridEl = document.createElement('div');
    this.gridEl.className = 'font-picker-grid';

    this.emptyEl = document.createElement('p');
    this.emptyEl.className = 'font-picker-empty';
    this.emptyEl.hidden = true;

    const footer = document.createElement('div');
    footer.className = 'font-picker-footer';
    const upload = createButton('font-picker-upload', 'Load Font (.ttf / .otf)');
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.ttf,.otf,font/ttf,font/otf';
    this.fileInput.hidden = true;
    upload.addEventListener('click', () => this.fileInput.click(), { signal });
    this.fileInput.addEventListener(
      'change',
      () => {
        const file = this.fileInput.files?.[0];
        this.fileInput.value = '';
        if (file) {
          this.options.onLoadFile(file);
        }
      },
      { signal },
    );
    footer.append(upload, this.fileInput);

    this.panel.append(
      this.searchInput,
      this.pillsEl,
      this.gridEl,
      this.emptyEl,
      footer,
    );
    this.root.append(this.trigger, this.panel);

    options.host.append(this.root);

    this.updateTriggerLabel();
    this.setInkColor(options.inkHex);
    this.renderGrid();
  }

  setItems(items: FontPickerItem[]): void {
    this.items = items;
    // Faces are only ever injected once the panel has been opened at least once.
    if (this.styleEl) {
      this.ensureFaces();
    }
    this.updateTriggerLabel();
    this.renderGrid();
  }

  setActive(id: string): void {
    this.activeId = id;
    this.updateTriggerLabel();
    this.updateActiveMarkers();
  }

  setInkColor(hex: string): void {
    this.swatch.style.background = hex;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closePanel(false);
    this.owned.abort();
    for (const url of this.blobUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobUrls.clear();
    this.injectedFaceIds.clear();
    this.styleEl?.remove();
    this.styleEl = null;
    this.root.remove();
  }

  /* Panel                                                                    */

  private openPanel(): void {
    if (this.isOpen || this.destroyed) return;
    this.ensureFaces();
    this.renderGrid();
    this.isOpen = true;
    this.panel.hidden = false;
    this.root.dataset.open = 'true';
    this.trigger.setAttribute('aria-expanded', 'true');

    this.openAbort = new AbortController();
    const { signal } = this.openAbort;
    document.addEventListener('pointerdown', this.handleDocPointerDown, {
      capture: true,
      signal,
    });
    document.addEventListener('keydown', this.handleDocKeyDown, { signal });
    // Keep the popover on-screen: clamp its height to the available viewport
    // space below the trigger, flipping upward when there is more room above.
    window.addEventListener('resize', this.handleDocResize, { signal });
    window.addEventListener('scroll', this.handleDocResize, { capture: true, signal });
    this.clampPanel();
    this.searchInput.focus();
  }

  private clampPanel(): void {
    if (this.destroyed || this.panel.hidden) return;
    const triggerRect = this.trigger.getBoundingClientRect();
    const viewportHeight =
      window.visualViewport?.height ?? window.innerHeight;
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    const margin = 8;
    const minHeight = 160;
    const spaceBelow = viewportHeight - triggerRect.bottom - margin;
    const spaceAbove = triggerRect.top - margin;

    // Prefer opening downward; flip upward only when there is materially more
    // room above than below.
    let maxHeight: number;
    if (spaceBelow >= minHeight || spaceBelow >= spaceAbove) {
      this.panel.style.top = '';
      this.panel.style.bottom = 'auto';
      maxHeight = Math.max(minHeight, Math.min(spaceBelow, 540));
    } else {
      this.panel.style.top = 'auto';
      this.panel.style.bottom = `calc(100% + ${margin}px)`;
      maxHeight = Math.max(minHeight, Math.min(spaceAbove, 540));
    }
    this.panel.style.maxHeight = `${maxHeight}px`;
    this.panel.style.overflowY = 'auto';

    // Keep the right edge inside the viewport when possible.
    const panelWidth = this.panel.offsetWidth || 440;
    const rightEdge = triggerRect.left + panelWidth;
    if (rightEdge > viewportWidth - margin) {
      this.panel.style.left = 'auto';
      this.panel.style.right = '0';
    } else {
      this.panel.style.left = '0';
      this.panel.style.right = 'auto';
    }
  }

  private readonly handleDocResize = (): void => {
    if (this.isOpen) this.clampPanel();
  };

  private closePanel(restoreFocus: boolean): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.panel.hidden = true;
    delete this.root.dataset.open;
    this.trigger.setAttribute('aria-expanded', 'false');
    this.openAbort?.abort();
    this.openAbort = null;
    // Drop the viewport-clamp inline styles so the next open re-measures.
    this.panel.style.maxHeight = '';
    this.panel.style.overflowY = '';
    this.panel.style.top = '';
    this.panel.style.bottom = '';
    this.panel.style.left = '';
    this.panel.style.right = '';
    if (restoreFocus && this.trigger.isConnected) {
      this.trigger.focus();
    }
  }

  /* Rendering                                                                */

  private renderPills(): void {
    this.pillsEl.replaceChildren();
    for (const definition of FILTERS) {
      const button = createButton('font-picker-pill', definition.label);
      button.setAttribute('aria-pressed', String(definition.id === this.filter));
      button.addEventListener(
        'click',
        () => {
          this.filter = definition.id;
          for (const pill of this.pillsEl.querySelectorAll<HTMLButtonElement>(
            '.font-picker-pill',
          )) {
            pill.setAttribute('aria-pressed', String(pill === button));
          }
          this.renderGrid();
        },
        { signal: this.owned.signal },
      );
      this.pillsEl.append(button);
    }
  }

  private renderGrid(): void {
    const favorites = getFavoriteFontIds();
    const query = this.query.trim().toLowerCase();
    const visible = this.items.filter((item) => {
      if (!this.matchesFilter(item, favorites)) return false;
      return query.length === 0 || item.name.toLowerCase().includes(query);
    });

    this.gridEl.replaceChildren(
      ...visible.map((item) => this.createCard(item, favorites)),
    );
    this.gridEl.hidden = visible.length === 0;
    this.emptyEl.hidden = visible.length > 0;
    this.emptyEl.textContent =
      this.items.length === 0
        ? 'No fonts yet — load a .ttf or .otf file below.'
        : 'No fonts match this search or filter.';
  }

  private matchesFilter(item: FontPickerItem, favorites: Set<string>): boolean {
    switch (this.filter) {
      case 'all':
        return true;
      case 'favorites':
        return favorites.has(item.id);
      case 'custom':
        return item.isCustom === true;
      default:
        // Category pills only cover the bundled catalog fonts; custom fonts
        // are surfaced by the "My Fonts" pill.
        return item.isCustom !== true && item.category === this.filter;
    }
  }

  private createCard(
    item: FontPickerItem,
    favorites: Set<string>,
  ): HTMLDivElement {
    const isActive = item.id === this.activeId;
    const card = document.createElement('div');
    card.className = 'font-picker-card';
    card.dataset.id = item.id;
    if (isActive) {
      card.dataset.active = 'true';
    }

    const selectButton = createButton('font-picker-card-btn');
    selectButton.setAttribute('aria-label', `Use ${item.name}`);
    selectButton.setAttribute('aria-pressed', String(isActive));

    const sample = document.createElement('span');
    sample.className = 'font-picker-sample';
    sample.textContent = SAMPLE_TEXT;
    sample.style.fontFamily = `"${cssSafe(item.cssFamily)}", cursive`;

    const name = document.createElement('span');
    name.className = 'font-picker-name';
    name.textContent = item.name;

    selectButton.append(sample, name);
    selectButton.addEventListener('click', () => {
      void this.selectItem(item, card, selectButton);
    });

    const isFavorite = favorites.has(item.id);
    const star = createButton('font-picker-star', '★');
    star.setAttribute('aria-pressed', String(isFavorite));
    star.setAttribute(
      'aria-label',
      `${isFavorite ? 'Remove' : 'Add'} ${item.name} ${
        isFavorite ? 'from' : 'to'
      } favorites`,
    );
    star.addEventListener('click', () => {
      const updated = toggleFavoriteFontId(item.id);
      const nowFavorite = updated.has(item.id);
      star.setAttribute('aria-pressed', String(nowFavorite));
      star.setAttribute(
        'aria-label',
        `${nowFavorite ? 'Remove' : 'Add'} ${item.name} ${
          nowFavorite ? 'from' : 'to'
        } favorites`,
      );
      if (this.filter === 'favorites') {
        this.renderGrid();
      }
    });

    card.append(selectButton, star);
    return card;
  }

  private updateTriggerLabel(): void {
    const active = this.items.find((item) => item.id === this.activeId);
    this.triggerLabel.textContent = active?.name ?? 'Select font';
  }

  private updateActiveMarkers(): void {
    for (const card of this.gridEl.querySelectorAll<HTMLDivElement>(
      '.font-picker-card',
    )) {
      const isActive = card.dataset.id === this.activeId;
      if (isActive) {
        card.dataset.active = 'true';
      } else {
        delete card.dataset.active;
      }
      card
        .querySelector<HTMLButtonElement>('.font-picker-card-btn')
        ?.setAttribute('aria-pressed', String(isActive));
    }
  }

  /* Selection                                                                */

  private async selectItem(
    item: FontPickerItem,
    card: HTMLDivElement,
    button: HTMLButtonElement,
  ): Promise<void> {
    if (this.pendingId !== null) return;
    this.pendingId = item.id;
    card.dataset.loading = 'true';
    card.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-busy', 'true');

    let loaded = false;
    try {
      await this.options.onSelect(item.id);
      loaded = true;
    } catch (error) {
      this.options.onError?.(errorMessage(error));
    } finally {
      this.pendingId = null;
      delete card.dataset.loading;
      card.removeAttribute('aria-busy');
      button.removeAttribute('aria-busy');
    }

    if (loaded && !this.destroyed) {
      this.setActive(item.id);
      this.closePanel(true);
    }
  }

  /* Lazy font faces                                                          */

  private ensureFaces(): void {
    if (this.destroyed) return;
    if (!this.styleEl) {
      this.styleEl = document.createElement('style');
      this.styleEl.dataset.fontPicker = 'true';
      document.head.append(this.styleEl);
    }

    for (const item of this.items) {
      if (this.injectedFaceIds.has(item.id)) continue;
      let src = item.url;
      if (item.buffer) {
        let blobUrl = this.blobUrls.get(item.id);
        if (!blobUrl) {
          blobUrl = URL.createObjectURL(new Blob([item.buffer]));
          this.blobUrls.set(item.id, blobUrl);
        }
        src = blobUrl;
      }
      if (!src) continue; // e.g. a custom font without bytes yet; retried later

      this.injectedFaceIds.add(item.id);
      const family = cssSafe(item.cssFamily);
      const safeSrc = src.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      this.styleEl.textContent +=
        `@font-face{font-family:"${family}";` +
        `src:url("${safeSrc}");font-display:swap;}`;
    }
  }
}
