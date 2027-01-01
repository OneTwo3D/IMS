/**
 * WHAT MUST COME BACK UNCHANGED IS TAKEN OUT BEFORE A TEXT IS SENT, and put back afterwards (the shop's translation plugin, Masker.php). Each piece becomes a token ⟦n⟧:
 * comments, tags, shortcodes, web and mail addresses, {placeholders} and %s, the product's SKUs, numbers with their units and the names that are never translated (glossary.ts).
 * Glossary TERMS are not masked. All of it is found in ONE pass over the text, so that nothing is ever read inside a token.
 */
import { decodeEntities as asTheSanitiserReads } from '../copy/sanitise'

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
  // Never inside a tag or a comment: a line break in a picture text is not a place to cut.
  const whole = [...text.matchAll(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^<>]*>/g)].map((match) => [match.index, match.index + match[0].length] as const)
  const inside = (at: number) => whole.some(([from, to]) => at > from && at < to)
  const parts: string[] = []
  let start = 0
  let last = 0
  for (const match of [...[...text.matchAll(BLOCK_END)].filter((found) => !inside(found.index + found[0].length)), { index: text.length, 0: '' }]) {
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
/** What a model can add and a page would read as markup or a shortcode. */
const MARKUP: readonly RegExp[] = [/</g, />/g, /\[/g, /[⟦⟧]/g]
const REFERENCE = /&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);/g
/** Never storable: NUL and halves of surrogate pairs. */
const UNSTORABLE = /[\u0000\p{Cs}]/u
/** Control characters and those that are not seen or turn the direction of the text. */
const HIDDEN = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

/** Not seen, so that they hide in a word or split an address. Not the emoji selectors. */
const ZERO_WIDTH = /[\u00ad\u034f\u115f\u1160\u200b-\u200d\u2060-\u2064\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu

/**
 * ENDINGS THAT MAKE "name.ending" A WEB ADDRESS, in two lists. The first count in any letter case: two-part ones ("com.au") and those that are no common word, although a space missing before
 * "Info", "Link", "Net", "Shop" or "Click" is then taken for an address too, which costs one refused part. Those that are a word, an abbreviation or a unit ("Ende.es" with a space missing,
 * "setup.sh") count only with a path, port, query or fragment behind them; with "www." before them they are caught as addresses anyway. A name of one letter ("t.me/x") counts only with a
 * path. Other endings, and most non-Latin ones, pass (docs/product-master.md).
 */
const PLAIN_ENDINGS = '(?:com|co|org|net)\\.\\p{L}{2}|com|net|org|info|biz|shop|store|xyz|link|click|travel|io|ai|vip|uk|ch|nl|pl|pt|dk|fi|cz|ru|cn|jp|kr|br|nz|gg|ly|example|invalid|рф|рус|укр'
const WORD_ENDINGS = 'es|no|at|in|to|me|be|it|de|fr|se|sh|co|us|ca|au|ie|eu|tv|cc|app|top|dev|online|site|test|tech|cloud|live|page|club|do'
const NOT_ENDED = '(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])'
const BEFORE = '(?<![\\p{L}\\p{N}_.@-])'
const domain = (endings: string, behind: string): RegExp =>
  new RegExp(`${BEFORE}(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?\\.)*[\\p{L}\\p{N}-]{2,}\\.(?:${endings})${NOT_ENDED}${behind}`, 'giu')
/** A domain the English has, in whatever letter case and however often, is not an added one. */
const DOMAINS: readonly RegExp[] = [
  domain(PLAIN_ENDINGS, ''),
  // A slash counts with or without something behind it; ":", "?" and "#" only with something behind them, as they also end a sentence.
  domain(WORD_ENDINGS, '(?=\\/|[:?#][^\\s<>"\'])'),
  new RegExp(`${BEFORE}[\\p{L}\\p{N}]\\.(?:${PLAIN_ENDINGS}|${WORD_ENDINGS})${NOT_ENDED}(?=\\/[^\\s<>"'])`, 'giu'),
]

/** Raised when a check changes, so that a part refused under the old checks is asked again (memory.ts). */
export const CHECKS_VERSION = 2

/** Addresses, mail addresses and {placeholders}, each as written. */
const ADDED: readonly (readonly ['html_changed' | 'placeholder_invented', RegExp])[] = [
  ['html_changed', /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<![\p{L}\p{N}:])\/\/(?=[\p{L}\p{N}])|www\.|(?<![\p{L}\p{N}_-])(?:(?:mailto|javascript):(?=\S)|data:(?=[\w.+-]*\/|[;,])))[^\s<>"']*/giu],
  // Lower case only: "Tel:+49 1" is a label in front of a number. A link in an href is markup, and refused as that.
  ['html_changed', /(?<![\p{L}\p{N}_-])tel:(?=\+?\d[\d().-]{3})[^\s<>"']*/gu],
  ['html_changed', /[\p{L}\p{N}_.+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu],
  // An IP address only with a port or a path (a scheme is caught above): "Version 1.2.3.4" is a number.
  ['html_changed', /(?<![\p{L}\p{N}_.])(?:\d{1,3}\.){3}\d{1,3}(?=:\d|\/[^\s<>"'])/gu],
  ['placeholder_invented', /\{[A-Za-z_][\w.]*\}|%(?:\d+\$)?[sd](?![\p{L}])/gu],
]

/** Whether `target` holds something of this kind that `source` does not have, or has less often. */
function more(source: string, target: string, found: RegExp): boolean {
  const left = new Map<string, number>()
  for (const [text] of source.matchAll(found)) left.set(text, (left.get(text) ?? 0) + 1)
  for (const [text] of target.matchAll(found)) {
    const times = left.get(text) ?? 0
    if (times === 0) return true
    left.set(text, times - 1)
  }
  return false
}

/** Whether `target` names a domain that `source` does not. */
function otherDomain(source: string, target: string, found: RegExp): boolean {
  const known = new Set((source.match(found) ?? []).map((name) => name.toLowerCase()))
  return (target.match(found) ?? []).some((name) => !known.has(name.toLowerCase()))
}

/**
 * THE TOKEN CHECK of one translated segment, against its masked English: every token back exactly once, none invented, and no markup, shortcode, address, mail address, placeholder or hidden
 * character that the English does not have. In a description both are read as the sanitiser reads them, character references decoded, so that nothing comes back written around the check; a plain value
 * is stored as written. In both, no character reference that the English does not have is left or taken. A translation that fails is never stored or remembered.
 */
export function tokenFailures(maskedSource: string, maskedTarget: string, html: boolean): ('placeholder_lost' | 'placeholder_invented' | 'html_changed')[] {
  const tokens = (maskedSource.match(/⟦\d+⟧/g) ?? []).map((placeholder) => ({ placeholder, original: '' }))
  const back = unmask(maskedTarget, tokens)
  const failures = new Set<'placeholder_lost' | 'placeholder_invented' | 'html_changed'>()
  if (!back.ok && back.missing.length > 0) failures.add('placeholder_lost')
  if (!back.ok && back.extra.length > 0) failures.add('placeholder_invented')
  const read = (text: string) => (html ? asTheSanitiserReads(text, true) : text)
  const [source, target] = [read(maskedSource), read(maskedTarget)]
  if (MARKUP.some((found) => count(target, found) > count(source, found))) failures.add('html_changed')
  // Without the tokens: a token is not part of an address.
  // Addresses are looked for as a reader sees them: without what has no width, and with a wide full stop as a full stop.
  const plain = (text: string) => text.replace(/⟦\d+⟧/g, ' ').replace(ZERO_WIDTH, '').replace(/[\u3002\uff0e\uff61]/g, '.')
  const [from, to] = [plain(source), plain(target)]
  for (const [code, found] of ADDED) if (more(from, to, found)) failures.add(code)
  if (DOMAINS.some((found) => otherDomain(from, to, found))) failures.add('html_changed')
  if (more(source, target, REFERENCE) || more(source, target, ZERO_WIDTH)) failures.add('html_changed')
  if (UNSTORABLE.test(target) || (html ? count(target, HIDDEN) > count(source, HIDDEN) : count(target, HIDDEN) > 0)) failures.add('html_changed')
  return [...failures]
}

/** The elements of a description, each as the path of the elements around it and whether it holds anything, in no order; a tag that closes nothing or stays open is listed too. */
function nesting(html: string): string {
  const found: string[] = []
  const open: { name: string; filled: boolean }[] = []
  const path = () => open.map((element) => element.name).join('>')
  const filled = () => {
    const parent = open.at(-1)
    if (parent) parent.filled = true
  }
  for (const [piece] of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<\/?[a-zA-Z][^<>]*>|[^<]+|</g)) {
    const tag = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)[^<>]*?(\/?)>$/.exec(piece)
    if (!tag) {
      if (piece.trim() !== '') filled()
      continue
    }
    const name = tag[2]!.toLowerCase()
    if (tag[1]) {
      if (open.at(-1)?.name !== name) found.push(`closes ${path()}>/${name}`)
      else {
        found.push(`${path()} ${open.at(-1)!.filled}`)
        open.pop()
      }
      continue
    }
    filled()
    if (tag[3] || /^(?:br|img|hr|input|wbr|source|col|meta|link)$/.test(name)) found.push(`${path()}>${name}`)
    else open.push({ name, filled: false })
  }
  for (; open.length > 0; open.pop()) found.push(`open ${path()}`)
  return found.sort().join('\n')
}

/** Whether the tags of a translated piece are nested otherwise than the English ones. Another order of the same elements is not. */
export const nestingDiffers = (source: string, target: string): boolean => nesting(source) !== nesting(target)
