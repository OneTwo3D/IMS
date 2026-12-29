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

/** A table as "Insert table" writes it: two columns, a row of headings and a row of cells. */
export const NEW_TABLE = '<table><tbody><tr><th></th><th></th></tr><tr><td></td><td></td></tr></tbody></table>'

export type TableCell = { tag: 'td' | 'th'; html: string; colSpan: number; rowSpan: number; editable: boolean; start: number; from: number; to: number; end: number }
export type TableRow = { start: number; end: number; cells: TableCell[] }
/** `regular`: every row has the same cells and none are joined, so that a row or a column can be added and taken away. */
export type Table = { rows: TableRow[]; regular: boolean }

/**
 * Where the rows and cells of a kept table are in its own text, or null where the block is not one table. Every change below splices that text, so what is not touched stays byte for byte.
 * A table inside a cell is that cell's content.
 */
export function parseTable(html: string): Table | null {
  if (!/^<table>[\s\S]*<\/table>\s*$/.test(html)) return null
  const rows: TableRow[] = []
  let depth = 0
  let row: TableRow | null = null
  let cell: Omit<TableCell, 'to' | 'end' | 'html' | 'editable'> | null = null
  for (const match of html.matchAll(TAG)) {
    const [whole, closing, tag] = match
    const at = match.index
    if (tag === 'table') depth += closing ? -1 : 1
    if (depth !== 1) continue
    if (tag === 'tr') {
      if (!closing) row = { start: at, end: at, cells: [] }
      else if (row) {
        rows.push({ ...row, end: at + whole.length })
        row = null
      }
    } else if ((tag === 'td' || tag === 'th') && row) {
      const span = (name: string) => Number(new RegExp(`\\s${name}="(\\d+)"`).exec(whole)?.[1] ?? 1)
      if (!closing) cell = { tag, start: at, from: at + whole.length, colSpan: span('colspan'), rowSpan: span('rowspan') }
      else if (cell) {
        const inner = html.slice(cell.from, at)
        row.cells.push({ ...cell, to: at, end: at + whole.length, html: inner, editable: !holdsLocked(inner) && !holdsShortcode(inner) })
        cell = null
      }
    }
  }
  if (rows.length === 0) return null
  // A row without a cell has no column to act on: such a table is changed in the source view.
  const regular = rows[0]!.cells.length > 0 && rows.every((each) => each.cells.length === rows[0]!.cells.length && each.cells.every((one) => one.colSpan === 1 && one.rowSpan === 1))
  return { rows, regular }
}

const splice = (html: string, from: number, to: number, put: string) => html.slice(0, from) + put + html.slice(to)
const empty = (tag: TableCell['tag']) => `<${tag}></${tag}>`

export function withCell(html: string, row: number, column: number, inner: string): string {
  const cell = parseTable(html)!.rows[row]!.cells[column]!
  return splice(html, cell.from, cell.to, inner)
}

/** Whether a cell holds something that would be lost with it: text, or anything that is more than an empty paragraph, a break or bare formatting. */
export function holdsSomething(html: string): boolean {
  return /<(img|table|hr|ul|ol)\b/i.test(html) || html.replace(TAG, '').replace(/&nbsp;/g, ' ').trim() !== ''
}

/** A row of empty cells under row `row`: under the last row of the headings, the first of the body. */
export function withRow(html: string, row: number): string {
  const at = parseTable(html)!.rows[row]!
  const added = `<tr>${at.cells.map(() => empty('td')).join('')}</tr>` // wms-connector-boundary-ok: 2026-12-29: joins empty table cells, spells no connector id.
  const headEnd = /^\s*<\/thead>/.exec(html.slice(at.end))?.[0]
  if (!headEnd) return splice(html, at.end, at.end, added)
  const under = at.end + headEnd.length
  const body = /^\s*<tbody[^>]*>/.exec(html.slice(under))?.[0]
  return body ? splice(html, under + body.length, under + body.length, added) : splice(html, under, under, `<tbody>${added}</tbody>`)
}

/** Without row `row`; nothing where it was the last. */
export function withoutRow(html: string, row: number): string {
  const { rows } = parseTable(html)!
  if (rows.length === 1) return ''
  return splice(html, rows[row]!.start, rows[row]!.end, '').replace(/<(thead|tbody)>\s*<\/\1>/g, '')
}

/** An empty cell right of column `column` in every row, a heading where its neighbour is one. */
export function withColumn(html: string, column: number): string {
  return parseTable(html)!.rows.reduceRight((next, row) => splice(next, row.cells[column]!.end, row.cells[column]!.end, empty(row.cells[column]!.tag)), html)
}

export function withoutColumn(html: string, column: number): string {
  const { rows } = parseTable(html)!
  if (rows[0]!.cells.length === 1) return ''
  return rows.reduceRight((next, row) => splice(next, row.cells[column]!.start, row.cells[column]!.end, ''), html)
}

/** A picture as a paragraph of its own, written as the server's cleaning writes it. */
export function pictureHtml({ src, alt }: { src: string; alt: string }): string {
  const value = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return sanitiseDescriptionHtml(`<p><img src="${value(src)}" alt="${value(alt)}"></p>`).trim()
}

const BLOCK_NAMES = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'DIV', 'BLOCKQUOTE', 'PRE', 'HR', 'TABLE', 'FIGURE'])

/**
 * Where an area is cut for a block to go in, given the names of its top nodes and the one the cursor is in: after that block, or, where the cursor is in text that no paragraph holds, after the
 * whole run of it, so that a sentence is never cut in two.
 */
export function endOfRun(names: readonly string[], index: number): number {
  let end = index + 1
  if (!BLOCK_NAMES.has(names[index]!.toUpperCase())) while (end < names.length && !BLOCK_NAMES.has(names[end]!.toUpperCase())) end++
  return end
}

/** Where the cursor stood: the segment, and what of it is before and after the block the cursor was in. */
export type InsertPoint = { segment: number; before: string; after: string }

/** The text with a block put in at `point`, or at its end where there is none. */
export function insertBlock(segments: readonly Segment[], point: InsertPoint | null, block: string): string {
  if (!point) return joinSegments(segments) + block
  return joinSegments(segments.map((segment, at) => (at === point.segment ? { ...segment, html: point.before + block + point.after } : segment)))
}
