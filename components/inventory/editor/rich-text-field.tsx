'use client'

import { useEffect, useRef, useState, type ClipboardEvent, type ComponentProps, type KeyboardEvent } from 'react'
import { Bold, Code, Italic, Link, List, ListOrdered, Undo2, Unlink } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { safePublicAddress } from '@/lib/domain/product-master/copy/sanitise'

import { editedHtml, joinSegments, lockedBlock, notKept, pastedHtml, splitRichText, type Segment } from './rich-text-model'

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
 * Tables, pictures and kept shortcodes stand between the editable areas as blocks of their own (rich-text-model.ts), where no selection can reach them.
 */
export function RichTextField({ label, value, onChange, disabled = false, id }: { label: string; value: string; onChange: (value: string) => void; disabled?: boolean; id?: string }) {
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

  function command(name: string, argument?: string) {
    if (!restore()) return setNotice('Put the cursor in the text first.')
    setNotice(null)
    // Making a list takes the cursor to the start of its item: it is put back where it was.
    const keep = name === 'insertUnorderedList' || name === 'insertOrderedList' ? keepCursor(area.current!) : null
    document.execCommand(name, false, argument)
    keep?.()
    remember()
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

  return (
    <div className="space-y-2" data-rich-text={label} id={id} tabIndex={id ? -1 : undefined}>
      <div role="group" aria-label={`Formatting of ${label}`} className="flex flex-wrap items-center gap-1 border-b pb-2">
        <select
          aria-label="Paragraph style"
          className="h-8 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
          value={block}
          disabled={disabled || source}
          onChange={(event) => {
            setBlock(event.target.value)
            command('formatBlock', `<${event.target.value}>`)
          }}
        >
          {BLOCKS.map(([tag, name]) => <option key={tag} value={tag}>{name}</option>)}
        </select>
        {COMMANDS.map(({ name, icon, command: commandName }) => (
          <Tool key={name} name={name} icon={icon} disabled={disabled || source} onMouseDown={(event) => event.preventDefault()} onClick={() => (commandName ? command(commandName) : openLink())} />
        ))}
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
            if (segment.kind === 'locked') return <Locked key={`${state.generation}-${index}`} html={segment.html} />
            const part = state.segments.length > 1 ? `, part ${index / 2 + 1}` : ''
            return (
              <Area
                key={`${state.generation}-${index}`}
                html={segment.html}
                label={`${label}${part}`}
                disabled={disabled}
                onFocus={(element) => {
                  area.current = element
                  document.execCommand('defaultParagraphSeparator', false, 'p')
                  document.execCommand('styleWithCSS', false, 'false')
                }}
                onBlur={remember}
                onCursor={remember}
                onInput={(element) => input(index, element)}
                onPaste={paste}
                onKeyDown={keys}
              />
            )
          })}
        </div>
      )}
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
function Area({ html, label, disabled, onFocus, onBlur, onCursor, onInput, onPaste, onKeyDown }: {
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
  const [content] = useState(() => ({ __html: html.trim() ? html : '<p><br></p>' }))
  return (
    <div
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

function Locked({ html }: { html: string }) {
  const { label, excerpt } = lockedBlock(html)
  return (
    <div className="rounded-md border border-dashed border-border bg-muted px-3 py-2 text-sm">
      <p className="font-medium">{label}: kept as it is, changed only in the source view</p>
      {excerpt ? <p className="mt-1 break-all text-muted-foreground">{excerpt}</p> : null}
    </div>
  )
}
