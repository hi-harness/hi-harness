import { z } from 'zod';
import { selected } from './themes/desktop-theme.js';
import { defaultThemeId, resolveTheme, standard, type Mode } from './themes/theme.js';

const color = z.string().regex(/^#[\da-f]{6}(?:[\da-f]{2})?$/i);
const palette = z.object({
  colors: z.record(z.string(), color).optional(),
  tokens: z.object({ colors: z.record(z.string(), color).optional() }).optional(),
});
const theme = z.object({
  kind: z.literal('theme').optional(),
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string(),
  light: palette.optional(),
  dark: palette.optional(),
});
const library = z.object({
  active: z.string(),
  baseId: z.string().default(defaultThemeId),
  items: z.array(theme),
});
export const themeKey = 'hh.desktop.market-themes';

function baseId() {
  const { theme } = selected();
  return theme === standard ? defaultThemeId : theme.id;
}

export function readThemes() {
  try {
    const value = localStorage.getItem(themeKey);
    if (!value) return { active: '', items: [] };
    const saved = library.parse(JSON.parse(value));
    return { active: saved.baseId === baseId() ? saved.active : '', items: saved.items };
  } catch {
    return { active: '', items: [] };
  }
}

export function chooseTheme(id: string, value?: z.infer<typeof theme>) {
  const saved = readThemes();
  const items = value ? [...saved.items.filter((t) => t.id !== id), value] : saved.items;
  localStorage.setItem(themeKey, JSON.stringify({ active: id, baseId: baseId(), items }));
  window.dispatchEvent(new Event(themeKey));
}

export async function unpackTheme(bytes: Uint8Array, id: string, version: string) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const { unzipSync } = await import('fflate');
    const manifest = unzipSync(bytes, {
      filter: (entry) => entry.name === 'theme.json' && entry.originalSize <= 16 * 1024 * 1024,
    })['theme.json'];
    if (!manifest) throw Error('invalid_theme');
    bytes = manifest;
  }
  const parsed = theme.parse(JSON.parse(new TextDecoder().decode(bytes)));
  if (parsed.id !== id || parsed.version !== version) throw Error('integrity_mismatch');
  return parsed;
}

// Layer only validated market colors over the skin they were applied to.
export function desktopTheme(mode: Mode) {
  const base = resolveTheme(selected().theme, mode);
  const { active, items } = readThemes();
  const value = items.find((item) => item.id === active)?.[mode];
  return value ? resolveTheme({ ...standard, [mode]: value }, mode, base) : base;
}
