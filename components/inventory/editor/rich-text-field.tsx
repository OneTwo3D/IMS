'use client'

import { useEffect, useRef, useState, type ClipboardEvent, type ComponentProps, type KeyboardEvent } from 'react'
import { Bold, ChevronDown, Code, ImagePlus, Italic, Link, List, ListOrdered, Table2, Undo2, Unlink } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { safePublicAddress } from '@/lib/domain/product-master/copy/sanitise'

import {
  editedHtml, endOfRun, holdsSomething, insertBlock, joinSegments, lockedBlock, NEW_TABLE, notKept, parseTable, pastedHtml, pictureHtml, splitRichText, withCell, withColumn, withoutColumn, withoutRow, withRow,
  type InsertPoint, type Segment, type Table,
} from './rich-text-model'

/** A picture of the product that a text may hold. `src`: its public https address, null where there is none. `alt`: the stored alt text of the open language. */
export type TextPicture = { id: string; name: string; alt: string; thumb: string; src: string | null }

/**
 * Where to put the focus once a changed text is drawn: a cell of the table that is `table`th in the text, or an area between the blocks, with the cursor after its first `after` top nodes.
 */
type CellFocus = { table: number; row: number; column: number } | { segment: number; after?: number }

/** The paragraph styles of the box over the field, and its buttons in their order. The button without a command opens the link form. */
const BLOCKS = [['p', 'Paragraph'], ['h2', 'Heading 2'], ['h3', 'Heading 3'], ['h4', 'Heading 4']] as const
const COMMANDS: { name: string; icon: typeof Bold; command?: string }[] = [
  { name: 'Bold', icon: Bold, command: 'bold' },
  { name: 'Italic', icon: Italic, command: 'italic' },
  { name: 'Link', icon: Link },
  { name: 'Remove link', icon: Unlink, command: 'unlink' },
  { name: 'Bulleted list', icon: List, command: 'insertUnorderedList' },
  { name: 'Numbered list', icon: ListOrdered, command: 'insertOrderedList' },
  { name: 'Undo', icon: Undo2, command: 'undo' },
]

/** A button of the toolbar: an icon, its name for whoever cannot see it, and the name shown on hover and focus. */
function Tool({ name, icon: Icon, ...props }: { name: string; icon: typeof Bold } & ComponentProps<typeof Button>) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label={name} {...props}><Icon aria-hidden="true" /></Button>} />
      <TooltipContent>{name}</TooltipContent>
    </Tooltip>
  )
}

/**
 * THE FORMATTED-TEXT FIELD (R280): a small field of our own on `contentEditable`, with a fixed set of commands. What it takes and gives is `value` and `onChange`, so that a library can
 * take its place. It calls `onChange` only when somebody types or gives a command: opening a text changes nothing. What may be stored is decided by the server's sanitiser.
 *
 * Tables, pictures and kept shortcodes stand between the editable areas as blocks of their own (rich-text-model.ts), where no selection can reach them. With `tables`, a table is edited in its
 * cells, and rows and columns are added and taken away; with `pictures`, one of the product's pictures can be put in.
 */
export function RichTextField({ label, value, onChange, disabled = false, id, tables = false, pictures, language = 'English' }: {
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  id?: string
  tables?: boolean
  pictures?: readonly TextPicture[]
  /** The language of the text, for what is said about alt texts. */
  language?: string
}) {
  /** The paragraph style where the cursor is, shown by the box of the toolbar. */
  const [block, setBlock] = useState('p')
  const [state, setState] = useState(() => ({ value, generation: 0, segments: splitRichText(value) }))
  if (value !== state.value) setState({ value, generation: state.generation + 1, segments: splitRichText(value) })
  const [source, setSource] = useState(false)
  const [linking, setLinking] = useState(false)
  const [address, setAddress] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  /** Formatting and elements typed or pasted that saving drops. */
  const [dropped, setDropped] = useState<string[]>([])
  /** The area last typed in, and where its cursor was: a command from a button works there. */
  const area = useRef<HTMLElement | null>(null)
  const range = useRef<Range | null>(null)
  const linkAddress = useRef<HTMLInputElement>(null)
  useEffect(() => { if (linking) linkAddress.current?.focus() }, [linking])
  /** A style chosen in the menu, applied once the menu has closed. */
  const chosenStyle = useRef<string | null>(null)
  const [picking, setPicking] = useState<{ point: InsertPoint | null } | null>(null)
  const [said, setSaid] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const goTo = useRef<CellFocus | null>(null)
  useEffect(() => {
    const to = goTo.current
    if (!to) return
    goTo.current = null
    const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector)
    if ('segment' in to) {
      const element = find(`[data-segment="${to.segment}"]:not([data-cell])`)
      element?.focus()
      if (element && to.after !== undefined) window.getSelection()?.collapse(element, Math.min(to.after, element.childNodes.length))
      return
    }
    // A cell that is not typed in (it holds a picture) has no field: one beside it, else another of the table.
    ;(find(`[data-cell="${to.table}-${to.row}-${to.column}"]`) ?? find(`[data-cell^="${to.table}-${to.row}-"]`) ?? find(`[data-cell^="${to.table}-"]`) ?? find('[data-segment]'))?.focus()
  }, [state.generation])

  /** A change of the blocks themselves: the text is read anew and every area drawn again. */
  function replace(next: string, focus: CellFocus) {
    goTo.current = focus
    area.current = null
    range.current = null
    setState({ value: next, generation: state.generation + 1, segments: splitRichText(next) })
    onChange(next)
  }
  const withSegment = (index: number, html: string) => joinSegments(state.segments.map((segment, at) => (at === index ? { ...segment, html } : segment)))

  /** Where the cursor is, as a place between two blocks: after the block it is in. Null: it is nowhere in this text. */
  function insertPoint(): InsertPoint | null {
    remember()
    const element = area.current
    const at = range.current?.startContainer
    if (!element?.isConnected) return null
    const segment = Number(element.dataset.segment)
    const whole = state.segments[segment]
    if (!whole) return null
    if (element.dataset.cell !== undefined) return { segment, before: whole.html, after: '' }
    let block: globalThis.Node | null = at && element.contains(at) && at !== element ? at : null
    while (block && block.parentNode !== element) block = block.parentNode
    if (!block) return null
    const holder = document.createElement('div')
    const children = [...element.childNodes]
    const cut = endOfRun(children.map((node) => node.nodeName), children.indexOf(block as ChildNode))
    const html = (nodes: ChildNode[]) => {
      holder.replaceChildren(...nodes.map((node) => node.cloneNode(true)))
      return editedHtml(holder.innerHTML)
    }
    return { segment, before: html(children.slice(0, cut)), after: html(children.slice(cut)) }
  }

  /** Puts a block in; the area after it. */
  function put(point: InsertPoint | null, block: string): { next: string; after: number } {
    const before = point ? joinSegments(state.segments.slice(0, point.segment)) + point.before : joinSegments(state.segments)
    return { next: insertBlock(state.segments, point, block), after: splitRichText(before + block).length - 1 }
  }

  /** Takes the block at `index` out; the cursor goes to the end of what stood before it. */
  function takeOut(index: number) {
    const holder = document.createElement('template')
    holder.innerHTML = state.segments[index - 1]?.html ?? ''
    replace(withSegment(index, ''), { segment: Math.max(0, index - 1), after: holder.content.childNodes.length })
  }

  const tableCount = (html: string) => (html.match(/^<table>/) ? 1 : 0)
  function insertTable() {
    const point = insertPoint()
    const before = state.segments.slice(0, point ? point.segment + 1 : state.segments.length)
    setSaid('Table added: 2 rows, 2 columns.')
    replace(insertBlock(state.segments, point, NEW_TABLE), { table: before.reduce((count, each) => count + tableCount(each.html), 0), row: 0, column: 0 })
  }
  function emit(segments: Segment[]) {
    const next = joinSegments(segments)
    setState({ value: next, generation: state.generation, segments })
    onChange(next)
  }

  function input(index: number, element: HTMLElement) {
    setDropped(notKept(element.innerHTML))
    const html = editedHtml(element.innerHTML)
    emit(state.segments.map((segment, at) => (at === index ? { ...segment, html } : segment)))
  }

  function remember() {
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0 && area.current?.contains(selection.anchorNode)) {
      range.current = selection.getRangeAt(0).cloneRange()
      const at = String(document.queryCommandValue('formatBlock') || 'p').toLowerCase()
      setBlock(BLOCKS.some(([tag]) => tag === at) ? at : 'p')
    }
  }

  function restore(): boolean {
    if (!area.current?.isConnected) return false
    const selection = window.getSelection()
    // A button of the toolbar keeps the focus where it was: the selection in the text is the one the person sees. The remembered one is for coming back from elsewhere (the link form).
    const live = Boolean(selection && selection.rangeCount > 0 && area.current.contains(selection.anchorNode))
    area.current.focus()
    if (selection && !live && range.current && area.current.contains(range.current.startContainer)) {
      selection.removeAllRanges()
      selection.addRange(range.current)
    }
    return true
  }

  /** Whether the command went through. */
  function command(name: string, argument?: string): boolean {
    if (!restore()) {
      setNotice('Put the cursor in the text first.')
      return false
    }
    setNotice(null)
    // Making a list takes the cursor to the start of its item: it is put back where it was.
    const keep = name === 'insertUnorderedList' || name === 'insertOrderedList' ? keepCursor(area.current!) : null
    document.execCommand(name, false, argument)
    keep?.()
    remember()
    return true
  }

  function openLink() {
    remember()
    setLinking((open) => !open)
  }

  function addLink() {
    const url = safePublicAddress(address) ?? (/^(https?:\/\/|mailto:|tel:)\S+$/i.test(address.trim()) ? address.trim() : null)
    if (!url) return setNotice('A link starts with https://, mailto:, tel: or /.')
    if (!restore()) return setNotice('Put the cursor in the text first.')
    setNotice(null)
    if (window.getSelection()?.isCollapsed) {
      const escaped = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
      document.execCommand('insertHTML', false, `<a href="${escaped}">${escaped}</a>`)
    } else document.execCommand('createLink', false, url)
    setLinking(false)
    setAddress('')
  }

  function paste(event: ClipboardEvent) {
    event.preventDefault()
    const html = pastedHtml(event.clipboardData.getData('text/html'), event.clipboardData.getData('text/plain'))
    if (html) document.execCommand('insertHTML', false, html)
  }

  function keys(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      remember()
      setLinking(true)
    }
  }

  const blockName = BLOCKS.find(([tag]) => tag === block)![1]
  function focused(element: HTMLElement) {
    area.current = element
    document.execCommand('defaultParagraphSeparator', false, 'p')
    document.execCommand('styleWithCSS', false, 'false')
  }
  const noAddress = pictures && pictures.length > 0 && pictures.every((picture) => !picture.src)
  const tableSegments = state.segments.flatMap((segment, index) => (segment.kind === 'locked' && tables && parseTable(segment.html) ? [index] : []))

  return (
    <div ref={root} className="space-y-2" data-rich-text={label} id={id} tabIndex={id ? -1 : undefined}>
      <div role="group" aria-label={`Formatting of ${label}`} className="flex flex-wrap items-center gap-1 border-b pb-2">
        {/* A menu, not a select: a closed select that changes with every arrow key would format the text at each step. */}
        {/* The command waits until the menu has gone: while it is there it takes the focus back from the text. */}
        <DropdownMenu
          onOpenChange={(open) => { if (open) { remember(); chosenStyle.current = null } }}
          onOpenChangeComplete={(open) => {
            const tag = chosenStyle.current
            if (open || !tag) return
            chosenStyle.current = null
            command('formatBlock', `<${tag}>`)
          }}
        >
          <DropdownMenuTrigger render={<Button type="button" size="sm" variant="outline" className="min-w-32 justify-between" aria-label={`Paragraph style: ${blockName}`} disabled={disabled || source}>{blockName}<ChevronDown aria-hidden="true" /></Button>} />
          <DropdownMenuContent finalFocus={() => !chosenStyle.current}>
            {BLOCKS.map(([tag, name]) => <DropdownMenuItem key={tag} onClick={() => { chosenStyle.current = tag }}>{name}</DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
        {COMMANDS.map(({ name, icon, command: commandName }) => (
          <Tool key={name} name={name} icon={icon} disabled={disabled || source} onMouseDown={(event) => event.preventDefault()} onClick={() => (commandName ? command(commandName) : openLink())} />
        ))}
        {tables ? <Tool name="Insert table" icon={Table2} disabled={disabled || source} onMouseDown={(event) => event.preventDefault()} onClick={insertTable} /> : null}
        {pictures ? <Tool name="Insert picture" icon={ImagePlus} disabled={disabled || source || !pictures.some((picture) => picture.src)} onMouseDown={(event) => event.preventDefault()} onClick={() => setPicking({ point: insertPoint() })} /> : null}
        <Tool name="Source" icon={Code} variant={source ? 'default' : 'ghost'} aria-pressed={source} onClick={() => { setSource((on) => !on); setLinking(false); setNotice(null) }} />
      </div>
      {linking && !source ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor={`link-${label}`}>Link address</Label>
            <Input id={`link-${label}`} ref={linkAddress} value={address} onChange={(event) => setAddress(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addLink() } }} />
          </div>
          <Button type="button" size="sm" onClick={addLink}>Add link</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setLinking(false)}>Cancel</Button>
        </div>
      ) : null}
      {pictures && pictures.length === 0 ? <p className="text-xs text-muted-foreground">No pictures to insert: the product has none yet.</p> : null}
      {noAddress ? <p className="text-xs text-muted-foreground">Pictures cannot be inserted: no public address for the pictures is set (https), so a text could not name them.</p> : null}
      <p aria-live="polite" role="status" className="sr-only">{said}</p>
      {notice ? <p role="status" className="text-sm text-muted-foreground">{notice}</p> : null}
      <p role="status" className="text-sm text-muted-foreground">{dropped.length > 0 ? `Not kept when saved: ${dropped.join(', ')}. The text itself stays.` : ''}</p>
      {source ? (
        <textarea
          aria-label={`${label}, source text`}
          className="min-h-48 w-full rounded-md border border-input bg-background p-3 font-mono text-sm"
          readOnly={disabled}
          value={state.value}
          onChange={(event) => {
            const next = event.target.value
            setDropped(notKept(next, { source: true }))
            setState({ value: next, generation: state.generation + 1, segments: splitRichText(next) })
            onChange(next)
          }}
        />
      ) : (
        <div className="space-y-2 rounded-md border border-input bg-background p-2">
          {state.segments.map((segment, index) => {
            const key = `${state.generation}-${index}`
            if (segment.kind === 'locked') {
              const table = tables ? parseTable(segment.html) : null
              if (!table) {
                const src = /^<p><img src="([^"]*)"[^>]*><\/p>$/.exec(segment.html)?.[1]
                const own = src === undefined ? undefined : pictures?.find((picture) => picture.src === src.replace(/&amp;/g, '&'))
                return <Locked key={key} html={segment.html} picture={own} onRemove={src !== undefined && pictures && !disabled ? () => { setSaid('Picture removed from the text.'); takeOut(index) } : undefined} />
              }
              const ordinal = tableSegments.indexOf(index)
              return (
                <TableBlock
                  key={key}
                  ordinal={ordinal}
                  segment={index}
                  html={segment.html}
                  table={table}
                  disabled={disabled}
                  onFocus={focused}
                  onBlur={remember}
                  onCursor={remember}
                  onPaste={paste}
                  onKeyDown={keys}
                  onCell={(row, column, element) => {
                    setDropped(notKept(element.innerHTML))
                    emit(state.segments.map((each, at) => (at === index ? { ...each, html: withCell(each.html, row, column, editedHtml(element.innerHTML)) } : each)))
                  }}
                  onShape={(html, row, column, what) => {
                    setSaid(what)
                    if (html) replace(withSegment(index, html), { table: ordinal, row, column })
                    else takeOut(index)
                  }}
                />
              )
            }
            const part = state.segments.length > 1 ? `, part ${index / 2 + 1}` : ''
            return (
              <Area
                key={key}
                segment={index}
                html={segment.html}
                label={`${label}${part}`}
                disabled={disabled}
                onInput={(element) => input(index, element)}
                onFocus={focused}
                onBlur={remember}
                onCursor={remember}
                onPaste={paste}
                onKeyDown={keys}
              />
            )
          })}
        </div>
      )}
      <Dialog open={picking !== null} onOpenChange={(open) => { if (!open) setPicking(null) }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Insert a picture</DialogTitle>
          </DialogHeader>
          <p className="text-sm">It goes in after the paragraph the cursor was in, or at the end, with its saved alt text in {language}.</p>
          {(pictures ?? []).some((picture) => picture.src && !picture.alt) ? <p className="text-sm">A picture marked “No alt text in {language}” goes into the text without one, and an alt text given later does not reach pictures already in a text.</p> : null}
          <ul className="grid max-h-80 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
            {(pictures ?? []).map((picture) => (
              <li key={picture.id}>
                <button
                  type="button"
                  disabled={!picture.src}
                  className="flex w-full flex-col items-center gap-1 rounded border p-1 text-xs disabled:opacity-50"
                  onClick={() => {
                    const { point } = picking!
                    setPicking(null)
                    setSaid('Picture added to the text.')
                    const { next, after } = put(point, pictureHtml({ src: picture.src!, alt: picture.alt }))
                    replace(next, { segment: after })
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={picture.thumb} alt="" width={80} height={80} className="h-20 w-20 object-contain" />
                  {/* The name of the button holds what is read on it, after what it does. */}
                  <span className="sr-only">Insert {picture.name}: </span>
                  <span className="wrap-anywhere text-muted-foreground">{picture.alt || `No alt text in ${language}`}</span>
                </button>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** A table of the text: each cell is a small field of its own, and the buttons under it act on the cell last worked in. */
function TableBlock({ ordinal, segment, html, table, disabled, onCell, onShape, ...events }: {
  ordinal: number
  segment: number
  html: string
  table: Table
  disabled: boolean
  onCell: (row: number, column: number, element: HTMLElement) => void
  /** The table with other rows or columns (nothing: without the table), where to go and what to say. */
  onShape: (html: string, row: number, column: number, said: string) => void
  onFocus: (element: HTMLElement) => void
  onBlur: () => void
  onCursor: () => void
  onPaste: (event: ClipboardEvent) => void
  onKeyDown: (event: KeyboardEvent) => void
}) {
  const [at, setAt] = useState<{ row: number; column: number } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [removing, setRemoving] = useState<'row' | 'column' | null>(null)
  // Which cells are typed in is decided when the table is drawn: a shortcode typed into a cell does not take the field away under the person's hands.
  const [editable] = useState(() => table.rows.map((each) => each.cells.map((cell) => cell.editable)))
  const row = at?.row ?? table.rows.length - 1
  const column = at?.column ?? table.rows[row]!.cells.length - 1
  const name = `Table ${ordinal + 1}`
  const shaped = (next: string, toRow: number, toColumn: number, what: string) => {
    const size = parseTable(next)
    onShape(next, toRow, toColumn, size ? `${what}: ${size.rows.length} rows, ${size.rows[0]!.cells.length} columns.` : 'Table removed from the text.')
  }
  const takeAway = (what: 'row' | 'column') => {
    if (what === 'row') shaped(withoutRow(html, row), Math.max(0, row - 1), column, 'Row removed')
    else shaped(withoutColumn(html, column), row, Math.max(0, column - 1), 'Column removed')
  }
  /** Asks first where a cell that would go holds something: nothing brings it back. */
  const remove = (what: 'row' | 'column') => {
    const going = what === 'row' ? table.rows[row]!.cells : table.rows.map((each) => each.cells[column]!)
    if (going.some((cell) => holdsSomething(cell.html))) setRemoving(what)
    else takeAway(what)
  }
  const tool = (text: string, run: () => void, off = false) => (
    <Button type="button" size="sm" variant="outline" disabled={off} aria-label={`${text}, ${name}`} onClick={run}>{text}</Button>
  )
  return (
    <div role="group" aria-label={name} className="space-y-2 rounded-md border border-dashed border-border p-2">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <tbody>
            {table.rows.map((each, r) => (
              <tr key={r}>
                {each.cells.map((cell, c) => {
                  const Cell = cell.tag
                  return (
                    <Cell key={c} colSpan={cell.colSpan} rowSpan={cell.rowSpan} className={`border p-0 text-left align-top ${cell.tag === 'th' ? 'bg-muted font-semibold' : ''}`}>
                      {editable[r]?.[c] ? (
                        <Area
                          segment={segment}
                          cell={`${ordinal}-${r}-${c}`}
                          html={cell.html}
                          label={`${name}, row ${r + 1}, column ${c + 1}`}
                          disabled={disabled}
                          {...events}
                          onFocus={(element) => { setAt({ row: r, column: c }); events.onFocus(element) }}
                          onInput={(element) => onCell(r, c, element)}
                        />
                      ) : <p className="px-2 py-1 text-muted-foreground">{lockedBlock(cell.html).label}: changed only in the source view</p>}
                    </Cell>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {disabled ? null : (
        <div className="flex flex-wrap gap-1">
          {tool('Add row', () => shaped(withRow(html, row), row + 1, column, 'Row added'), !table.regular)}
          {tool('Add column', () => shaped(withColumn(html, column), row, column + 1, 'Column added'), !table.regular)}
          {tool('Remove row', () => remove('row'), !table.regular || table.rows.length === 1)}
          {tool('Remove column', () => remove('column'), !table.regular || table.rows[0]!.cells.length === 1)}
          {tool('Delete table', () => setDeleting(true))}
        </div>
      )}
      {!disabled && !table.regular ? <p className="text-xs text-muted-foreground">This table has joined or uneven cells: rows and columns are changed in the source view.</p> : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null) }}
        title={`Remove ${removing === 'column' ? `column ${column + 1}` : `row ${row + 1}`} of ${name.toLowerCase()}?`}
        description="What its cells hold is taken out of the text. Undo does not bring it back; leaving the text unsaved does."
        confirmLabel={removing === 'column' ? 'Remove the column' : 'Remove the row'}
        destructive
        onConfirm={() => { const what = removing!; setRemoving(null); takeAway(what) }}
      />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${name.toLowerCase()}?`}
        description="The table and what its cells hold are taken out of the text. Undo does not bring it back; leaving the text unsaved does."
        confirmLabel="Delete the table"
        destructive
        onConfirm={() => { setDeleting(false); onShape('', 0, 0, 'Table removed from the text.') }}
      />
    </div>
  )
}

/** Where a point of the text is, counted in characters from the start of the area. */
function charactersBefore(root: HTMLElement, node: Node, offset: number): number {
  const before = document.createRange()
  before.selectNodeContents(root)
  before.setEnd(node, offset)
  return before.toString().length
}

/** Where the cursor or selection is, and the way to put it back after a command has rebuilt the elements around it. */
function keepCursor(root: HTMLElement): (() => void) | null {
  const selection = window.getSelection()
  if (!selection?.anchorNode || !selection.focusNode || !root.contains(selection.anchorNode)) return null
  const points = [[selection.anchorNode, selection.anchorOffset], [selection.focusNode, selection.focusOffset]] as const
  const counted = points.map(([node, offset]) => ({ node, offset, at: charactersBefore(root, node, offset), first: offset === 0 }))
  return () => {
    const found = counted.map(({ node, offset, at, first }): [Node, number] | null => {
      // The browser usually moves the very text node into the new element.
      if (node.nodeType === Node.TEXT_NODE && root.contains(node)) return [node, Math.min(offset, node.textContent!.length)]
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let left = at
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const length = text.textContent!.length
        if (left < length || (left === length && !first)) return [text, left]
        left -= length
      }
      return null
    })
    // Nothing to count by (an empty item): the browser's own cursor stays.
    if (found[0] && found[1]) window.getSelection()?.setBaseAndExtent(found[0][0], found[0][1], found[1][0], found[1][1])
  }
}

/** One editable area. Its content is set once: the browser owns it from then on, so that React never moves the cursor. */
function Area({ segment, cell, html, label, disabled, onFocus, onBlur, onCursor, onInput, onPaste, onKeyDown }: {
  /** Which segment of the text this is, or holds it. */
  segment: number
  /** Of a table's cell: which one. */
  cell?: string
  html: string
  label: string
  disabled: boolean
  onFocus: (element: HTMLElement) => void
  onBlur: () => void
  onCursor: () => void
  onInput: (element: HTMLElement) => void
  onPaste: (event: ClipboardEvent) => void
  onKeyDown: (event: KeyboardEvent) => void
}) {
  // An empty cell stays as bare as it is stored; an empty text starts with a paragraph to type in.
  const [content] = useState(() => ({ __html: html.trim() ? html : cell === undefined ? '<p><br></p>' : '' }))
  return (
    <div
      data-segment={segment}
      data-cell={cell}
      role="textbox"
      aria-multiline="true"
      aria-label={label}
      aria-readonly={disabled || undefined}
      tabIndex={0}
      contentEditable={!disabled}
      suppressContentEditableWarning
      className="min-h-9 rounded px-2 py-1 leading-relaxed focus-visible:ring-2 focus-visible:ring-ring [&_a]:underline [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:text-lg [&_h3]:font-semibold [&_h4]:font-semibold [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-6"
      onFocus={(event) => onFocus(event.currentTarget)}
      onBlur={onBlur}
      onKeyUp={onCursor}
      onMouseUp={onCursor}
      onInput={(event) => onInput(event.currentTarget)}
      onPaste={onPaste}
      onDrop={(event) => event.preventDefault()}
      onKeyDown={onKeyDown}
      dangerouslySetInnerHTML={content}
    />
  )
}

function Locked({ html, picture, onRemove }: { html: string; picture?: TextPicture; onRemove?: () => void }) {
  const { label, excerpt } = lockedBlock(html)
  const [removing, setRemoving] = useState(false)
  return (
    <div className="rounded-md border border-dashed border-border bg-muted px-3 py-2 text-sm">
      <p className="font-medium">{onRemove ? `${label} in the text` : `${label}: kept as it is, changed only in the source view`}</p>
      {/* The staff address of the same file: the editor page loads nothing from the public one. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {picture ? <img src={picture.thumb} alt={picture.alt} width={160} height={160} className="my-1 max-h-40 w-auto object-contain" /> : null}
      {excerpt ? <p className="mt-1 wrap-anywhere text-muted-foreground">{excerpt}</p> : null}
      {onRemove ? (
        <>
          <Button type="button" size="sm" variant="outline" className="mt-1" onClick={() => setRemoving(true)}>Remove picture from the text</Button>
          <ConfirmDialog open={removing} onOpenChange={setRemoving} title="Remove the picture from the text?" description="The picture stays with the product; only the text no longer shows it." confirmLabel="Remove from the text" destructive onConfirm={() => { setRemoving(false); onRemove() }} />
        </>
      ) : null}
    </div>
  )
}
