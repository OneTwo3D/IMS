'use client'

import { useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { LANGUAGE_NAMES } from './editor-model'

export type MediaItem = ProductEditor['media']['items'][number]
/** A typed alt text or title that is not saved: what was typed, and the stored text it was typed over. */
export type MediaDraft = { base: string; value: string }
export const mediaKey = (mediaId: string, locale: ShopLocale) => `${mediaId}:${locale}`
export const storedMediaText = (item: MediaItem, locale: ShopLocale) => (item.kind === 'image' ? item.alt[locale] : item.title[locale]) ?? ''

export type MediaSectionProps = {
  kind: MediaItem['kind']
  /** Every picture and download, in order: an order names them all. */
  items: MediaItem[]
  locale: ShopLocale
  drafts: Record<string, MediaDraft>
  /** WooCommerce masters which files there are and their order. */
  filesReadOnly: boolean
  /** WooCommerce masters the texts of this language. */
  textsReadOnly: boolean
  /** An action is running: nothing else is started; what is typed goes on. */
  pending: boolean
  error: string | null
  onText: (item: MediaItem, value: string) => void
  onSaveText: (item: MediaItem) => void
  onOrder: (orderedIds: string[]) => void
  onDelete: (item: MediaItem) => void
  onUpload: (file: File) => void
}

export const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
/** The smallest stored copy of a picture, where it has one. */
export const thumbnail = (item: MediaItem) => `/api/product-media/${encodeURIComponent(item.id)}${(item.width ?? 0) >= 320 ? '?width=320' : ''}`

/**
 * The downloads or the pictures of a product: the same files in every language, each with a text per language (a picture's alt text, a download's title). Files are added, moved and
 * removed at once; a text is saved with its own button.
 */
export function SectionMedia(props: MediaSectionProps) {
  const { kind, items, locale, drafts, filesReadOnly, textsReadOnly, pending: disabled } = props
  const image = kind === 'image'
  const title = image ? 'Pictures' : 'Downloads'
  const noun = image ? 'picture' : 'download'
  const textName = image ? 'Alt text' : 'Title'
  const own = items.filter((item) => item.kind === kind)
  const [deleting, setDeleting] = useState<MediaItem | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const heading = `editor-${title.toLowerCase()}`

  function move(index: number, to: number) {
    const ids = own.map((item) => item.id)
    ids.splice(to, 0, ...ids.splice(index, 1))
    const others = items.filter((item) => item.kind !== kind).map((item) => item.id)
    props.onOrder(image ? [...ids, ...others] : [...others, ...ids])
    setAnnouncement(`${own[index].name} moved to position ${to + 1} of ${ids.length}.`)
  }

  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 id={heading} className="text-lg font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">The same files in every language. {textName} below: {LANGUAGE_NAMES[locale]}.</p>
      {filesReadOnly ? <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of the pictures and downloads (group media).</p> : null}
      {textsReadOnly ? <p className="text-sm text-muted-foreground">The {textName.toLowerCase()} is read only: WooCommerce is the master of it in {LANGUAGE_NAMES[locale]}.</p> : null}
      {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
      {own.length === 0 ? <p className="text-sm text-muted-foreground">No {title.toLowerCase()}.</p> : (
        <ol className="space-y-3">
          {own.map((item, index) => {
            const draft = drafts[mediaKey(item.id, locale)]
            const stored = storedMediaText(item, locale)
            const id = `media-${item.id}`
            return (
              <li key={item.id} className="flex flex-wrap items-start gap-3 rounded-md border p-3">
                {image ? (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img src={thumbnail(item)} alt="" width={96} height={96} className="h-24 w-24 rounded border bg-muted object-contain" />
                ) : null}
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="break-all text-sm">
                    <a className="underline" href={`/api/product-media/${encodeURIComponent(item.id)}`} download={image ? undefined : item.name} target={image ? '_blank' : undefined} rel="noreferrer">{item.name}</a>
                    <span className="text-muted-foreground"> ({size(item.bytes)}){item.shareIn.length > 0 ? `, share picture in ${item.shareIn.map((each) => LANGUAGE_NAMES[each]).join(', ')}` : ''}</span>
                  </p>
                  <div className="space-y-1">
                    <Label htmlFor={id}>{textName} of {item.name}</Label>
                    <div className="flex flex-wrap gap-2">
                      <Input id={id} className="min-w-0 flex-1" value={draft?.value ?? stored} disabled={textsReadOnly} onChange={(event) => props.onText(item, event.target.value)} />
                      <Button type="button" size="sm" variant="outline" focusableWhenDisabled className="aria-disabled:pointer-events-none aria-disabled:opacity-50" disabled={disabled || textsReadOnly || !draft} onClick={() => props.onSaveText(item)}>Save {textName.toLowerCase()}</Button>
                    </div>
                    {draft && draft.base !== stored ? <p role="alert" className="text-sm text-destructive">Changed by somebody else meanwhile. Stored now: {stored || '(empty)'}. Saving replaces it with yours.</p> : null}
                  </div>
                </div>
                <div className="flex gap-1">
                  <Button type="button" size="icon" variant="ghost" aria-label={`Move ${item.name} up`} focusableWhenDisabled disabled={disabled || filesReadOnly || index === 0} onClick={() => move(index, index - 1)}><ArrowUp className="h-4 w-4" /></Button>
                  <Button type="button" size="icon" variant="ghost" aria-label={`Move ${item.name} down`} focusableWhenDisabled disabled={disabled || filesReadOnly || index === own.length - 1} onClick={() => move(index, index + 1)}><ArrowDown className="h-4 w-4" /></Button>
                  <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${item.name}`} disabled={disabled || filesReadOnly} onClick={() => setDeleting(item)}><Trash2 className="h-4 w-4" /></Button>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <p aria-live="polite" className="sr-only">{announcement}</p>
      {filesReadOnly ? null : (
        <div className="space-y-1">
          <Label htmlFor={`upload-${kind}`}>Add a {noun}</Label>
          <input
            id={`upload-${kind}`}
            ref={file}
            type="file"
            accept={image ? 'image/jpeg,image/png,image/webp,image/avif,image/gif' : undefined}
            disabled={disabled}
            aria-describedby={`upload-${kind}-help`}
            className="block text-sm"
            onChange={(event) => {
              const chosen = event.target.files?.[0]
              if (chosen) props.onUpload(chosen)
              event.target.value = ''
            }}
          />
          <p id={`upload-${kind}-help`} className="text-xs text-muted-foreground">
            At most 10 MB.{image ? '' : ' A download is stored as it is: it keeps the data the file itself carries, such as the author and dates. Look at them before uploading.'}
          </p>
        </div>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null) }}
        title={`Remove ${deleting?.name ?? ''}?`}
        description={<p>The {noun} is removed from this product. Nothing that is published changes: the page follows at the next publication.</p>}
        confirmLabel={`Remove ${noun}`}
        destructive
        onConfirm={() => {
          if (deleting) props.onDelete(deleting)
          setDeleting(null)
        }}
      />
    </section>
  )
}
