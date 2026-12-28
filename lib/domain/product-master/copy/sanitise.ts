/**
 * PRODUCT DESCRIPTION HTML: WHAT MAY BE STORED AND, LATER, SHOWN TO THE PUBLIC. A security boundary.
 *
 * Nothing of the input string is copied through. The input is read into tokens (tags, text, comments) and a NEW document is written from them: every `<`, `>`, `&` and quote in text and in
 * attribute values is escaped by the writer, only the tags below are ever written, each with only its own attributes, and the writer keeps the tags balanced and validly nested. A wrong
 * reading of odd input can therefore lose text, but cannot let markup through. Pure, linear in the length of the input, and its output put in again comes out unchanged.
 *
 *   tags         p, h2, h3, h4, ul, ol, li, strong, em, a[href], table, thead, tbody, tr, th, td, br, img[src, alt, width, height]
 *   href         https, http, mailto, tel and site-relative paths. `//host` is another host and is written as https://host. An http(s) link gets rel="noopener".
 *   src          https and site-relative paths
 *   dropped      with their content: script, style, iframe, svg, math and the others in RAW_TEXT and DROPPED_CONTAINERS. Any other tag loses only itself (a block element leaves a line break).
 *   shortcodes   `[name ...]` of the storefront is removed (its enclosed content stays) unless the name is in SHORTCODE_ALLOWLIST. `findShortcodes` names what is removed. A bracket text is read
 *                as a shortcode only where it is a closing one, its name holds `_` or `-`, it has an `attribute=`, or it is one of the storefront's own names: "[1]" and "[mm]" are text.
 */

/** `gswpts_table` (a table from a sheet) stays as text until the BOM tables replace it. */
export const SHORTCODE_ALLOWLIST: readonly string[] = ['gswpts_table']
const CORE_SHORTCODES: ReadonlySet<string> = new Set(['audio', 'caption', 'embed', 'gallery', 'playlist', 'video'])

/** Their content is not markup, so nothing in it is read: the element ends at its own end tag only. */
const RAW_TEXT: ReadonlySet<string> = new Set(['iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'script', 'style', 'textarea', 'title', 'xmp'])
const DROPPED_CONTAINERS: ReadonlySet<string> = new Set(['applet', 'audio', 'canvas', 'math', 'object', 'select', 'svg', 'template', 'video'])
/** Dropped tags that separate text: without a break "<div>a</div><div>b</div>" would read "ab". */
const BLOCKS: ReadonlySet<string> = new Set(['address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'pre', 'section', 'summary'])

type Context = 'flow' | 'phrasing' | 'list' | 'table' | 'section' | 'row'
/** What each element may hold. */
const CONTEXT: Readonly<Record<string, Context>> = {
  li: 'flow', td: 'flow', th: 'flow',
  p: 'phrasing', h2: 'phrasing', h3: 'phrasing', h4: 'phrasing', strong: 'phrasing', em: 'phrasing', a: 'phrasing',
  ul: 'list', ol: 'list', table: 'table', thead: 'section', tbody: 'section', tr: 'row',
}
/** The elements a text or an inline element needs around it, by where it turns up. */
const WRAPPERS: Readonly<Record<Context, readonly string[]>> = { flow: [], phrasing: [], list: ['li'], table: ['tbody', 'tr', 'td'], section: ['tr', 'td'], row: ['td'] }
const INLINE: ReadonlySet<string> = new Set(['a', 'br', 'em', 'img', 'strong'])
const ALLOWED: ReadonlySet<string> = new Set([...Object.keys(CONTEXT), 'br', 'img'])
const VOID: ReadonlySet<string> = new Set(['br', 'img'])
/** A Map, as ENTITIES is: a tag or a reference may be called `constructor`. */
const ATTRIBUTES: ReadonlyMap<string, readonly string[]> = new Map([['a', ['href']], ['img', ['src', 'alt', 'width', 'height']]])
/** The depth at which opening stops (the content is kept). It bounds every search of the stack. */
const MAX_DEPTH = 50
/** How many wrappers an element may still need inside it; kept free so that text always has a valid place. */
const ROOM: Readonly<Record<string, number>> = { table: 3, thead: 2, tbody: 2, tr: 1, ul: 1, ol: 1 }

const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  // wms-connector-boundary-ok: 2026-12-28: the HTML entity table, spells no connector id
  ...LATIN1.split(' ').map((name, index): [string, string] => [name, String.fromCodePoint(160 + index)]),
  ['OElig', 'Œ'], ['oelig', 'œ'], ['Scaron', 'Š'], ['scaron', 'š'], ['Yuml', 'Ÿ'], ['ensp', '\u2002'], ['emsp', '\u2003'], ['thinsp', '\u2009'],
  ['ndash', '–'], ['mdash', '—'], ['lsquo', '‘'], ['rsquo', '’'], ['sbquo', '‚'], ['ldquo', '“'], ['rdquo', '”'], ['bdquo', '„'], ['dagger', '†'], ['Dagger', '‡'],
  ['bull', '•'], ['hellip', '…'], ['permil', '‰'], ['prime', '′'], ['Prime', '″'], ['lsaquo', '‹'], ['rsaquo', '›'], ['euro', '€'], ['trade', '™'],
  ['larr', '←'], ['uarr', '↑'], ['rarr', '→'], ['darr', '↓'], ['harr', '↔'], ['minus', '−'], ['le', '≤'], ['ge', '≥'], ['ne', '≠'], ['asymp', '≈'], ['infin', '∞'],
  ['Delta', 'Δ'], ['Omega', 'Ω'], ['alpha', 'α'], ['beta', 'β'], ['gamma', 'γ'], ['delta', 'δ'], ['mu', 'μ'], ['pi', 'π'], ['omega', 'ω'],
])
/** What a numeric reference between 128 and 159 means on the web (Windows-1252), as browsers read it. */
const C1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'

function decodeEntities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]+;?|#[0-9]+;?|[a-zA-Z][a-zA-Z0-9]{0,31};)/g, (whole, body: string) => {
    if (body[0] !== '#') return ENTITIES.get(body.slice(0, -1)) ?? whole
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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '"' ? '&quot;' : '&#39;'))
}

/** The URL to write, or null. What is checked is exactly what is written. */
function safeUrl(raw: string, kind: 'href' | 'src'): { url: string; otherHost: boolean } | null {
  const url = decodeEntities(raw)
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

/** The opening tag to write, or null where the element is nothing without what it lacks. */
function openingTag(name: string, attributes: ReadonlyMap<string, string>): string | null {
  if (name === 'a') {
    const href = safeUrl(attributes.get('href') ?? '', 'href')
    return href ? `<a href="${escapeHtml(href.url)}"${href.otherHost ? ' rel="noopener"' : ''}>` : null
  }
  if (name === 'img') {
    const src = safeUrl(attributes.get('src') ?? '', 'src')
    if (!src) return null
    let tag = `<img src="${escapeHtml(src.url)}"`
    const alt = attributes.get('alt')
    if (alt !== undefined) tag += ` alt="${escapeHtml(decodeEntities(alt).replace(CONTROLS, '').replace(LONE_SURROGATE, ''))}"`
    for (const size of ['width', 'height']) {
      const value = attributes.get(size)
      if (value !== undefined && /^[0-9]{1,5}$/.test(value)) tag += ` ${size}="${value}"`
    }
    return `${tag}>`
  }
  return `<${name}>`
}

/** Writes the text that has been gathered between two tags, without the shortcodes. One pass: a removal can complete the brackets around it, and those are then judged by their own `]`. */
function stripShortcodes(text: string, found: Set<string>): string {
  if (!text.includes(']')) return text
  const parts: string[] = []
  /** The brackets still in the output, in order: where each is and whether it opens. */
  const brackets: { part: number; open: boolean }[] = []
  for (const piece of text.split(/([[\]])/)) {
    if (piece === '[') brackets.push({ part: parts.length, open: true })
    parts.push(piece)
    if (piece !== ']') continue
    const last = brackets[brackets.length - 1]
    if (last?.open) {
      // wms-connector-boundary-ok: 2026-12-28: pieces of a description being sanitised, spells no connector id
      const match = /^\[(\/?)([a-z][a-z0-9_-]*)((?:\s[^[\]]*)?)\/?\]$/.exec(parts.slice(last.part).join(''))
      if (match) {
        const [, closing, name, args] = match
        const isShortcode = closing !== '' || /[_-]/.test(name) || /\s[a-zA-Z_-]+=/.test(args) || CORE_SHORTCODES.has(name)
        if (isShortcode && !SHORTCODE_ALLOWLIST.includes(name)) {
          found.add(name)
          parts.length = last.part
          brackets.pop()
          continue
        }
      }
    }
    brackets.push({ part: parts.length - 1, open: false })
  }
  // wms-connector-boundary-ok: 2026-12-28: pieces of a description being sanitised, spells no connector id
  return parts.join('')
}

class Writer {
  private readonly out: string[] = []
  private readonly stack: string[] = []
  private text: string[] = []
  readonly shortcodes = new Set<string>()

  private flush(): void {
    if (this.text.length === 0) return
    // wms-connector-boundary-ok: 2026-12-28: pieces of a description being sanitised, spells no connector id
    this.out.push(escapeHtml(stripShortcodes(this.text.join('').replace(LONE_SURROGATE, ''), this.shortcodes)))
    this.text = []
  }

  private context(): Context {
    const top = this.stack[this.stack.length - 1]
    return top === undefined ? 'flow' : CONTEXT[top]
  }

  private push(name: string, tag = `<${name}>`): void {
    this.flush()
    this.out.push(tag)
    if (!VOID.has(name)) this.stack.push(name)
  }

  private popTo(length: number): void {
    if (this.stack.length <= length) return
    this.flush()
    while (this.stack.length > length) this.out.push(`</${this.stack.pop()}>`)
  }

  private closeInline(): void {
    while (this.context() === 'phrasing') this.popTo(this.stack.length - 1)
  }

  addText(value: string): void {
    const clean = value.replace(CONTROLS, '')
    if (clean === '') return
    if (/[^\t\n\f\r ]/.test(clean)) for (const wrapper of WRAPPERS[this.context()]) this.push(wrapper)
    this.text.push(clean)
  }

  open(name: string, attributes: ReadonlyMap<string, string>): void {
    if (!ALLOWED.has(name)) {
      if (BLOCKS.has(name)) this.addText('\n')
      return
    }
    const tag = openingTag(name, attributes)
    if (tag === null) return
    let wrappers: readonly string[] | null = null
    if (name === 'a') {
      const open = this.stack.lastIndexOf('a')
      if (open !== -1) this.popTo(open)
    } else if (name === 'li') {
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
    } else if (!INLINE.has(name)) {
      this.closeInline()
    }
    wrappers ??= WRAPPERS[this.context()]
    if (this.stack.length + wrappers.length + 1 + (ROOM[name] ?? 0) > MAX_DEPTH) return
    for (const wrapper of wrappers) this.push(wrapper)
    this.push(name, tag)
  }

  close(name: string): void {
    if (!ALLOWED.has(name) || VOID.has(name)) {
      if (BLOCKS.has(name)) this.addText('\n')
      return
    }
    // An end tag closes nothing outside the table it is in (or, for an ordinary element, outside its cell).
    const tablePart = ['thead', 'tbody', 'tr', 'td', 'th'].includes(name)
    for (let index = this.stack.length - 1; index >= 0; index--) {
      if (this.stack[index] === name) {
        this.popTo(index)
        return
      }
      if (this.stack[index] === 'table' || (!tablePart && name !== 'table' && (this.stack[index] === 'td' || this.stack[index] === 'th'))) return
    }
  }

  end(): string {
    this.popTo(0)
    this.flush()
    // wms-connector-boundary-ok: 2026-12-28: the sanitised description, spells no connector id
    return this.out.join('')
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

function write(html: string): Writer {
  const input = html.replaceAll('\u0000', '')
  const writer = new Writer()
  /** Open dropped containers by name: while there is one, nothing is written. */
  const dropped = new Map<string, number>()
  let inside = 0
  let i = 0
  const emit = (text: string): void => {
    if (inside === 0 && text !== '') writer.addText(decodeEntities(text))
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
      i = textFrom = skipRawText(input, i, name)
    } else if (DROPPED_CONTAINERS.has(name)) {
      if (tag.selfClosing && (name === 'svg' || name === 'math')) continue
      dropped.set(name, count + 1)
      inside++
    } else if (inside === 0) writer.open(name, tag.attributes)
  }
  emit(input.slice(textFrom))
  return writer
}

/** The description as it may be stored and shown. */
export function sanitiseDescriptionHtml(html: string): string {
  return write(html).end()
}

/** The shortcodes `sanitiseDescriptionHtml` removes from this text, by name, each once. The import lists them. */
export function findShortcodes(html: string): string[] {
  const writer = write(html)
  writer.end()
  return [...writer.shortcodes].sort()
}
