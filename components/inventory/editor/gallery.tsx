'use client'

import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { Plus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

import { deleteWarning, LANGUAGE_NAMES } from './editor-model'
import { mediaKey, size, storedMediaText, thumbnail, type MediaItem, type MediaSectionProps } from './section-media'

/**
 * THE PICTURES: the first is the product picture, the rest the gallery. The same files in every language, each with an alt text per language. Files are added, moved and removed at once;
 * a text is saved with its own button.
 */
export type PictureProps = Omit<MediaSectionProps, 'kind'> & {
  /** What the last action answered. While a dialog is open nothing behind it can be seen or heard, so the dialogs say it. */
  message: string | null
  /** An action that got no answer: said in the dialogs, the Publish box says it outside them. */
  failure?: string | null
  /** A dialog is opened: what was said before is not about it. */
  onOpen: () => void
  /** Set by `onOpen` until an action runs: the dialogs show nothing said before they were opened. */
  quiet?: boolean
}

const picturesOf = (items: readonly MediaItem[]) => items.filter((item) => item.kind === 'image')

/** Every picture and download as an order, with this picture at place `to`: the pictures first, as they are stored. */
export function movedOrder(items: readonly MediaItem[], id: string, to: number): string[] {
  const ids = picturesOf(items).map((item) => item.id)
  const from = ids.indexOf(id)
  if (from >= 0) ids.splice(Math.max(0, Math.min(to, ids.length - 1)), 0, ...ids.splice(from, 1))
  return [...ids, ...items.filter((item) => item.kind !== 'image').map((item) => item.id)]
}

const altOf = (item: MediaItem, props: Pick<PictureProps, 'locale'>) => item.alt[props.locale] ?? ''
const NOT_SAVED = 'alt text not saved'
const typedFor = (item: MediaItem, drafts: PictureProps['drafts']) => Object.keys(drafts).some((key) => key.startsWith(`${item.id}:`))

/** The file input behind a tile or a link; its name says what it adds. */
function Upload({ label, pending, onUpload, className, children }: { label: string; pending: boolean; onUpload: (file: File) => void; className: string; children: React.ReactNode }) {
  return (
    <label className={`cursor-pointer has-disabled:pointer-events-none has-disabled:opacity-50 has-focus-visible:ring-2 has-focus-visible:ring-ring ${className}`}>
      {children}
      <input
        type="file"
        aria-label={label}
        accept="image/jpeg,image/png,image/webp,image/avif,image/gif"
        disabled={pending}
        className="sr-only"
        onChange={(event) => {
          const chosen = event.target.files?.[0]
          if (chosen) onUpload(chosen)
          event.target.value = ''
        }}
      />
    </label>
  )
}

/** The answers of the actions, inside a dialog. */
function Answers({ message, error, failure, quiet }: Pick<PictureProps, 'message' | 'error' | 'failure' | 'quiet'>) {
  if (quiet) return <p role="status" className="text-sm" />
  return (
    <>
      <p role="status" className="text-sm">{message}</p>
      {[error, failure].map((each) => (each ? <p key={each} role="alert" className="text-sm text-destructive">{each}</p> : null))}
    </>
  )
}

function ReadOnlyNote({ filesReadOnly, textsReadOnly, locale }: Pick<PictureProps, 'filesReadOnly' | 'textsReadOnly' | 'locale'>) {
  return (
    <>
      {filesReadOnly ? <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of the pictures and downloads (group media).</p> : null}
      {textsReadOnly ? <p className="text-sm text-muted-foreground">The alt text is read only: WooCommerce is the master of it in {LANGUAGE_NAMES[locale]}.</p> : null}
    </>
  )
}

/** A picture's facts and what can be done with it: the body of its dialog. */
export function PictureDetails(props: PictureProps & { item: MediaItem }) {
  const { item, items, locale, drafts, filesReadOnly, textsReadOnly, pending } = props
  const pictures = picturesOf(items)
  const index = pictures.findIndex((each) => each.id === item.id)
  const [deleting, setDeleting] = useState(false)
  const draft = drafts[mediaKey(item.id, locale)]
  const stored = storedMediaText(item, locale)
  const id = `media-${item.id}`
  const move = (to: number) => props.onOrder(movedOrder(items, item.id, to), item.id)
  const keep = { focusableWhenDisabled: true, className: 'aria-disabled:pointer-events-none aria-disabled:opacity-50' } as const
  return (
    <div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={thumbnail(item)} alt="" width={160} height={160} className="h-40 w-40 rounded border bg-muted object-contain" />
      <div className="min-w-0 space-y-2">
        <p className="wrap-anywhere text-sm">
          <a className="underline" href={`/api/product-media/${encodeURIComponent(item.id)}`} target="_blank" rel="noreferrer">{item.name}</a>
          <span className="text-muted-foreground"> ({size(item.bytes)}){item.shareIn.length > 0 ? `, share picture in ${item.shareIn.map((each) => LANGUAGE_NAMES[each]).join(', ')}` : ''}</span>
        </p>
        <ReadOnlyNote filesReadOnly={filesReadOnly} textsReadOnly={textsReadOnly} locale={locale} />
        <Answers message={props.message} error={props.error} failure={props.failure} quiet={props.quiet} />
        <div className="space-y-1">
          <Label htmlFor={id}>Alt text ({LANGUAGE_NAMES[locale]})</Label>
          <Input id={id} value={draft?.value ?? stored} disabled={textsReadOnly} onChange={(event) => props.onText(item, event.target.value)} />
          {draft && draft.base !== stored ? <p role="alert" className="text-sm text-destructive">Changed by somebody else meanwhile. Stored now: {stored || '(empty)'}. Saving replaces it with yours.</p> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" {...keep} disabled={pending || textsReadOnly || !draft} onClick={() => props.onSaveText(item)}>Save alt text</Button>
          {filesReadOnly ? null : (
            <>
              {index === 0 ? null : <Button type="button" size="sm" variant="outline" {...keep} disabled={pending} onClick={() => move(0)}>Make main picture</Button>}
              <Button type="button" size="sm" variant="outline" {...keep} disabled={pending || index <= 0} onClick={() => move(index - 1)}>Move earlier</Button>
              <Button type="button" size="sm" variant="outline" {...keep} disabled={pending || index === pictures.length - 1} onClick={() => move(index + 1)}>Move later</Button>
            </>
          )}
        </div>
        {filesReadOnly ? null : <Button type="button" size="sm" variant="link" className="h-auto min-h-6 px-0 text-destructive underline" disabled={pending} onClick={() => setDeleting(true)}>Delete picture</Button>}
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Remove ${item.name}?`}
        description={<>
          <p className="wrap-anywhere">The picture is removed from this product. Nothing that is published changes: the page follows at the next publication.</p>
          {deleteWarning(item.textIn) ? <p>{deleteWarning(item.textIn)}</p> : null}
        </>}
        confirmLabel="Remove picture"
        destructive
        onConfirm={() => {
          setDeleting(false)
          props.onDelete(item)
        }}
      />
    </div>
  )
}

/** The dialog of the picture that is open; closes itself where the picture is gone. */
function PictureDialog({ openId, onClose, ...props }: PictureProps & { openId: string | null; onClose: () => void }) {
  const pictures = picturesOf(props.items)
  const index = pictures.findIndex((each) => each.id === openId)
  const item = pictures[index]
  return (
    <Dialog open={Boolean(item)} onOpenChange={(open) => { if (!open) onClose() }}>
      {item ? (
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Picture {index + 1} of {pictures.length}</DialogTitle>
          </DialogHeader>
          <PictureDetails {...props} item={item} />
        </DialogContent>
      ) : null}
    </Dialog>
  )
}

/** The body of "Change the product picture": another picture of the gallery, or a new one. */
export function ChoosePicture(props: PictureProps & { onChosen: () => void }) {
  const pictures = picturesOf(props.items)
  return (
    <>
      {pictures.length > 1 ? <p className="text-sm">A picture of the gallery becomes the product picture.</p> : <p className="text-sm">A new picture is added to the gallery first, and chosen here.</p>}
      <Answers message={props.message} error={props.error} failure={props.failure} quiet={props.quiet} />
      <div className="flex flex-wrap gap-2">
        {pictures.slice(1).map((item) => (
          <button key={item.id} type="button" className="rounded border p-0.5" aria-label={`Make ${item.name} the product picture`} disabled={props.pending} onClick={() => { props.onChosen(); props.onOrder(movedOrder(props.items, item.id, 0), item.id) }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={thumbnail(item)} alt="" width={80} height={80} className="h-20 w-20 object-contain" />
          </button>
        ))}
        <Upload label="Add a new picture" pending={props.pending} onUpload={props.onUpload} className="flex h-20 w-20 items-center justify-center rounded border border-dashed"><Plus aria-hidden="true" /></Upload>
      </div>
    </>
  )
}

/** The first picture, large. */
export function ProductPicture(props: PictureProps) {
  const pictures = picturesOf(props.items)
  const main = pictures[0]
  const [open, setOpen] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const show = (id: string) => { props.onOpen(); setOpen(id) }
  return (
    <div className="space-y-2">
      <ReadOnlyNote filesReadOnly={props.filesReadOnly} textsReadOnly={props.textsReadOnly} locale={props.locale} />
      {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
      {main ? (
        <>
          <button type="button" className="block w-full rounded-md" aria-label={`Picture 1 of ${pictures.length}, ${main.name}`} onClick={() => show(main.id)}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={thumbnail(main)} alt={altOf(main, props)} width={256} height={256} className="mx-auto max-h-64 w-full object-contain" />
          </button>
          {typedFor(main, props.drafts) ? <p className="text-xs text-warning-ink">{NOT_SAVED}</p> : null}
          <p className="flex flex-wrap gap-3 text-sm">
            {props.filesReadOnly ? null : <button type="button" className="underline" onClick={() => { props.onOpen(); setChoosing(true) }}>Change picture</button>}
            <button type="button" className="underline" onClick={() => show(main.id)}>Alt text</button>
          </p>
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">No pictures.</p>
          {props.filesReadOnly ? null : <Upload label="Add the product picture" pending={props.pending} onUpload={props.onUpload} className="inline-block rounded-md border px-3 py-1 text-sm">Add a picture</Upload>}
        </>
      )}
      <PictureDialog {...props} openId={open} onClose={() => setOpen(null)} />
      <Dialog open={choosing} onOpenChange={setChoosing}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Change the product picture</DialogTitle>
          </DialogHeader>
          <ChoosePicture {...props} onChosen={() => setChoosing(false)} />
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The pictures after the first, as thumbnails: a click opens one, dragging or Alt with an arrow key moves it. */
export function Gallery(props: PictureProps) {
  const pictures = picturesOf(props.items)
  const others = pictures.slice(1)
  const [open, setOpen] = useState<string | null>(null)
  /** A move asked for while another is being saved is said, not dropped without a word. */
  const [ignored, setIgnored] = useState('')
  const dragged = useRef<string | null>(null)
  /** A thumbnail moved by the keyboard keeps the focus when the new order arrives. */
  const focus = useRef<string | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const order = others.map((item) => item.id).join()
  useEffect(() => {
    if (!focus.current || props.pending) return
    list.current?.querySelector<HTMLElement>(`[data-picture="${focus.current}"]`)?.focus()
    focus.current = null
  }, [order, props.pending])

  function move(item: MediaItem, to: number) {
    // Position 0 is the product picture: a picture of the gallery is moved among the gallery.
    const place = Math.max(1, Math.min(to, pictures.length - 1))
    if (pictures[place]?.id === item.id) return false
    if (props.pending) {
      setIgnored(`${item.name} was not moved, because the last change was still being saved. It can be moved again.`)
      return false
    }
    setIgnored('')
    props.onOrder(movedOrder(props.items, item.id, place), item.id)
    return true
  }
  function keys(event: KeyboardEvent, item: MediaItem, index: number) {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    if (!event.altKey || step === 0 || props.filesReadOnly) return
    // Alt and an arrow is the browser's Back elsewhere: not here.
    event.preventDefault()
    // Only a move that starts moves the focus: a mark left behind would pull it here after the next action.
    if (move(item, index + step)) focus.current = item.id
  }
  function drop(event: DragEvent, index: number) {
    event.preventDefault()
    const item = pictures.find((each) => each.id === dragged.current)
    dragged.current = null
    if (item) move(item, index)
  }

  return (
    <div className="space-y-2">
      {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
      <ul ref={list} className="grid grid-cols-4 gap-2">
        {others.map((item, at) => {
          const index = at + 1
          return (
            <li key={item.id}>
              <button
                type="button"
                data-picture={item.id}
                draggable={!props.filesReadOnly}
                aria-label={`Picture ${index + 1} of ${pictures.length}, ${item.name}`}
                aria-keyshortcuts={props.filesReadOnly ? undefined : 'Alt+ArrowLeft Alt+ArrowRight'}
                title={item.name}
                className="relative block w-full rounded border p-0.5"
                onClick={() => { props.onOpen(); setOpen(item.id) }}
                onKeyDown={(event) => keys(event, item, index)}
                onDragStart={(event) => { dragged.current = item.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id) }}
                onDragEnd={() => { dragged.current = null }}
                onDragOver={(event) => { if (dragged.current) event.preventDefault() }}
                onDrop={(event) => drop(event, index)}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={thumbnail(item)} alt="" width={64} height={64} draggable={false} className="aspect-square w-full object-contain" />
                {typedFor(item, props.drafts) ? <><span aria-hidden="true" className="absolute top-0.5 right-0.5 h-2.5 w-2.5 rounded-full bg-warning-solid" /><span className="sr-only">{NOT_SAVED}</span></> : null}
              </button>
            </li>
          )
        })}
        {props.filesReadOnly ? null : (
          <li>
            <Upload label="Add a picture" pending={props.pending} onUpload={props.onUpload} className="flex aspect-square w-full items-center justify-center rounded border border-dashed text-primary"><Plus aria-hidden="true" /></Upload>
          </li>
        )}
      </ul>
      <p role="status" className="text-xs text-warning-ink empty:sr-only">{ignored}</p>
      <p className="text-xs text-muted-foreground">
        {props.filesReadOnly ? 'Click a picture for its alt text.' : 'Drag to reorder, or Alt with an arrow key. Click a picture for its alt text. At most 10 MB each.'}
      </p>
      <PictureDialog {...props} openId={open} onClose={() => setOpen(null)} />
    </div>
  )
}
