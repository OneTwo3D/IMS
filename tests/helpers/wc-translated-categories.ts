/**
 * A shop with four languages (en, de, fr, es) and three levels, as WooCommerce with Polylang answers
 * /products/categories. `prefix` keeps the names of one test run apart in a shared database. The German names of
 * the top two levels are the English ones (a shared path across languages).
 */
export const LANGS = ['en', 'de', 'fr', 'es'] as const

export function translatedShop(prefix: string) {
  const names: Array<{ parent: number | null; names: [string, string, string, string] }> = [
    { parent: null, names: ['Filament', 'Filament', 'Filament FR', 'Filamento'] },
    { parent: 0, names: ['PLA', 'PLA', 'PLA FR', 'PLA ES'] },
    { parent: 1, names: ['Silk', 'Seide', 'Soie', 'Seda'] },
    { parent: null, names: ['Parts', 'Teile', 'Pieces', 'Piezas'] },
  ]
  /** Term id of category `index` in language number `lang`: 1-4 English, 101-104 German, 201 French, 301 Spanish. */
  const id = (index: number, lang: number) => lang * 100 + index + 1
  return names.flatMap((entry, index) => LANGS.map((lang, l) => ({
    id: id(index, l),
    // A top-level name carries the prefix, so every path of a run is its own.
    name: entry.parent === null ? `${prefix} ${entry.names[l]}` : entry.names[l],
    slug: `${lang}-${index}`,
    parent: entry.parent === null ? 0 : id(entry.parent, l),
    lang,
    translations: Object.fromEntries(LANGS.map((other, o) => [other, id(index, o)])) as Record<string, number>,
  })))
}
