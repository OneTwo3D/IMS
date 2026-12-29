/**
 * The PURE half of the product-category helpers: cleaning, normalising and path-splitting a category name.
 *
 * Split out of categories.ts, which imports the database client, so that code that must stay free of a database
 * (the first-load tool and apply runner normalise category names the way the product importer does) can share the
 * one implementation instead of copying it. categories.ts re-exports everything here, so existing imports are unchanged.
 */

const ZERO_WIDTH_CHARS = /[\u200B-\u200D\uFEFF]/g
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g
const DIACRITICS = /\p{Diacritic}/gu

export const PRODUCT_CATEGORY_NAME_MAX_LENGTH = 100
export const PRODUCT_CATEGORY_PATH_DELIMITER = '>'
export const PRODUCT_CATEGORY_PATH_DISPLAY_SEPARATOR = ' > '

export function normalizeProductCategoryName(value: string): string {
  return cleanProductCategoryName(value)
    ?.normalize('NFKD')
    .replace(DIACRITICS, '')
    .toLocaleLowerCase('en-US') ?? ''
}

// The markup entities, matched in any case (&AMP; is valid HTML too). Every other named entity is case sensitive: &Uuml; is not &uuml;.
const MARKUP_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

// The Latin-1 entities, in code point order from U+00A0.
const LATIN1_ENTITY_NAMES = ( // wms-connector-boundary-ok: 2026-12-29: HTML entity names, which cannot spell a connector id
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
).split(' ')

const NAMED_HTML_ENTITIES = new Map<string, string>([
  ...LATIN1_ENTITY_NAMES.map((name, index): [string, string] => [name, String.fromCodePoint(0xa0 + index)]),
  ...Object.entries({
    ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', lsaquo: '‹', rsaquo: '›',
    hellip: '…', bull: '•', dagger: '†', permil: '‰', prime: '′', Prime: '″', minus: '−', euro: '€', trade: '™',
    larr: '←', rarr: '→', harr: '↔', le: '≤', ge: '≥', ne: '≠', asymp: '≈', infin: '∞', Delta: 'Δ', Omega: 'Ω', mu: 'μ',
    OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', ensp: ' ', emsp: ' ', thinsp: ' ',
  }),
])

/**
 * Decode HTML entities (named + numeric decimal/hex) in a string. WooCommerce
 * returns category/product names HTML-encoded (e.g. "Tool Changers &amp; Multi
 * Material", "&#038;", "&#8217;"), which otherwise get stored and displayed
 * literally. Unknown named entities are left untouched, and a bare "&" (e.g.
 * "R&D", "Salt & Pepper") is preserved because it doesn't match an entity
 * pattern — so decoding is safe to run on already-clean text (idempotent).
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const codePoint = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
      try {
        return String.fromCodePoint(codePoint)
      } catch {
        return match
      }
    }
    return MARKUP_ENTITIES[body.toLowerCase()] ?? NAMED_HTML_ENTITIES.get(body) ?? match
  })
}

export function cleanProductCategoryName(value: string | null | undefined): string | null {
  if (value == null) return null
  const cleaned = decodeHtmlEntities(value)
    .normalize('NFKC')
    .replace(ZERO_WIDTH_CHARS, '')
    .replace(CONTROL_CHARS, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Split a user-supplied path string like "Apparel > T-Shirts > V-Neck" into
 * cleaned segments. Empty segments are dropped, so "Apparel >> T-Shirts" still
 * yields a 2-segment path. Trims surrounding whitespace and collapses runs.
 */
export function parseProductCategoryPath(input: string | null | undefined): string[] {
  if (!input) return []
  return input
    .split(PRODUCT_CATEGORY_PATH_DELIMITER)
    .map((segment) => cleanProductCategoryName(segment))
    .filter((segment): segment is string => segment !== null && segment.length > 0)
}

/**
 * Build the stored `nameNormalized` for a given sequence of cleaned segments
 * (parent-most first). This is the database identity for a category: two leaves
 * under different parents normalize to different strings so they coexist.
 */
export function buildProductCategoryPathNormalized(cleanedSegments: readonly string[]): string {
  return cleanedSegments
    .map((segment) => normalizeProductCategoryName(segment))
    .join(PRODUCT_CATEGORY_PATH_DELIMITER)
}
