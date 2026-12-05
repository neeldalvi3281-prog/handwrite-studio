import type { FontCatalogEntry } from '../types';
import {
  getCachedCatalogFont,
  saveCachedCatalogFont,
} from '../storage/db';

/**
 * Curated handwriting catalog (v1.1).
 *
 * Nothing here fetches at module load: `FONT_CATALOG` is pure data, and a
 * binary is downloaded only when `loadCatalogFontBuffer()` is called for a
 * font the user actually picks. Verified static OFL fonts live in
 * `public/fonts/`; the default Kalam face ships with the app as before.
 */

export const FONT_CATALOG: readonly FontCatalogEntry[] = [
  {
    id: 'font_kalam_regular',
    name: 'Kalam Regular',
    category: 'neat',
    url: '/fonts/default-handwriting.ttf',
    cssFamily: 'HS Kalam',
    isDefault: true,
  },
  {
    id: 'font_patrick_hand',
    name: 'Patrick Hand',
    category: 'neat',
    url: '/fonts/PatrickHand-Regular.ttf',
    cssFamily: 'HS Patrick Hand',
  },
  {
    id: 'font_handlee',
    name: 'Handlee',
    category: 'neat',
    url: '/fonts/Handlee-Regular.ttf',
    cssFamily: 'HS Handlee',
  },
  {
    id: 'font_mali',
    name: 'Mali',
    category: 'neat',
    url: '/fonts/Mali-Regular.ttf',
    cssFamily: 'HS Mali',
  },
  {
    id: 'font_neucha',
    name: 'Neucha',
    category: 'neat',
    url: '/fonts/Neucha.ttf',
    cssFamily: 'HS Neucha',
  },
  {
    id: 'font_short_stack',
    name: 'Short Stack',
    category: 'neat',
    url: '/fonts/ShortStack-Regular.ttf',
    cssFamily: 'HS Short Stack',
  },
  {
    id: 'font_homemade_apple',
    name: 'Homemade Apple',
    category: 'cursive',
    url: '/fonts/HomemadeApple-Regular.ttf',
    cssFamily: 'HS Homemade Apple',
  },
  {
    id: 'font_cedarville_cursive',
    name: 'Cedarville Cursive',
    category: 'cursive',
    url: '/fonts/Cedarville-Cursive.ttf',
    cssFamily: 'HS Cedarville Cursive',
  },
  {
    id: 'font_la_belle_aurore',
    name: 'La Belle Aurore',
    category: 'cursive',
    url: '/fonts/LaBelleAurore.ttf',
    cssFamily: 'HS La Belle Aurore',
  },
  {
    id: 'font_reenie_beanie',
    name: 'Reenie Beanie',
    category: 'cursive',
    url: '/fonts/ReenieBeanie.ttf',
    cssFamily: 'HS Reenie Beanie',
  },
  {
    id: 'font_marck_script',
    name: 'Marck Script',
    category: 'cursive',
    url: '/fonts/MarckScript-Regular.ttf',
    cssFamily: 'HS Marck Script',
  },
  {
    id: 'font_shadows_into_light',
    name: 'Shadows Into Light',
    category: 'print',
    url: '/fonts/ShadowsIntoLight.ttf',
    cssFamily: 'HS Shadows Into Light',
  },
  {
    id: 'font_indie_flower',
    name: 'Indie Flower',
    category: 'print',
    url: '/fonts/IndieFlower-Regular.ttf',
    cssFamily: 'HS Indie Flower',
  },
  {
    id: 'font_architects_daughter',
    name: 'Architects Daughter',
    category: 'print',
    url: '/fonts/ArchitectsDaughter-Regular.ttf',
    cssFamily: 'HS Architects Daughter',
  },
  {
    id: 'font_covered_by_your_grace',
    name: 'Covered By Your Grace',
    category: 'print',
    url: '/fonts/CoveredByYourGrace.ttf',
    cssFamily: 'HS Covered By Your Grace',
  },
];

const catalogById = new Map(FONT_CATALOG.map((entry) => [entry.id, entry]));

export function getCatalogFont(id: string): FontCatalogEntry | undefined {
  return catalogById.get(id);
}

async function fetchCatalogFont(entry: FontCatalogEntry): Promise<ArrayBuffer> {
  const response = await fetch(entry.url);
  if (!response.ok) {
    throw new Error(
      `Could not download "${entry.name}" (HTTP ${response.status}).`,
    );
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new Error(`The downloaded "${entry.name}" font is empty.`);
  }

  // Validate before caching so a broken build asset never poisons the cache.
  const { parse } = await import('opentype.js');
  try {
    const font = parse(buffer);
    if (!font.glyphs || !(font.glyphs.length > 0)) {
      throw new Error('no usable glyph table');
    }
  } catch {
    throw new Error(`"${entry.name}" is not a valid font file.`);
  }
  return buffer;
}

/** IndexedDB cache first, network + validation on a miss. Never boot-time. */
export async function loadCatalogFontBuffer(id: string): Promise<ArrayBuffer> {
  const entry = catalogById.get(id);
  if (!entry) {
    throw new Error(`Unknown catalog font "${id}".`);
  }

  const cached = await getCachedCatalogFont(id);
  if (cached) {
    return cached;
  }

  const buffer = await fetchCatalogFont(entry);
  await saveCachedCatalogFont(id, buffer);
  return buffer;
}

const FAVORITES_STORAGE_KEY = 'handwrite_studio_font_favorites';

export function getFavoriteFontIds(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') {
      return new Set();
    }
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) {
      return new Set();
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return new Set();
    }
    return new Set(parsed.filter((value): value is string => typeof value === 'string'));
  } catch {
    return new Set();
  }
}

export function toggleFavoriteFontId(id: string): Set<string> {
  const ids = getFavoriteFontIds();
  if (ids.has(id)) {
    ids.delete(id);
  } else {
    ids.add(id);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify([...ids]));
    }
  } catch {
    // Private mode / blocked storage: favorites stay in memory for this page.
  }
  return ids;
}
