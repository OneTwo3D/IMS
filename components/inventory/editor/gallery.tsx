'use client'

import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { Plus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

import { LANGUAGE_NAMES } from './editor-model'
import { mediaKey, size, storedMediaText, thumbnail, type MediaItem, type MediaSectionProps } from './section-media'

/**
 * THE PICTURES: the first is the product picture, the rest the gallery. The same files in every language, each with an alt text per language. Files are added, moved and removed at once;
 * a text is saved with its own button.
 */
export type PictureProps = Omit<MediaSectionProps, 'kind'>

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
  const move = (to: number) => props.onOrder(movedOrder(items, item.id, to))
  const keep = { focusableWhenDisabled: true, className: 'aria-disabled:pointer-events-none aria-disabled:opacity-50' } as const
  return (
    <div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={thumbnail(item)} alt="" width={160} height={160} className="h-40 w-40 rounded border bg-muted object-contain" />
      <div className="min-w-0 space-y-2">
        <p className="break-all text-sm">
          <a className="underline" href={`/api/product-media/${encodeURIComponent(item.id)}`} target="_blank" rel="noreferrer">{item.name}</a>
          <span className="text-muted-foreground"> ({size(item.bytes)}){item.shareIn.length > 0 ? `, share picture in ${item.shareIn.map((each) => LANGUAGE_NAMES[each]).join(', ')}` : ''}</span>
        </p>
        <ReadOnlyNote filesReadOnly={filesReadOnly} textsReadOnly={textsReadOnly} locale={locale} />
        {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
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
        description={<p className="break-all">The picture is removed from this product. Nothing that is published changes: the page follows at the next publication.</p>}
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

/** The first picture, large. */
export function ProductPicture(props: PictureProps) {
  const pictures = picturesOf(props.items)
  const main = pictures[0]
  const [open, setOpen] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  return (
    <div className="space-y-2">
      <ReadOnlyNote filesReadOnly={props.filesReadOnly} textsReadOnly={props.textsReadOnly} locale={props.locale} />
      {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
      {main ? (
        <>
          <button type="button" className="block w-full rounded-md" aria-label={`Picture 1 of ${pictures.length}, ${main.name}`} onClick={() => setOpen(main.id)}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={thumbnail(main)} alt={altOf(main, props)} width={256} height={256} className="mx-auto max-h-64 w-full object-contain" />
          </button>
          {typedFor(main, props.drafts) ? <p className="text-xs text-warning-ink">{NOT_SAVED}</p> : null}
          <p className="flex flex-wrap gap-3 text-sm">
            {props.filesReadOnly ? null : <button type="button" className="underline" onClick={() => setChoosing(true)}>Change picture</button>}
            <button type="button" className="underline" onClick={() => setOpen(main.id)}>Alt text</button>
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
          {pictures.length > 1 ? <p className="text-sm">A picture of the gallery becomes the product picture.</p> : <p className="text-sm">A new picture is added to the gallery first, and chosen here.</p>}
          <div className="flex flex-wrap gap-2">
            {pictures.slice(1).map((item) => (
              <button key={item.id} type="button" className="rounded border p-0.5" aria-label={`Make ${item.name} the product picture`} disabled={props.pending} onClick={() => { setChoosing(false); props.onOrder(movedOrder(props.items, item.id, 0)) }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={thumbnail(item)} alt="" width={80} height={80} className="h-20 w-20 object-contain" />
              </button>
            ))}
            <Upload label="Add a new picture" pending={props.pending} onUpload={props.onUpload} className="flex h-20 w-20 items-center justify-center rounded border border-dashed"><Plus aria-hidden="true" /></Upload>
          </div>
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
  const [announcement, setAnnouncement] = useState('')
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
    if (props.pending || pictures[place]?.id === item.id) return
    props.onOrder(movedOrder(props.items, item.id, place))
    setAnnouncement(`${item.name} moved to position ${place + 1} of ${pictures.length}.`)
  }
  function keys(event: KeyboardEvent, item: MediaItem, index: number) {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    if (!event.altKey || step === 0 || props.filesReadOnly) return
    // Alt and an arrow is the browser's Back elsewhere: not here.
    event.preventDefault()
    focus.current = item.id
    move(item, index + step)
  }
  function drop(event: DragEvent, index: number) {
    event.preventDefault()
    const item = pictures.find((each) => each.id === dragged.current)
    dragged.current = null
    if (item) move(item, index)
  }

  return (
    <div className="space-y-2">
      <ReadOnlyNote filesReadOnly={props.filesReadOnly} textsReadOnly={props.textsReadOnly} locale={props.locale} />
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
                onClick={() => setOpen(item.id)}
                onKeyDown={(event) => keys(event, item, index)}
                onDragStart={(event) => { dragged.current = item.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id) }}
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
      <p aria-live="polite" className="sr-only">{announcement}</p>
      <p className="text-xs text-muted-foreground">
        {props.filesReadOnly ? 'Click a picture for its alt text.' : 'Drag to reorder, or Alt with an arrow key. Click a picture for its alt text. At most 10 MB each.'}
      </p>
      <PictureDialog {...props} openId={open} onClose={() => setOpen(null)} />
    </div>
  )
}
