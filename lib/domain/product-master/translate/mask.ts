/**
 * WHAT MUST COME BACK UNCHANGED IS TAKEN OUT BEFORE A TEXT IS SENT, and put back afterwards (the shop's translation plugin, Masker.php). Each piece becomes a token ⟦n⟧:
 * comments, tags, shortcodes, web and mail addresses, {placeholders} and %s, the product's SKUs, numbers with their units and the names that are never translated (glossary.ts).
 * Glossary TERMS are not masked. All of it is found in ONE pass over the text, so that nothing is ever read inside a token.
 */
export type Token = { placeholder: string; original: string }
export type Masked = { text: string; tokens: Token[] }
export type MaskWords = { keep: readonly string[]; skus: readonly string[] }

const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const NOT_IN_A_WORD_BEFORE = '(?<![\\p{L}\\p{N}_])'
const NOT_IN_A_WORD_AFTER = '(?![\\p{L}\\p{N}_])'

/** A number as written, with thousands and decimal separators. */
const NUMBER = '\\d+(?:[.,\\u00a0\\u202f ]\\d{3})*(?:[.,]\\d+)?'
/** Units as they are written. No "in" (a word) and no bare "d" (of "3D"). */
const UNITS = 'mm²|mm³|mm/s²|mm/s|mm|cm|µm|μm|um|km|m|kg|mg|g|ml|l|kV|mV|V|mA|A|mAh|Ah|kWh|Wh|kW|W|kHz|MHz|GHz|Hz|°C|°F|K|kΩ|MΩ|Ω|ohm|Nm|Ncm|N|kPa|MPa|GPa|Pa|bar|psi|rpm|ms|min|h|s|dB|fps|dpi|kB|MB|GB|TB|lbs|lb|oz|inch|"|%'
/** "24 V", "2.5A", and sizes such as "300 x 300 x 5 mm". The number does not continue a word or a longer number (M3, EBB36), and the unit ends there. */
const MEASURE = `(?<![\\p{L}\\p{N}_.,])${NUMBER}(?:\\s?[x×]\\s?${NUMBER})*[ \\u00a0\\u202f]?(?:${UNITS})(?![\\p{L}\\p{N}])`

function pattern(words: MaskWords): RegExp {
  const bounded = (list: readonly string[]) =>
    list.filter((word) => word.trim() !== '').sort((a, b) => b.length - a.length).map(literal).join('|')
  const skus = bounded(words.skus)
  const keep = bounded(words.keep)
  return new RegExp(
    [
      '[⟦⟧]', // typed by someone: never to be read as a token of ours
      '<!--[\\s\\S]*?-->',
      '<\\/?[a-zA-Z][^<>]*>',
      '\\[\\/?[a-zA-Z_][\\w-]*(?:\\s[^\\][]*)?\\/?\\]',
      '(?:[hH][tT][tT][pP][sS]?:\\/\\/|www\\.)[^\\s<>"\'\\[\\]⟦⟧]*[^\\s<>"\'\\[\\]⟦⟧.,;:!?)]',
      '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+',
      '\\{[A-Za-z_][\\w.]*\\}|%(?:\\d+\\$)?[sd](?![\\p{L}])',
      skus && `(?<![\\p{L}\\p{N}_-])(?:${skus})(?![\\p{L}\\p{N}_-])`,
      MEASURE,
      keep && `${NOT_IN_A_WORD_BEFORE}(?:${keep})${NOT_IN_A_WORD_AFTER}`,
    ].filter(Boolean).join('|'),
    'gu',
  )
}

export function maskForTranslation(text: string, words: MaskWords): Masked {
  const tokens: Token[] = []
  const masked = text.replace(pattern(words), (original) => {
    const placeholder = `⟦${tokens.length + 1}⟧`
    tokens.push({ placeholder, original })
    return placeholder
  })
  return { text: masked, tokens }
}

/** The originals put back, provided every token is there exactly once and there is no other. */
export function unmask(translated: string, tokens: readonly Token[]): { ok: true; text: string } | { ok: false; missing: string[]; extra: string[] } {
  const originals = new Map(tokens.map((token) => [token.placeholder, token.original]))
  const seen = new Set<string>()
  const extra: string[] = []
  // A bracket of a token that is not whole is an invented one too.
  for (const [found] of translated.matchAll(/⟦\d+⟧|[⟦⟧]/gu)) {
    if (!originals.has(found) || seen.has(found)) extra.push(found)
    seen.add(found)
  }
  const missing = tokens.map((token) => token.placeholder).filter((placeholder) => !seen.has(placeholder))
  if (missing.length > 0 || extra.length > 0) return { ok: false, missing, extra }
  return { ok: true, text: translated.replace(/⟦\d+⟧/gu, (found) => originals.get(found)!) }
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0' }
/** The character references the sanitiser writes (and numeric ones), read back. */
export function decodeEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|nbsp|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, (whole, body: string) => {
    if (body[0] !== '#') return ENTITIES[body]!
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : Number(body.slice(1))
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole
  })
}
const escapeAttribute = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '"' ? '&quot;' : '&#39;'))

const TAG = /<[a-zA-Z][^<>]*>/g
const TEXT_ATTRIBUTE = /(\s(?:alt|title)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi

/** The texts a reader is given by `alt` and `title` attributes, decoded, each once; those without a letter are left alone. */
export function attributeTexts(html: string): string[] {
  const found = new Set<string>()
  for (const [tag] of html.matchAll(TAG)) {
    for (const match of tag.matchAll(TEXT_ATTRIBUTE)) {
      const value = decodeEntities(match[2] ?? match[3] ?? '')
      if (/\p{L}/u.test(value)) found.add(value)
    }
  }
  return [...found]
}

/** The attribute texts exchanged for their translations, escaped. */
export function replaceAttributeTexts(html: string, translations: ReadonlyMap<string, string>): string {
  return html.replace(TAG, (tag) =>
    tag.replace(TEXT_ATTRIBUTE, (whole, start: string, double: string | undefined, single: string | undefined) => {
      const translated = translations.get(decodeEntities(double ?? single ?? ''))
      return translated === undefined ? whole : `${start}"${escapeAttribute(translated)}"`
    }),
  )
}

/** About how much is translated, checked and remembered as one piece. */
export const SEGMENT_CHARS = 2500
const BLOCK_END = /<\/(?:p|h[1-6]|ul|ol|li|table|tr|blockquote|pre|div)>|<(?:br|hr)\s*\/?>|\n+/gi

/** Cuts a long text after block ends; the pieces joined are the text. A single block longer than the limit stays whole. */
export function splitAtBlocks(text: string, max: number = SEGMENT_CHARS): string[] {
  if (text.length <= max) return [text]
  const parts: string[] = []
  let start = 0
  let last = 0
  for (const match of [...text.matchAll(BLOCK_END), { index: text.length, 0: '' }]) {
    const end = match.index + match[0].length
    if (end - start > max && last > start) {
      parts.push(text.slice(start, last))
      start = last
    }
    last = end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

const count = (text: string, found: RegExp): number => text.match(found)?.length ?? 0
/** What a model can add and a page would read as markup, a shortcode or a link. */
const MARKUP: readonly RegExp[] = [/</g, />/g, /\[/g, /(?:https?:\/\/|www\.)/gi]
const REFERENCE = /&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);/g
/** Never storable: NUL and halves of surrogate pairs. In a one-line value also control characters and those that turn the direction of the text. */
const UNSTORABLE = /[\u0000\p{Cs}]/u
const HIDDEN = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Cs}\u202a-\u202e\u2066-\u2069]/u

/**
 * THE TOKEN CHECK of one translated segment, against its masked English: every token back exactly once, none invented, and no markup, shortcode, link or (in a plain value) character
 * reference that the English does not have. A translation that fails is never stored or remembered.
 */
export function tokenFailures(maskedSource: string, maskedTarget: string, html: boolean): ('placeholder_lost' | 'placeholder_invented' | 'html_changed')[] {
  const tokens = (maskedSource.match(/⟦\d+⟧/g) ?? []).map((placeholder) => ({ placeholder, original: '' }))
  const back = unmask(maskedTarget, tokens)
  const failures: ('placeholder_lost' | 'placeholder_invented' | 'html_changed')[] = []
  if (!back.ok && back.missing.length > 0) failures.push('placeholder_lost')
  if (!back.ok && back.extra.length > 0) failures.push('placeholder_invented')
  const added = [...MARKUP, ...(html ? [] : [REFERENCE])].some((found) => count(maskedTarget, found) > count(maskedSource, found))
  if (added || (html ? UNSTORABLE : HIDDEN).test(maskedTarget)) failures.push('html_changed')
  return failures
}
