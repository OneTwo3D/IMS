'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'

import {
  approveCopy, deleteProductMedia, getProductEditor, publishProductAction, saveProductCopy, setDiscontinuedRule, setMediaTexts, setProductHidden, submitCopyForReview,
  takeLanguageOffPublication, unlockProductCopyForImport,
} from '@/app/actions/product-master'
import { reorderProductMedia } from '@/app/actions/product-media'
import { SOURCE_LOCALE, type AddressTaken, type CopyFields, type CopyRefusal, type CopyResult, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { ConflictPanel } from './conflict-panel'
import { DiscontinuedRuleForm } from './discontinued-rule'
import { conflicting, differences, draftAfter, fieldsOfCopy, LANGUAGE_NAMES, rebased, type Draft } from './editor-model'
import { LanguageTabs } from './language-tabs'
import { PreviewFrame } from './preview-frame'
import { PublishBar, type Finding, type TakeOff } from './publish-bar'
import { SectionDescription } from './section-description'
import { mediaKey, SectionMedia, storedMediaText, type MediaDraft, type MediaItem } from './section-media'
import { SectionSpecs } from './section-specs'
import { useUnsavedWarning } from './use-unsaved-warning'

/** A draft that was saved stays on screen until the page holds the version the save made. */
type ShellDraft = Draft & { savedAs?: number }

const ALSO = { texts: 'texts', media: 'pictures and downloads', taxonomy: 'brand, categories, tags or attributes', product: 'visibility or the discontinued rule' } as const

/**
 * The product editor. What is typed is kept here, one draft per language, so that changing language loses nothing; everything else is what the server read (the actions revalidate the
 * page, and a refusal that says the data moved reads it again).
 */
export function EditorShell({ editor }: { editor: ProductEditor }) {
  const router = useRouter()
  const productId = editor.product.id
  const [locale, setLocale] = useState<ShopLocale>(SOURCE_LOCALE)
  const [drafts, setDrafts] = useState<Partial<Record<ShopLocale, ShellDraft>>>({})
  const [mediaDrafts, setMediaDrafts] = useState<Record<string, MediaDraft>>({})
  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [mediaError, setMediaError] = useState<string | null>(null)
  const [findings, setFindings] = useState<readonly Finding[]>([])
  const [together, setTogether] = useState<AddressTaken[]>([])
  const [takeOff, setTakeOff] = useState<TakeOff | null>(null)

  const english = editor.copies[SOURCE_LOCALE]
  const draftOf = (each: ShopLocale): ShellDraft | undefined => {
    const draft = drafts[each]
    return draft?.savedAs !== undefined && (editor.copies[each]?.version ?? 0) >= draft.savedAs ? undefined : draft
  }
  const copy = editor.copies[locale]
  const draft = draftOf(locale)
  const waitingForSave = draft?.savedAs !== undefined
  const inConflict = !waitingForSave && conflicting(draft, copy)
  const fields = draft?.fields ?? fieldsOfCopy(copy)
  const unsaved = new Set((Object.keys(drafts) as ShopLocale[]).filter((each) => draftOf(each) && draftOf(each)!.savedAs === undefined))
  const anythingUnsaved = unsaved.size > 0 || Object.keys(mediaDrafts).length > 0
  useUnsavedWarning(anythingUnsaved)

  const readOnly = new Set(editor.readOnly[locale].fields)

  function choose(next: ShopLocale) {
    setLocale(next)
    setMessage(null)
    setError(null)
    setFindings([])
  }

  function setDraft(each: ShopLocale, next: ShellDraft | undefined) {
    setDrafts((current) => {
      const rest = { ...current }
      if (next) rest[each] = next
      else delete rest[each]
      return rest
    })
  }

  const edit = (next: CopyFields) => {
    setMessage(null)
    setDraft(locale, draftAfter(waitingForSave ? undefined : draft, copy, english, next))
  }

  function refused(result: CopyRefusal) {
    setError(result.message)
    setFindings(result.findings ?? [])
    const held = result.address
    if (held) setTogether((current) => [...current.filter((each) => each.holderId !== held.holderId), held])
    // The data moved under the screen: it is read again, and what is typed stays.
    if (result.code === 'conflict') router.refresh()
  }

  /** Runs one action: its refusal is shown in its own words, and nothing typed is dropped by it. */
  function run<T>(action: () => Promise<CopyResult<T>>, done: (value: T) => void, failed: (result: CopyRefusal) => void = refused) {
    setMessage(null)
    setError(null)
    setMediaError(null)
    setFindings([])
    startTransition(async () => {
      try {
        const result = await action()
        if (result.ok) done(result.value)
        else failed(result)
      } catch {
        setError('The action did not get an answer. Nothing typed is lost: reload the page to see what is stored.')
      }
    })
  }

  const save = () => {
    if (!draft || inConflict) return
    const expectedVersion = draft.baseVersion
    run(
      () => saveProductCopy({ productId, locale, expectedVersion, fields: draft.fields, sourceHash: locale === SOURCE_LOCALE ? undefined : draft.sourceHash }),
      (saved) => {
        if (saved.version === expectedVersion) {
          setDraft(locale, undefined)
          setMessage('Nothing had changed.')
          return
        }
        setDraft(locale, { fields: fieldsOfCopy(saved), baseVersion: expectedVersion, sourceHash: saved.sourceHash, savedAs: saved.version })
        setMessage('Saved as a draft.')
      },
    )
  }

  const submit = () => {
    if (!copy) return
    run(() => submitCopyForReview({ productId, locale, expectedVersion: copy.version }), () => setMessage('Sent to review.'))
  }

  const approve = () => {
    if (!copy) return
    run(
      () => approveCopy({ productId, locale, expectedVersion: copy.version, sourceHash: locale === SOURCE_LOCALE ? undefined : copy.currentSourceHash }),
      (approved) => {
        setFindings(approved.warnings)
        setMessage('Approved.')
      },
    )
  }

  const publish = (withOthers: boolean) => {
    const ids = withOthers ? [productId, ...together.map((held) => held.holderId)] : productId
    run(
      () => publishProductAction(ids),
      (published) => {
        const own = published.find((each) => each.productId === productId)
        setTogether([])
        setMessage(own?.changed ? `Published, version ${own.version}.` : 'Nothing had changed since the last publication.')
      },
    )
  }

  const askTakeOff = () => {
    const each = locale
    // Read again, so that what the confirmation lists is what is waiting now.
    run(() => getProductEditor(productId), (fresh) => setTakeOff({ locale: each, waiting: fresh.changesWaiting }))
  }

  const confirmTakeOff = () => {
    if (!takeOff) return
    const off = takeOff.locale
    run(
      () => takeLanguageOffPublication({ productId, locale: off }),
      (taken) => {
        setTakeOff(null)
        setMessage(taken.changed
          ? `${LANGUAGE_NAMES[off]} was taken off the page.${taken.also.length > 0 ? ` Published at the same time: ${taken.also.map((name) => ALSO[name]).join(', ')}.` : ''}`
          : 'The page did not show this language. Nothing changed.')
      },
      (result) => {
        setTakeOff(null)
        refused(result)
      },
    )
  }

  const hide = (hidden: boolean) => run(() => setProductHidden(productId, hidden), () => setMessage(hidden ? 'Hidden from the webshop.' : 'No longer hidden.'))

  const unlock = () => {
    if (!copy) return
    run(() => unlockProductCopyForImport({ productId, locale, expectedVersion: copy.version }), () => setMessage('Given back to the import: the next run brings the shop\'s text.'))
  }

  const refusedMedia = (result: CopyRefusal) => {
    setMediaError(result.message)
    if (result.code === 'conflict') router.refresh()
  }
  const forget = (key: string) => setMediaDrafts((current) => {
    const rest = { ...current }
    delete rest[key]
    return rest
  })
  const typeMediaText = (item: MediaItem, value: string) => {
    const key = mediaKey(item.id, locale)
    const stored = storedMediaText(item, locale)
    if (value === stored) forget(key)
    else setMediaDrafts((current) => ({ ...current, [key]: { base: current[key]?.base ?? stored, value } }))
  }
  const saveMediaText = (item: MediaItem) => {
    const key = mediaKey(item.id, locale)
    const typed = mediaDrafts[key]
    if (!typed) return
    const texts = { [locale]: typed.value }
    run(
      () => setMediaTexts({ productId, mediaId: item.id, ...(item.kind === 'image' ? { alt: texts } : { title: texts }), expectedVersion: editor.media.version }),
      () => {
        forget(key)
        setMessage('Saved.')
      },
      refusedMedia,
    )
  }
  const order = (ids: string[]) => run(() => reorderProductMedia(productId, ids, editor.media.version), () => router.refresh(), refusedMedia)
  const remove = (item: MediaItem) => run(
    () => deleteProductMedia(productId, item.id),
    () => setMediaDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(`${item.id}:`)))),
    refusedMedia,
  )
  const upload = (kind: MediaItem['kind'], file: File) => run(
    async (): Promise<CopyResult<null>> => {
      const form = new FormData()
      form.set('productId', productId)
      form.set('kind', kind)
      form.set('file', file)
      const response = await fetch('/api/product-media', { method: 'POST', body: form })
      if (response.ok) return { ok: true, value: null }
      const body = (await response.json().catch(() => null)) as { error?: string } | null
      return { ok: false, code: 'invalid', message: body?.error ?? 'The file was not stored.' }
    },
    () => {
      router.refresh()
      setMessage('Added.')
    },
    refusedMedia,
  )

  const section = { fields, onChange: edit, readOnly, disabled: pending || inConflict }
  const media = {
    items: editor.media.items,
    locale,
    drafts: mediaDrafts,
    filesReadOnly: editor.masters.media !== 'ims',
    disabled: pending,
    error: mediaError,
    onText: typeMediaText,
    onSaveText: saveMediaText,
    onOrder: order,
    onDelete: remove,
  }

  return (
    <div className="space-y-4">
      <LanguageTabs locale={locale} onChange={choose} copies={editor.copies} unsaved={unsaved}>
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
          {/* Keyed by language: a text field keeps its undo history, which must not cross into another language. */}
          <div key={locale} className="space-y-6">
            <PublishBar
              editor={editor}
              locale={locale}
              unsaved={anythingUnsaved}
              canSave={Boolean(draft) && !waitingForSave && !inConflict}
              pending={pending}
              // Said once the page holds what was done and the fields take typing again.
              message={pending ? null : message}
              error={error}
              findings={findings}
              together={together}
              takeOff={takeOff}
              onSave={save}
              onSubmit={submit}
              onApprove={approve}
              onPublish={publish}
              onAskTakeOff={askTakeOff}
              onTakeOff={confirmTakeOff}
              onCancelTakeOff={() => setTakeOff(null)}
              onHidden={hide}
              onUnlock={unlock}
            />
            {inConflict && draft ? (
              <ConflictPanel rows={differences(draft.fields, fieldsOfCopy(copy))} onKeep={() => { setDraft(locale, rebased(draft, copy, english)); setError(null) }} onTakeStored={() => { setDraft(locale, undefined); setError(null) }} />
            ) : null}
            <SectionDescription {...section} pictures={editor.media.items.filter((item) => item.kind === 'image').map((item) => ({ id: item.id, label: item.alt[locale] || item.name }))} />
            <SectionSpecs {...section} />
            <SectionMedia {...media} kind="download" textsReadOnly={readOnly.has('media.title')} onUpload={(file) => upload('download', file)} />
            <SectionMedia {...media} kind="image" textsReadOnly={readOnly.has('media.alt')} onUpload={(file) => upload('image', file)} />
            <DiscontinuedRuleForm
              key={`${editor.discontinued.rule} ${editor.discontinued.successorProductId}`}
              editor={editor}
              disabled={pending}
              onSave={(rule, successorProductId) => run(() => setDiscontinuedRule({ productId, rule, successorProductId }), () => setMessage('Saved.'))}
            />
          </div>
          <PreviewFrame productId={productId} locale={locale} version={copy?.version ?? null} downloads={editor.media.items.filter((item) => item.kind === 'download')} />
        </div>
      </LanguageTabs>
    </div>
  )
}
