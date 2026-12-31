/**
 * PRODUCT DESCRIPTION HTML: WHAT MAY BE STORED AND, LATER, SHOWN TO THE PUBLIC. A security boundary.
 *
 * Nothing of the input string is copied through. The input is read into tokens (tags, text, comments) and a NEW document is written from them: every `<`, `>`, `&` and quote in text and in
 * attribute values is escaped by the writer, only the tags below are ever written, each with only its own attributes, and the writer keeps the tags balanced and validly nested. A wrong
 * reading of odd input can therefore lose text, but cannot let markup through. Pure, linear in the length of the input, and its output put in again comes out unchanged.
 *
 *   tags         p, h2, h3, h4, ul, ol, li, strong, em, a[href], table, thead, tbody, tr, th[colspan, rowspan], td[colspan, rowspan], br, img[src, alt, width, height], pre, code,
 *                blockquote, sup, sub, del, hr. b is written as strong, i as em, h1 as h2, h5 and h6 as h4, figcaption as p; a table caption as a paragraph before its table.
 *   href         https, http, mailto, tel and site-relative paths. `//host` is another host and is written as https://host. An http(s) link gets rel="noopener".
 *   src          https and site-relative paths
 *   dropped      with their content: script, style, iframe, svg, math and the others in RAW_TEXT and DROPPED_CONTAINERS. Any other tag loses only itself (a block element leaves a line break).
 *   inline       an inline element open around a block is opened again inside it, and none is written without text or a picture.
 *   shortcodes   recognised BY NAME, never by form: the names WordPress and WooCommerce register (SHORTCODE_NAMES) and those the caller adds, exactly as written there, except SHORTCODE_ALLOWLIST. Their opening,
 *                closing and self-closing forms are removed (enclosed content stays), judged on the text a reader sees, so inline tags inside the brackets do not hide them (brackets in two blocks are not a pair); also in alt, and an
 *                address that holds one is refused. EVERY OTHER BRACKET STAYS as written: product texts hold printer configuration such as "[stepper_z]" and "[tmc2209 stepper_x]".
 */

/** `gswpts_table` (a table from a sheet) stays as text until the BOM tables replace it. */
export const SHORTCODE_ALLOWLIST: readonly string[] = ['gswpts_table']
/** The shortcodes WordPress and WooCommerce register themselves. */
const SHORTCODE_NAMES: readonly string[] = [
  'audio', 'caption', 'wp_caption', 'embed', 'gallery', 'playlist', 'video',
  'add_to_cart', 'add_to_cart_url', 'best_selling_products', 'featured_products', 'product', 'product_attribute', 'product_categories', 'product_category', 'product_page', 'products',
  'recent_products', 'related_products', 'sale_products', 'top_rated_products', 'shop_messages', 'woocommerce_cart', 'woocommerce_checkout', 'woocommerce_messages', 'woocommerce_my_account',
  'woocommerce_order_tracking',
]

/** Their content is not markup, so nothing in it is read: the element ends at its own end tag only. */
const RAW_TEXT: ReadonlySet<string> = new Set(['iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'script', 'style', 'textarea', 'title', 'xmp'])
const DROPPED_CONTAINERS: ReadonlySet<string> = new Set(['applet', 'audio', 'canvas', 'math', 'object', 'select', 'svg', 'template', 'video'])
/** Dropped tags that separate text: without a break "<div>a</div><div>b</div>" would read "ab". */
const BLOCKS: ReadonlySet<string> = new Set(['address', 'article', 'aside', 'center', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figure', 'footer', 'form', 'header', 'main', 'nav', 'section', 'summary'])
/** Tags written as another. */
const ALIASES: ReadonlyMap<string, string> = new Map([['b', 'strong'], ['i', 'em'], ['h1', 'h2'], ['h5', 'h4'], ['h6', 'h4'], ['figcaption', 'p']])

type Context = 'flow' | 'phrasing' | 'list' | 'table' | 'section' | 'row'
/** What each element may hold. */
const CONTEXT: Readonly<Record<string, Context>> = {
  li: 'flow', td: 'flow', th: 'flow', blockquote: 'flow',
  p: 'phrasing', h2: 'phrasing', h3: 'phrasing', h4: 'phrasing', pre: 'phrasing', strong: 'phrasing', em: 'phrasing', a: 'phrasing', code: 'phrasing', sup: 'phrasing', sub: 'phrasing', del: 'phrasing',
  ul: 'list', ol: 'list', table: 'table', thead: 'section', tbody: 'section', tr: 'row',
}
/** The elements a text or an inline element needs around it, by where it turns up. */
const WRAPPERS: Readonly<Record<Context, readonly string[]>> = { flow: [], phrasing: [], list: ['li'], table: ['tbody', 'tr', 'td'], section: ['tr', 'td'], row: ['td'] }
/** The inline elements that hold content. Each is written only around text or a picture. */
const INLINE: ReadonlySet<string> = new Set(['a', 'code', 'del', 'em', 'strong', 'sub', 'sup'])
const VOID: ReadonlySet<string> = new Set(['br', 'hr', 'img'])
const ALLOWED: ReadonlySet<string> = new Set([...Object.keys(CONTEXT), ...VOID])
/** A Map, as ENTITIES is: a tag or a reference may be called `constructor`. */
const ATTRIBUTES: ReadonlyMap<string, readonly string[]> = new Map([['a', ['href']], ['img', ['src', 'alt', 'width', 'height']], ['td', ['colspan', 'rowspan']], ['th', ['colspan', 'rowspan']]])
/** The depth at which opening stops (the content is kept). It bounds every search of the stack. */
const MAX_DEPTH = 50
/** How many wrappers an element may still need inside it; kept free so that text always has a valid place. */
const ROOM: Readonly<Record<string, number>> = { table: 3, thead: 2, tbody: 2, tr: 1, ul: 1, ol: 1 }

/** The character references of HTML 4, plus apos. The names from 160 to 255 are in the order of their characters. */
const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
const run = (first: number, names: string): [string, string][] => names.split(' ').map((name, index): [string, string] => [name, String.fromCodePoint(first + index)])
const named = (pairs: string): [string, string][] => pairs.split(' ').map((pair): [string, string] => [pair.slice(0, -5), String.fromCodePoint(parseInt(pair.slice(-4), 16))])
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['AMP', '&'], ['LT', '<'], ['GT', '>'], ['QUOT', '"'], ['COPY', '©'], ['REG', '®'],
  ...run(160, LATIN1),
  ...run(913, 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho'),
  ...run(931, 'Sigma Tau Upsilon Phi Chi Psi Omega'),
  ...run(945, 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega'),
  ...named('OElig:0152 oelig:0153 Scaron:0160 scaron:0161 Yuml:0178 fnof:0192 circ:02C6 tilde:02DC thetasym:03D1 upsih:03D2 piv:03D6 ensp:2002 emsp:2003 thinsp:2009 zwnj:200C zwj:200D lrm:200E rlm:200F'),
  ...named('ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201A ldquo:201C rdquo:201D bdquo:201E dagger:2020 Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203A'),
  ...named('oline:203E frasl:2044 euro:20AC image:2111 weierp:2118 real:211C trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21B5 lArr:21D0 uArr:21D1 rArr:21D2 dArr:21D3 hArr:21D4'),
  ...named('forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220B prod:220F sum:2211 minus:2212 lowast:2217 radic:221A prop:221D infin:221E ang:2220 and:2227 or:2228 cap:2229 cup:222A int:222B'),
  ...named('there4:2234 sim:223C cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22A5 sdot:22C5'),
  ...named('lceil:2308 rceil:2309 lfloor:230A rfloor:230B lang:27E8 rang:27E9 loz:25CA spades:2660 clubs:2663 hearts:2665 diams:2666'),
])
/** The names a browser also reads without a semicolon. */
// wms-connector-boundary-ok: 2026-12-28: HTML entity names, not a connector id
const OLD_NAMES: ReadonlySet<string> = new Set([...LATIN1.split(' '), 'amp', 'lt', 'gt', 'quot', 'AMP', 'LT', 'GT', 'QUOT', 'COPY', 'REG'])
/** What a numeric reference between 128 and 159 means on the web (Windows-1252), as browsers read it. */
const C1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'

/** In text a browser reads the old names without a semicolon ("&nbsp x"); in an attribute they are left as written. */
export function decodeEntities(value: string, inText = false): string {
  return value.replace(/&(#[xX][0-9a-fA-F]+;?|#[0-9]+;?|[a-zA-Z][a-zA-Z0-9]{0,31};?)/g, (whole, body: string) => {
    if (body[0] !== '#') {
      const full = body.endsWith(';') ? ENTITIES.get(body.slice(0, -1)) : undefined
      if (full !== undefined) return full
      if (inText) {
        for (let length = Math.min(6, body.length); length >= 2; length--) {
          const name = body.slice(0, length)
          if (OLD_NAMES.has(name)) return ENTITIES.get(name)! + body.slice(length)
        }
      }
      return whole
    }
    const hex = body[1] === 'x' || body[1] === 'X'
    const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
    if (code >= 128 && code <= 159) return C1[code - 128]
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code)
  })
}

/** Control characters that are not white space. */
const CONTROLS = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g
/** A half of a surrogate pair on its own: the database cannot store it. */
const LONE_SURROGATE = /\p{Cs}/gu
/** As a browser reads them. */
const lineFeeds = (value: string): string => value.replace(/\r\n?/g, '\n')
const HAS_CONTENT = /[^\t\n\f\r ]/

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '"' ? '&quot;' : '&#39;'))
}

/** An empty line: the end of a paragraph in plain text. No shortcode is read across one. */
const BLANK_LINE = /\n[\t\f ]*\n/
const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A place where a block begins or ends: the position in the text, and the block that holds what follows. */
type Break = { at: number; block: number }

/** What has been found of shortcodes: the names taken out, and the brackets that look like a shortcode of a name nobody listed. */
class Shortcodes {
  readonly removed = new Set<string>()
  readonly unknown = new Set<string>()
  /** A listed name as WordPress reads one: exactly as written, and not followed by a letter, a digit, `_` or `-`. */
  private readonly known: RegExp
  /** Unknown opening brackets seen, by name in lower case: a closing one later makes the pair worth reporting. */
  private readonly opened = new Map<string, string>()

  constructor(furtherNames: readonly string[]) {
    const names = [...SHORTCODE_NAMES, ...SHORTCODE_ALLOWLIST, ...furtherNames].filter((name) => name !== '')
    this.known = new RegExp(`(?:${names.sort((a, b) => b.length - a.length).map(literal).join('|')})(?![A-Za-z0-9_-])`, 'y')
  }

  /** The listed name a bracket opens or closes, or null. */
  private nameOf(bracket: string): string | null {
    this.known.lastIndex = bracket.startsWith('[/') ? 2 : 1
    return this.known.exec(bracket)?.[0] ?? null
  }

  /** Whether this bracket, from `[` to `]`, is to be removed. */
  private judge(bracket: string): boolean {
    if (BLANK_LINE.test(bracket)) return false
    const listed = this.nameOf(bracket)
    if (listed !== null) {
      if (SHORTCODE_ALLOWLIST.includes(listed)) return false
      this.removed.add(listed)
      return true
    }
    const match = /^\[(\/?)([A-Za-z0-9_-]+)(\s[^[\]]*|\/)?\]$/.exec(bracket)
    if (!match) return false
    const [, closing, name, args = ''] = match
    const key = name.toLowerCase()
    if (closing) {
      const opening = this.opened.get(key)
      if (opening !== undefined) this.unknown.add(opening)
    } else {
      this.opened.set(key, name)
      if (/\s[A-Za-z_-]+=(?:"[^"]*"|'[^']*')/.test(args)) this.unknown.add(name)
    }
    return false
  }

  /**
   * The stretches of `text` to remove, in order. One pass: a removal can complete the brackets around it, and those are then judged by their own `]`. A bracket inside a quoted value of a listed
   * shortcode is part of the value; otherwise the brackets judged hold no other. Nothing is matched across a block boundary (`breaks`), except that a quoted value may hold whole blocks: its
   * quotes must stand in the same block.
   */
  find(text: string, breaks: readonly Break[] = []): [number, number][] {
    if (!text.includes(']')) return []
    const removed: [number, number][] = []
    /** The pieces that remain: where each starts in `text`, and itself. */
    const kept: { at: number; piece: string }[] = []
    /** The brackets that remain, in order: where each is in `kept`, whether it opens, and (once asked) whether it opens a listed name. */
    const brackets: { index: number; open: boolean; listed?: boolean }[] = []
    let at = 0
    let nextBreak = 0
    let lastBreak = 0
    let block = 0
    /** Where the quoted value being read ends, or -1. */
    let quotedTo = -1
    for (const piece of text.split(/([[\]"'])/)) {
      if (piece === '') continue
      const start = at
      at += piece.length
      while (nextBreak < breaks.length && breaks[nextBreak].at <= start) {
        const passed = breaks[nextBreak++]
        block = passed.block
        if (quotedTo === -1 || passed.at > quotedTo) lastBreak = passed.at
      }
      if (quotedTo !== -1) {
        kept.push({ at: start, piece })
        if (start === quotedTo) quotedTo = -1
        continue
      }
      const last = brackets[brackets.length - 1]
      if ((piece === '"' || piece === "'") && last?.open && /=\s*$/.test(kept[kept.length - 1].piece)) {
        // wms-connector-boundary-ok: 2026-12-28: the text of the description being sanitised
        last.listed ??= this.nameOf(kept.slice(last.index).map((part) => part.piece).join('')) !== null
        if (last.listed) {
          // A quote that is never closed in this block is an ordinary character.
          const end = text.indexOf(piece, at)
          if (end !== -1 && blockAt(breaks, nextBreak, end, block) === block && !BLANK_LINE.test(text.slice(start, end))) quotedTo = end
        }
      }
      if (piece === '[') brackets.push({ index: kept.length, open: true })
      kept.push({ at: start, piece })
      if (piece !== ']') continue
      const opening = brackets[brackets.length - 1]
      // wms-connector-boundary-ok: 2026-12-28: the text of the description being sanitised
      if (opening?.open && lastBreak <= kept[opening.index].at && this.judge(kept.slice(opening.index).map((part) => part.piece).join(''))) {
        const from = kept[opening.index].at
        while (removed.length > 0 && removed[removed.length - 1][0] >= from) removed.pop()
        removed.push([from, at])
        kept.length = opening.index
        brackets.pop()
        continue
      }
      brackets.push({ index: kept.length - 1, open: false })
    }
    return removed
  }

  strip(text: string): string {
    return cut(text, 0, this.find(text), { next: 0 })
  }
}

/** The block that holds position `at`: `block`, unless one of the breaks from `next` on comes before it. */
function blockAt(breaks: readonly Break[], next: number, at: number, block: number): number {
  let low = next
  let high = breaks.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (breaks[middle].at <= at) low = middle + 1
    else high = middle
  }
  return low === next ? block : breaks[low - 1].block
}

/** `text`, which starts at `start` of the whole, without the stretches of `ranges`. `from` remembers the first range that may still matter, so that a walk over many texts stays linear. */
function cut(text: string, start: number, ranges: readonly [number, number][], from: { next: number }): string {
  const end = start + text.length
  while (from.next < ranges.length && ranges[from.next][1] <= start) from.next++
  let result = ''
  let done = start
  for (let index = from.next; index < ranges.length && ranges[index][0] < end; index++) {
    const [first, last] = ranges[index]
    if (first > done) result += text.slice(done - start, first - start)
    done = Math.max(done, last)
  }
  return done === start ? text : result + text.slice(done - start)
}

/** The URL to write, or null. What is checked is exactly what is written. */
function safeAddress(value: string, kind: 'href' | 'src'): { url: string; otherHost: boolean } | null {
  const url = value
    .replace(CONTROLS, '')
    .replace(/[\t\n\r\f]/g, '')
    .replace(LONE_SURROGATE, '')
    .trim()
    .replace(/[\s\u200b]/g, '%20')
  if (url.includes('\\')) return null
  if (url.startsWith('//')) return /^\/\/[^/?#%]/.test(url) ? { url: `https:${url}`, otherHost: true } : null
  if (url.startsWith('/')) return { url, otherHost: false }
  if ((kind === 'src' ? /^https:\/\/[^/?#%]/i : /^https?:\/\/[^/?#%]/i).test(url)) return { url, otherHost: true }
  return kind === 'href' && /^(?:mailto|tel):./i.test(url) ? { url, otherHost: false } : null
}

/** An https or site-relative address as it may be written into a page, or null: the rule of a picture's address. The value is plain text, not markup. */
export function safePublicAddress(value: string): string | null {
  return safeAddress(value, 'src')?.url ?? null
}

/** The URL of an attribute. One that holds a shortcode is refused: the storefront would run it. */
function attributeAddress(raw: string, kind: 'href' | 'src', shortcodes: Shortcodes): { url: string; otherHost: boolean } | null {
  const address = safeAddress(decodeEntities(raw), kind)
  return address && shortcodes.strip(address.url) === address.url ? address : null
}

/** A span of a table cell, 1 to 100, or null. */
function span(value: string | undefined): number | null {
  const number = value !== undefined && /^[0-9]{1,3}$/.test(value) ? Number(value) : 0
  return number >= 1 && number <= 100 ? number : null
}

/** The opening tag to write, or null where the element is nothing without what it lacks. */
function openingTag(name: string, attributes: ReadonlyMap<string, string>, shortcodes: Shortcodes): string | null {
  if (name === 'a') {
    const href = attributeAddress(attributes.get('href') ?? '', 'href', shortcodes)
    return href ? `<a href="${escapeHtml(href.url)}"${href.otherHost ? ' rel="noopener"' : ''}>` : null
  }
  if (name === 'img') {
    const src = attributeAddress(attributes.get('src') ?? '', 'src', shortcodes)
    if (!src) return null
    let tag = `<img src="${escapeHtml(src.url)}"`
    const alt = attributes.get('alt')
    if (alt !== undefined) tag += ` alt="${escapeHtml(shortcodes.strip(lineFeeds(decodeEntities(alt)).replace(CONTROLS, '').replace(LONE_SURROGATE, '')))}"`
    for (const size of ['width', 'height']) {
      const value = attributes.get(size)
      if (value !== undefined && /^[0-9]{1,5}$/.test(value)) tag += ` ${size}="${value}"`
    }
    return `${tag}>`
  }
  if (name === 'td' || name === 'th') {
    let tag = `<${name}`
    for (const key of ['colspan', 'rowspan']) {
      const value = span(attributes.get(key))
      if (value !== null) tag += ` ${key}="${value}"`
    }
    return `${tag}>`
  }
  return `<${name}>`
}

/** What the writer has decided to write, before shortcodes and elements without content are taken out. */
type Event =
  | { kind: 'open'; name: string; tag: string; optional: boolean }
  | { kind: 'close'; name: string }
  | { kind: 'void'; name: string; tag: string }
  /** `blank`: white space only. `dropped`: the dropped block tags that this line break stands for, 1 where one opened and -1 where one closed. */
  | { kind: 'text'; value: string; blank: boolean; dropped: number[] }

/** An inline element the source has open. It is written where content arrives, also again inside a block that interrupted it. */
type Inline = { name: string; tag: string; count: number; depth: number; blocks: number; written: boolean }

/** Unlike the other inline elements, these end with the block they were opened in, as in a browser. */
const ENDS_WITH_BLOCK: ReadonlySet<string> = new Set(['sup', 'sub', 'del'])

class Writer {
  private readonly events: Event[] = []
  private readonly stack: string[] = []
  /** For each element of the stack, whether the writer added it around something (a paragraph, a list, a row). */
  private readonly implied: boolean[] = []
  /** The dropped blocks (`div` and the like) that are open. */
  private blocks = 0
  /** At most one of each name, in the order the source opened them. */
  private active: Inline[] = []
  /** The stack length under the paragraph of a table caption, while one is being written. */
  private caption: number | null = null
  /** The characters of tags that may still be written again: it keeps a long link over very many blocks from multiplying. */
  private reopening: number

  constructor(private readonly shortcodes: Shortcodes, inputLength: number) {
    this.reopening = inputLength + 10_000
  }

  private context(): Context {
    const top = this.stack[this.stack.length - 1]
    return top === undefined ? 'flow' : CONTEXT[top]
  }

  private push(name: string, tag = `<${name}>`, optional = INLINE.has(name), implied = false): void {
    if (VOID.has(name)) {
      this.events.push({ kind: 'void', name, tag })
      return
    }
    this.events.push({ kind: 'open', name, tag, optional })
    this.stack.push(name)
    this.implied.push(implied)
  }

  private wrap(wrappers: readonly string[]): void {
    for (const wrapper of wrappers) this.push(wrapper, `<${wrapper}>`, false, true)
  }

  private popTo(length: number): void {
    while (this.stack.length > length) {
      const name = this.stack.pop()!
      this.events.push({ kind: 'close', name })
      const implied = this.implied.pop()
      if (!INLINE.has(name)) {
        const inside = (inline: Inline): boolean => ENDS_WITH_BLOCK.has(inline.name) && inline.depth > this.stack.length
        // An element the writer added is not the block they were opened in: they stay open around what comes next.
        if (!implied) this.active = this.active.filter((inline) => !inside(inline))
        else for (const inline of this.active) if (inside(inline)) inline.depth = this.stack.length
      }
      // What was opened inside a cell does not go on outside it.
      if (name === 'td' || name === 'th') this.active = this.active.filter((inline) => inline.depth <= this.stack.length)
    }
  }

  private closeInline(): void {
    while (this.context() === 'phrasing') this.popTo(this.stack.length - 1)
  }

  private writeInline(): void {
    for (const inline of [...this.active]) {
      if (this.stack.includes(inline.name) || this.stack.length + 1 > MAX_DEPTH) continue
      if (inline.written) {
        const cost = inline.tag.length + inline.name.length + 3
        if (cost > this.reopening) continue
        this.reopening -= cost
      }
      inline.written = true
      this.push(inline.name, inline.tag)
    }
  }

  addText(value: string, dropped?: 1 | -1): void {
    const clean = lineFeeds(value).replace(CONTROLS, '')
    if (clean === '') return
    const blank = !HAS_CONTENT.test(clean)
    if (!blank) {
      this.wrap(WRAPPERS[this.context()])
      this.writeInline()
    }
    // White space in a row is kept as one event, so that nothing ever walks back over more than one.
    const last = this.events[this.events.length - 1]
    if (blank && last?.kind === 'text' && last.blank) {
      last.value += clean
      if (dropped) last.dropped.push(dropped)
    } else this.events.push({ kind: 'text', value: clean, blank, dropped: dropped ? [dropped] : [] })
  }

  /** A dropped block tag: it leaves a line break, and a `sup`, `sub` or `del` opened in the block ends with it. */
  private dropBlock(closing: boolean): void {
    if (!closing) {
      this.addText('\n', 1)
      this.blocks++
      return
    }
    if (this.blocks > 0) {
      for (const inline of this.active.filter((each) => ENDS_WITH_BLOCK.has(each.name) && each.blocks >= this.blocks)) this.endInline(inline.name)
      this.blocks--
    }
    this.addText('\n', -1)
  }

  private endInline(name: string): void {
    this.active = this.active.filter((inline) => inline.name !== name)
    const index = this.stack.lastIndexOf(name)
    if (index !== -1) this.popTo(index)
  }

  private openInline(name: string, tag: string | null): void {
    // A link ends the link before it.
    if (name === 'a') this.endInline('a')
    if (tag === null) return
    const open = this.active.find((inline) => inline.name === name)
    if (open) open.count++
    else this.active.push({ name, tag, count: 1, depth: this.stack.length, blocks: this.blocks, written: false })
  }

  /** A caption of a table that holds nothing yet is written as a paragraph before it; the table is opened again after. */
  private openCaption(): void {
    let index = this.events.length - 1
    const trailing = this.events[index]
    if (trailing?.kind === 'text' && trailing.blank) index--
    const last = this.events[index]
    if (this.stack[this.stack.length - 1] !== 'table' || last?.kind !== 'open' || last.name !== 'table') {
      this.addText('\n')
      return
    }
    // Only white space follows the table's tag.
    this.events.splice(index, 1)
    this.stack.pop()
    this.implied.pop()
    this.caption = this.stack.length
    this.push('p', '<p>', true)
  }

  private endCaption(): void {
    if (this.caption === null) return
    this.popTo(this.caption)
    this.caption = null
    this.push('table')
  }

  open(sourceName: string, attributes: ReadonlyMap<string, string>): void {
    const name = ALIASES.get(sourceName) ?? sourceName
    if (name === 'caption' || name === 'table' || name === 'thead' || name === 'tbody' || name === 'tr' || name === 'td' || name === 'th') this.endCaption()
    if (name === 'caption') {
      this.openCaption()
      return
    }
    if (!ALLOWED.has(name)) {
      if (BLOCKS.has(name)) this.dropBlock(false)
      return
    }
    const tag = openingTag(name, attributes, this.shortcodes)
    if (INLINE.has(name)) {
      this.openInline(name, tag)
      return
    }
    if (tag === null) return
    let wrappers: readonly string[] | null = null
    if (name === 'li') {
      let list = this.stack.length - 1
      while (list >= 0 && !['ul', 'ol', 'table', 'td', 'th'].includes(this.stack[list])) list--
      if (this.stack[list] === 'ul' || this.stack[list] === 'ol') {
        this.popTo(list + 1)
        wrappers = []
      } else {
        this.closeInline()
        wrappers = [...WRAPPERS[this.context()], 'ul']
      }
    } else if (name === 'thead' || name === 'tbody' || name === 'tr' || name === 'td' || name === 'th') {
      const table = this.stack.lastIndexOf('table')
      // A row or a cell with no table is not made into one.
      if (table === -1) {
        this.addText('\n')
        return
      }
      let section = this.stack.length - 1
      while (section > table && this.stack[section] !== 'thead' && this.stack[section] !== 'tbody') section--
      let row = this.stack.length - 1
      while (row > table && this.stack[row] !== 'tr') row--
      if (name === 'thead' || name === 'tbody') {
        this.popTo(table + 1)
        wrappers = []
      } else if (name === 'tr') {
        this.popTo((section > table ? section : table) + 1)
        wrappers = section > table ? [] : ['tbody']
      } else {
        this.popTo((row > table ? row : section > table ? section : table) + 1)
        wrappers = row > table ? [] : section > table ? ['tr'] : ['tbody', 'tr']
      }
    } else if (name !== 'br' && name !== 'img') {
      this.closeInline()
    }
    wrappers ??= WRAPPERS[this.context()]
    if (this.stack.length + wrappers.length + 1 + (ROOM[name] ?? 0) > MAX_DEPTH) return
    this.wrap(wrappers)
    if (name === 'img') this.writeInline()
    this.push(name, tag)
  }

  close(sourceName: string): void {
    const name = ALIASES.get(sourceName) ?? sourceName
    if (INLINE.has(name)) {
      const open = this.active.find((inline) => inline.name === name)
      if (open && --open.count === 0) this.endInline(name)
      return
    }
    if (name === 'caption') {
      if (this.caption === null) this.addText('\n')
      else this.endCaption()
      return
    }
    const tablePart = name === 'thead' || name === 'tbody' || name === 'tr' || name === 'td' || name === 'th'
    if (tablePart || name === 'table') this.endCaption()
    if (!ALLOWED.has(name) || VOID.has(name)) {
      if (BLOCKS.has(name)) this.dropBlock(true)
      return
    }
    // An end tag closes nothing outside the table it is in (or, for an ordinary element, outside its cell or caption).
    for (let index = this.stack.length - 1; index >= (this.caption ?? 0); index--) {
      if (this.stack[index] === name) {
        this.popTo(index)
        return
      }
      if (this.stack[index] === 'table' || (!tablePart && name !== 'table' && (this.stack[index] === 'td' || this.stack[index] === 'th'))) return
    }
  }

  /**
   * The document: shortcodes are found in the text a reader sees (the texts joined, the tags between them aside), then everything is written. An optional element (an inline one) is written
   * only once it has text or a picture, so white space and breaks before that stand outside it, as they would if this output were read again.
   */
  end(): string {
    this.endCaption()
    this.popTo(0)
    /** Where in the joined text a block begins or ends, and which block holds what follows. */
    const breaks: Break[] = []
    const blocks = [0]
    let made = 0
    let length = 0
    const enter = (change: number): void => {
      if (change === 1) blocks.push(++made)
      else if (change === -1 && blocks.length > 1) blocks.pop()
      breaks.push({ at: length, block: blocks[blocks.length - 1] })
    }
    for (const event of this.events) {
      if (event.kind === 'text') {
        event.value = event.value.replace(LONE_SURROGATE, '')
        for (const change of event.dropped) enter(change)
        length += event.value.length
      } else if (!INLINE.has(event.name) && (event.kind !== 'void' || event.name === 'hr')) {
        enter(event.kind === 'open' ? 1 : event.kind === 'close' ? -1 : 0)
      }
    }
    // wms-connector-boundary-ok: 2026-12-28: the text of the description being sanitised
    const ranges = this.shortcodes.find(this.events.map((event) => (event.kind === 'text' ? event.value : '')).join(''), breaks)

    const out: string[] = []
    const open: { tag: string; optional: boolean; written: boolean }[] = []
    let waiting = 0
    let offset = 0
    const from = { next: 0 }
    /** Just after `<pre>`, where a browser drops one line feed. */
    let afterPre = false
    const write = (piece: string): void => {
      out.push(piece)
      afterPre = piece === '<pre>'
    }
    const writeOpen = (): void => {
      for (let index = open.length - waiting; index < open.length; index++) {
        open[index].written = true
        write(open[index].tag)
      }
      waiting = 0
    }
    /** A `[` has been written in this block. */
    let bracket = false
    for (const event of this.events) {
      if (event.kind === 'text') {
        let value = cut(event.value, offset, ranges, from)
        offset += event.value.length
        if (value === '') continue
        // A dropped block leaves nothing but its line break. Where a bracket stands open in front of it, the break is made a blank line, so that the stored text is read the same way again.
        if (event.dropped.length > 0 && bracket) value += '\n'
        bracket ||= value.includes('[')
        if (HAS_CONTENT.test(value)) writeOpen()
        write(`${afterPre && value.startsWith('\n') ? '\n' : ''}${escapeHtml(value)}`)
        continue
      }
      if (!INLINE.has(event.name) && (event.kind !== 'void' || event.name === 'hr')) bracket = false
      if (event.kind === 'void') {
        if (event.name === 'img') writeOpen()
        write(event.tag)
      } else if (event.kind === 'open') {
        // Something that must be written takes what waits around it with it.
        if (!event.optional) writeOpen()
        open.push({ tag: event.tag, optional: event.optional, written: !event.optional })
        if (event.optional) waiting++
        else write(event.tag)
      } else {
        const element = open.pop()!
        if (element.written) write(`</${event.name}>`)
        else waiting--
      }
    }
    // wms-connector-boundary-ok: 2026-12-28: the markup the sanitiser writes
    return out.join('')
  }
}

type Tag = { name: string; closing: boolean; selfClosing: boolean; attributes: Map<string, string>; end: number; complete: boolean }

/** Sticky, so that each reads from one position and never searches. */
const TAG_NAME = /[^\t\n\f\r />]*/y
const SPACE_OR_SLASH = /[\t\n\f\r /]*/y
const SPACE = /[\t\n\f\r ]*/y
const ATTRIBUTE_NAME = /=?[^\t\n\f\r />=]*/y
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y

function readAt(pattern: RegExp, input: string, at: number): string {
  pattern.lastIndex = at
  return pattern.exec(input)?.[0] ?? ''
}

/** The tag whose name starts at `at`. A tag the input ends inside is not complete. */
function readTag(input: string, at: number, closing: boolean): Tag {
  const rawName = readAt(TAG_NAME, input, at)
  const name = rawName.toLowerCase()
  const attributes = new Map<string, string>()
  const wanted = closing ? undefined : ATTRIBUTES.get(name)
  let i = at + rawName.length
  const incomplete = (): Tag => ({ name, closing, selfClosing: false, attributes, end: input.length, complete: false })
  for (;;) {
    const skipped = readAt(SPACE_OR_SLASH, input, i)
    i += skipped.length
    if (i >= input.length) return incomplete()
    if (input[i] === '>') return { name, closing, selfClosing: skipped.endsWith('/'), attributes, end: i + 1, complete: true }
    const attribute = readAt(ATTRIBUTE_NAME, input, i)
    i += attribute.length
    i += readAt(SPACE, input, i).length
    let value = ''
    if (input[i] === '=') {
      i++
      i += readAt(SPACE, input, i).length
      const quote = input[i]
      if (quote === '"' || quote === "'") {
        const close = input.indexOf(quote, i + 1)
        if (close === -1) return incomplete()
        value = input.slice(i + 1, close)
        i = close + 1
      } else {
        value = readAt(UNQUOTED_VALUE, input, i)
        i += value.length
      }
    }
    const key = attribute.toLowerCase()
    if (wanted?.includes(key) && !attributes.has(key)) attributes.set(key, value)
  }
}

/** Where to go on after the content of a raw-text element: past its end tag, or the end of the input. */
function skipRawText(input: string, from: number, name: string): number {
  if (name === 'plaintext') return input.length
  const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi')
  endTag.lastIndex = from
  const match = endTag.exec(input)
  return match ? readTag(input, match.index + 2, true).end : input.length
}

/** Where to go on after `<!...`, `<?...` or `</` not followed by a letter. */
function skipDeclaration(input: string, at: number): number {
  const [opening, closing] = input.startsWith('<!--', at) ? ['<!', '-->'] : input.startsWith('<![CDATA[', at) ? ['<![CDATA[', ']]>'] : ['<!', '>']
  const found = input.indexOf(closing, at + opening.length)
  return found === -1 ? input.length : found + closing.length
}

/** The line feed a browser drops just after `<pre>`. */
const FIRST_LINE_FEED = /\n|&#(?:0*10|[xX]0*[aA]);/y

function write(html: string, shortcodes: Shortcodes): string {
  const input = lineFeeds(html.replaceAll('\u0000', ''))
  const writer = new Writer(shortcodes, input.length)
  /** Open dropped containers by name: while there is one, nothing is written. */
  const dropped = new Map<string, number>()
  let inside = 0
  let i = 0
  const emit = (text: string): void => {
    if (inside === 0 && text !== '') writer.addText(decodeEntities(text, true))
  }
  /** Where the text that has not been written yet starts: entities are decoded over a whole run of it. */
  let textFrom = 0
  while (i < input.length) {
    const lt = input.indexOf('<', i)
    if (lt === -1) break
    const next = input[lt + 1] ?? ''
    const closing = next === '/'
    const isTag = /[a-zA-Z]/.test(closing ? (input[lt + 2] ?? '') : next)
    if (!isTag && !closing && next !== '!' && next !== '?') {
      // A `<` that starts nothing is text.
      i = lt + 1
      continue
    }
    emit(input.slice(textFrom, lt))
    if (!isTag) {
      i = textFrom = skipDeclaration(input, lt)
      continue
    }
    const tag = readTag(input, lt + (closing ? 2 : 1), closing)
    i = textFrom = tag.end
    if (!tag.complete) continue
    const { name } = tag
    const count = dropped.get(name) ?? 0
    if (tag.closing) {
      if (count > 0) {
        dropped.set(name, count - 1)
        inside--
      } else if (inside === 0) writer.close(name)
    } else if (RAW_TEXT.has(name)) {
      // In a drawing `<title/>` is closed by its slash.
      if (tag.selfClosing && ((dropped.get('svg') ?? 0) > 0 || (dropped.get('math') ?? 0) > 0)) continue
      i = textFrom = skipRawText(input, i, name)
    } else if (DROPPED_CONTAINERS.has(name)) {
      if (tag.selfClosing && (name === 'svg' || name === 'math')) continue
      dropped.set(name, count + 1)
      inside++
    } else if (inside === 0) {
      writer.open(name, tag.attributes)
      if (name === 'pre') i = textFrom = i + readAt(FIRST_LINE_FEED, input, i).length
    }
  }
  emit(input.slice(textFrom))
  return writer.end()
}

/** The description as it may be stored and shown. `furtherShortcodes` are names to remove besides the registered ones: the import gets them from the shop. */
export function sanitiseDescriptionHtml(html: string, furtherShortcodes: readonly string[] = []): string {
  return write(html, new Shortcodes(furtherShortcodes))
}

/**
 * What the import lists, each name once, as written: `removed` are the shortcodes `sanitiseDescriptionHtml` takes out; `unknown` are brackets of a name nobody listed that have `name="..."` or a
 * matching closing bracket, which stay as text for a person to judge.
 */
export function findShortcodes(html: string, furtherShortcodes: readonly string[] = []): { removed: string[]; unknown: string[] } {
  const shortcodes = new Shortcodes(furtherShortcodes)
  write(html, shortcodes)
  return { removed: [...shortcodes.removed].sort(), unknown: [...shortcodes.unknown].sort() }
}
