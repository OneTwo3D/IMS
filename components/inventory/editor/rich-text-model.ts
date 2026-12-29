import { SHORTCODE_ALLOWLIST, findShortcodes, sanitiseDescriptionHtml } from '@/lib/domain/product-master/copy/sanitise'

/**
 * WHAT THE FORMATTED-TEXT FIELD DOES WITH A DESCRIPTION, without a browser. The server's sanitiser (copy/sanitise.ts) decides what may be stored; this only says which parts of a stored text
 * the field can edit, and writes what the browser holds back in the sanitiser's form.
 *
 * A stored text is a row of segments that joined give the text back unchanged: `text` segments are edited, `locked` ones (tables, pictures, preformatted text, quotes, lines and kept
 * shortcodes) are shown as blocks that cannot be edited there, stand outside the editable areas and are never written. They are changed in the source view only. There is a `text` segment,
 * possibly empty, before, between and after the locked ones, so that something can be written anywhere.
 */
export type Segment = { kind: 'text' | 'locked'; html: string }

/** Elements the field has no commands for and could damage: a block that is or holds one is kept as it is. */
const LOCKED_TAGS: ReadonlySet<string> = new Set(['table', 'img', 'pre', 'blockquote', 'hr'])
const BLOCK_TAGS: ReadonlySet<string> = new Set(['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'table', 'pre', 'blockquote', 'hr'])
const VOID_TAGS: ReadonlySet<string> = new Set(['br', 'hr', 'img'])
const SHORTCODE = new RegExp(`\\[/?(?:${SHORTCODE_ALLOWLIST.join('|')})(?![A-Za-z0-9_-])[^\\]]*\\]`, 'g')

/** The sanitiser writes every `<` of a text or an attribute escaped, so in its output a `<` always starts a tag. */
const TAG = /<(\/?)([a-z][a-z0-9]*)(?:"[^"]*"|[^">])*>/g

const holdsShortcode = (html: string) => {
  SHORTCODE.lastIndex = 0
  return SHORTCODE.test(html.replace(TAG, ''))
}
const holdsLocked = (html: string) => [...html.matchAll(TAG)].some((match) => LOCKED_TAGS.has(match[2]))

type Node = { kind: 'block' | 'inline' | 'text'; name: string; html: string }

/** The top-level elements and texts of sanitised markup, in order. */
function topNodes(html: string): Node[] {
  const nodes: Node[] = []
  let depth = 0
  let start = 0
  let name = ''
  let textFrom = 0
  const push = (node: Node) => { if (node.html !== '') nodes.push(node) }
  for (const match of html.matchAll(TAG)) {
    const [whole, closing, tag] = match
    const at = match.index
    if (depth === 0) {
      push({ kind: 'text', name: '', html: html.slice(textFrom, at) })
      if (VOID_TAGS.has(tag)) {
        push({ kind: BLOCK_TAGS.has(tag) ? 'block' : 'inline', name: tag, html: whole })
        textFrom = at + whole.length
        continue
      }
      start = at
      name = tag
      depth = 1
      continue
    }
    if (VOID_TAGS.has(tag)) continue
    depth += closing ? -1 : 1
    if (depth === 0) {
      textFrom = at + whole.length
      push({ kind: BLOCK_TAGS.has(name) ? 'block' : 'inline', name, html: html.slice(start, textFrom) })
    }
  }
  push({ kind: 'text', name: '', html: html.slice(depth === 0 ? textFrom : start) })
  return nodes
}

/** The parts of a run of texts and inline elements (what stands between two blocks). */
function runParts(run: readonly Node[]): Segment[] {
  const whole = run.map((node) => node.html).join('') // wms-connector-boundary-ok: 2026-12-29: joins the pieces of a product's own HTML, spells no connector id.
  const parts: Segment[] = []
  let found = 0
  for (const node of run) {
    if (node.kind === 'text') {
      let from = 0
      for (const match of node.html.matchAll(SHORTCODE)) {
        parts.push({ kind: 'text', html: node.html.slice(from, match.index) }, { kind: 'locked', html: match[0] })
        from = match.index + match[0].length
        found += 1
      }
      parts.push({ kind: 'text', html: node.html.slice(from) })
    } else if (node.name === 'img' || holdsLocked(node.html) || holdsShortcode(node.html)) {
      found += 1
      parts.push({ kind: 'locked', html: node.html })
    } else parts.push({ kind: 'text', html: node.html })
  }
  // A shortcode whose brackets are in different pieces: the whole run is kept.
  return found === 0 && holdsShortcode(whole) ? [{ kind: 'locked', html: whole }] : parts
}

export function splitRichText(value: string): Segment[] {
  const html = sanitiseDescriptionHtml(value)
  const parts: Segment[] = []
  let run: Node[] = []
  const flush = () => {
    if (run.length > 0) parts.push(...runParts(run))
    run = []
  }
  for (const node of topNodes(html)) {
    if (node.kind !== 'block') {
      run.push(node)
      continue
    }
    flush()
    parts.push({ kind: LOCKED_TAGS.has(node.name) || holdsLocked(node.html) || holdsShortcode(node.html) ? 'locked' : 'text', html: node.html })
  }
  flush()
  const segments: Segment[] = [{ kind: 'text', html: '' }]
  for (const part of parts) {
    const last = segments[segments.length - 1]
    if (part.kind === 'text') {
      if (last.kind === 'text') last.html += part.html
      else segments.push({ ...part })
    } else {
      if (last.kind === 'locked') segments.push({ kind: 'text', html: '' })
      segments.push(part)
    }
  }
  if (segments[segments.length - 1].kind === 'locked') segments.push({ kind: 'text', html: '' })
  return segments
}

export const joinSegments = (segments: readonly Segment[]): string => segments.map((segment) => segment.html).join('') // wms-connector-boundary-ok: 2026-12-29: joins the pieces of a product's own HTML, spells no connector id.

// `\s` already takes a no-break space: naming it again made a run of them take exponential time.
const EMPTY_PARAGRAPHS = /^(?:\s|<p>(?:\s|<br>|&nbsp;)*<\/p>)*$/
const EMPTY_HEADINGS = /<(h[2-4])>(?:\s|<br>|&nbsp;)*<\/\1>/g
/** A browser makes a list inside the paragraph the cursor is in, which no document may hold. */
const LIST_IN_PARAGRAPH = /<p>(<([uo])l>(?:(?!<\/?p>)[\s\S])*<\/\2l>)<\/p>/g
/** A browser writes `div` where it starts a new line: a paragraph. */
const asParagraphs = (html: string) => html.replace(/<(\/?)div(?=[\s/>])/gi, '<$1p')

/** What an editable area holds, as it is to be stored. */
export function editedHtml(browserHtml: string): string {
  const html = sanitiseDescriptionHtml(asParagraphs(browserHtml)).replace(/<p><\/p>/g, '').replace(EMPTY_HEADINGS, '').replace(LIST_IN_PARAGRAPH, '$1')
  return EMPTY_PARAGRAPHS.test(html) ? '' : html
}

/** Google Docs wraps what it copies in a `b` that says it is not bold. The wrapper goes, its contents stay. */
function withoutPlainBold(html: string): string {
  const plain: boolean[] = []
  return html.replace(/<(\/?)b(?=[\s/>])[^>]*>/gi, (tag, closing: string) => {
    if (closing) return plain.pop() ? '' : tag
    const not = /font-weight\s*:\s*(?:normal|400)/i.test(tag)
    plain.push(not)
    return not ? '' : tag
  })
}

/** Elements the sanitiser keeps or turns into one that it keeps; `div` is made a paragraph by the field. */
const KEPT: ReadonlySet<string> = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'hr', 'br', 'strong', 'b', 'em', 'i', 'code', 'sup', 'sub', 'del', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img',
  'div', 'caption', 'figcaption', 'figure',
])
const CALLED: Record<string, string> = { u: 'underline', s: 'strikethrough', strike: 'strikethrough' }

/** Elements the browser makes by itself while somebody types (joining two paragraphs): naming them would tell a person of something they never did. */
const BROWSERS_OWN: ReadonlySet<string> = new Set(['span', 'font'])

/**
 * What a text holds that saving drops, by name: formatting and elements without a place here, and shortcodes that are removed. `source`: the text is read as HTML, where also the elements the
 * browser makes by itself are what somebody wrote.
 */
export function notKept(html: string, { source = false }: { source?: boolean } = {}): string[] {
  const names = new Set<string>()
  for (const match of html.matchAll(/<([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/g)) {
    const tag = match[1]!.toLowerCase()
    if (!KEPT.has(tag) && (source || !BROWSERS_OWN.has(tag))) names.add(CALLED[tag] ?? tag)
  }
  for (const shortcode of findShortcodes(html).removed) names.add(`the shortcode [${shortcode}]`)
  return [...names]
}

/** What may be pasted: the elements the field has commands for. Anything else loses its tags and keeps its text; a picture is left out. */
const PASTE_TAGS: ReadonlySet<string> = new Set(['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'br'])

export function pastedHtml(html: string, text: string): string {
  if (!html.trim()) {
    const escaped = text.replace(/\r\n?/g, '\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const paragraphs = escaped.split(/\n{2,}/).filter((part) => part.trim())
    const lines = (part: string) => part.replace(/\n/g, '<br>')
    return paragraphs.length === 1 ? lines(paragraphs[0]) : paragraphs.map((part) => `<p>${lines(part)}</p>`).join('') // wms-connector-boundary-ok: 2026-12-29: joins the pieces of a product's own HTML, spells no connector id.
  }
  return sanitiseDescriptionHtml(asParagraphs(withoutPlainBold(html))).replace(TAG, (tag, closing: string, name: string) => {
    if (PASTE_TAGS.has(name)) return tag
    // Cells and rows would else run into one another.
    return closing && (name === 'td' || name === 'th') ? ' ' : closing && (name === 'tr' || name === 'pre' || name === 'blockquote') ? '<br>' : ''
  })
}

const KINDS: Record<string, string> = { table: 'Table', img: 'Picture', pre: 'Preformatted text', blockquote: 'Quote', hr: 'Line' }

/** What a locked block is called, and a few words of it. */
export function lockedBlock(html: string): { label: string; excerpt: string } {
  SHORTCODE.lastIndex = 0
  const shortcode = SHORTCODE.exec(html.replace(TAG, ''))?.[0]
  const tag = [...html.matchAll(TAG)].map((match) => match[2]).find((name) => LOCKED_TAGS.has(name))
  const label = tag ? KINDS[tag] : shortcode ? 'Shortcode' : 'Block'
  const text = (shortcode && !tag ? shortcode : html.replace(TAG, ' ')).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
  const picture = /<img src="([^"]*)"/.exec(html)?.[1]
  const excerpt = text || picture || ''
  return { label, excerpt: excerpt.length > 120 ? `${excerpt.slice(0, 117)}...` : excerpt }
}
