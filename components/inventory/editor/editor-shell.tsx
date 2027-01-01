'use client'

import { useEffect, useState, useTransition, useSyncExternalStore } from 'react'
import { useRouter } from 'next/navigation'

import {
  approveCopy, confirmTranslationChecked, deleteProductMedia, getPublicationPlan, getTakeOffPlan, publishProductAction, returnCopyToDraft, saveProductCopy, setDiscontinuedRule, setMediaTexts,
  setProductHidden, setShownInShopLists, submitCopyForReview, takeLanguageOffPublication, unlockProductCopyForImport,
} from '@/app/actions/product-master'
import { reorderProductMedia } from '@/app/actions/product-media'
import { setProductAttributes } from '@/app/actions/product-taxonomy'
import type { PublicationPlan, Published, TakenOff, TakeOffPlan } from '@/lib/domain/product-master/copy/publish'
import { SHOP_LOCALES, SOURCE_LOCALE, type AddressTaken, type CopyFields, type CopyRefusal, type CopyResult, type ProductCopyView, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'
import type { AttributeAssignmentInput } from '@/lib/domain/product-master/taxonomy/attributes'
import type { ProductTaxonomy } from '@/lib/domain/product-master/taxonomy/of-product'

import { unsavedAttributes, type AttributeDraft } from './attribute-drafts'
import { AttributesPanel } from './attributes-panel'
import { Box } from './box'
import { ConflictPanel } from './conflict-panel'
import { DiscontinuedRuleForm } from './discontinued-rule'
import {
  afterSave, boxNotes, carried, conflicting, differences, discontinuedChanged, discontinuedProblem, draftAfter, fieldsOfCopy, LANGUAGE_NAMES, movedText, pickAfterSave, pictureNotes, plainRefusal, publishedText, rebased, refusedFields, unsavedOf, type Finding, type RulePick, type ShellDraft,
} from './editor-model'
import { FromProductPanel } from './from-product-panel'
import { Gallery, ProductPicture } from './gallery'
import { LanguageBox, LanguagePanel, LanguageRoot } from './language-box'
import { ProductBrand } from './product-brand'
import { ProductCategories, type ProductCategoriesProps } from './product-categories'
import { ProductData } from './product-data'
import { ProductTags } from './product-tags'
import { PublishBar, type TakeOff } from './publish-bar'
import { PublishDialog } from './publish-dialog'
import { RichTextField } from './rich-text-field'
import { NameAndAddress } from './section-description'
import { mediaKey, SectionMedia, storedMediaText, thumbnail, type MediaDraft, type MediaItem } from './section-media'
import { SectionSpecs } from './section-specs'
import { SeoPanel } from './seo-panel'
import { useUnsavedWarning } from './use-unsaved-warning'

const NO_ANSWER = 'The action did not get an answer, and what is typed here is still here. Where you have been signed out, signing in again in another tab and repeating it here works.'

/** Where an action on a file was started, which is where its refusal is said. */
type MediaBox = 'picture' | 'gallery' | 'download'

const ALSO = { texts: 'texts', media: 'pictures and downloads', taxonomy: 'brand, categories, tags or attributes', product: 'visibility or the discontinued rule' } as const

const neverChanges = () => () => {}
/** Reached by a navigation inside the application: the document was loaded for another page. */
function arrivedElsewhere(productId: string): boolean {
  const loaded = window.performance.getEntriesByType('navigation')[0]
  return Boolean(loaded) && !new URL(loaded.name).pathname.endsWith(`/inventory/${productId}/editor`)
}

/**
 * The product editor. What is typed is kept here, one draft per language, so that changing language loses nothing; everything else is what the server read (the actions revalidate the
 * page, and a refusal that says the data moved reads it again).
 */
export function EditorShell({ editor, currency, categories, taxonomy, categoriesRefused, taxonomyRefused, reviewScreen = false }: {
  editor: ProductEditor
  currency: string
  categories: Omit<ProductCategoriesProps, 'productId' | 'readOnly'> | null
  taxonomy: ProductTaxonomy | null
  /** Why there is nothing to show of them, where the read was refused. */
  categoriesRefused?: string
  taxonomyRefused?: string
  /** Whether the Translations screen is there (both switches on). */
  reviewScreen?: boolean
}) {
  const router = useRouter()
  const productId = editor.product.id
  // NOTHING IS TAKEN UNTIL WHAT IS TYPED CAN BE KEPT. A field of the page as the server sends it is not yet one of this component: what is typed there is thrown away at the first change
  // after the page has started. And a page that is about to be loaded anew (below) goes with everything typed in it. So the editor is inert until both are behind.
  const started = useSyncExternalStore(neverChanges, () => !arrivedElsewhere(productId), () => false)
  // A page's policy is the one of the document it arrived in, and only the editor's own lets it frame the preview: reached by a navigation inside the application, it is loaded anew.
  useEffect(() => {
    if (arrivedElsewhere(productId)) window.location.reload()
  }, [productId])
  const [locale, setLocale] = useState<ShopLocale>(SOURCE_LOCALE)
  const [drafts, setDrafts] = useState<Partial<Record<ShopLocale, ShellDraft>>>({})
  const [mediaDrafts, setMediaDrafts] = useState<Record<string, MediaDraft>>({})
  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The fields the last refusal named: their boxes say so while closed. */
  const [refusedIn, setRefusedIn] = useState<ReadonlySet<string>>(new Set())
  const [mediaError, setMediaError] = useState<{ from: MediaBox; message: string } | null>(null)
  /** A new order the server has taken, said to whoever cannot see it. */
  const [moved, setMoved] = useState<string | null>(null)
  /** A picture dialog was opened and no action has run since: it shows none of the page's answers. */
  const [quiet, setQuiet] = useState(false)
  const [findings, setFindings] = useState<readonly Finding[]>([])
  const [together, setTogether] = useState<AddressTaken[]>([])
  const [takeOff, setTakeOff] = useState<TakeOff | null>(null)
  /** What the dialog before a publication shows (R295). */
  const [publishing, setPublishing] = useState<{ ids: string[]; plans: PublicationPlan[]; again: string | null } | null>(null)
  const [rulePick, setRulePick] = useState<RulePick | null>(null)
  const [attributeDrafts, setAttributeDrafts] = useState<Partial<Record<string, AttributeDraft>>>({})
  const [attributeError, setAttributeError] = useState<string | null>(null)
  /** The tick "checked against the English text" of the language on screen (R296): off whenever it is opened. */
  const [checked, setChecked] = useState(false)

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
  const unsaved = unsavedOf({ drafts, copies: editor.copies, mediaDrafts, items: editor.media.items, discontinued: discontinuedChanged(rulePick, editor.discontinued) })
  const attributesTyped = unsavedAttributes(attributeDrafts, taxonomy, editor.masters.taxonomy === 'ims')
  unsaved.page ||= attributesTyped
  // A saved draft that the page has caught up with is not waiting.
  for (const each of unsaved.languages) if (!draftOf(each)) unsaved.languages.delete(each)
  useUnsavedWarning(unsaved.page)

  const readOnly = new Set(editor.readOnly[locale].fields)

  function choose(next: ShopLocale) {
    setLocale(next)
    setMessage(null)
    setError(null)
    setRefusedIn(new Set())
    setFindings([])
    setChecked(false)
  }

  /** Of the draft as it is when the answer of an action comes back. */
  function update(each: ShopLocale, next: (current: ShellDraft | undefined) => ShellDraft | undefined) {
    setDrafts((current) => {
      const rest = { ...current }
      const draft = next(current[each])
      if (draft) rest[each] = draft
      else delete rest[each]
      return rest
    })
  }

  const setDraft = (each: ShopLocale, next: ShellDraft | undefined) => update(each, () => next)

  const edit = (next: CopyFields) => {
    setMessage(null)
    // While an action runs a draft is kept also where it reads as the stored text does: what that action stores may be another.
    const typed = draftAfter(draft, copy, english, next) ?? (pending ? { fields: next, baseVersion: draft?.baseVersion ?? copy?.version ?? 0, sourceHash: draft ? draft.sourceHash : (copy?.sourceHash ?? null) } : undefined)
    setDraft(locale, typed)
  }

  function refused(result: CopyRefusal) {
    setError(result.code === 'invalid' ? plainRefusal(result.message) : result.message)
    setRefusedIn(refusedFields(result.message))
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
    setRefusedIn(new Set())
    setMediaError(null)
    setMoved(null)
    setQuiet(false)
    setFindings([])
    startTransition(async () => {
      try {
        const result = await action()
        if (result.ok) done(result.value)
        else failed(result)
      } catch {
        setTakeOff(null)
        setPublishing(null)
        setError(NO_ANSWER)
      }
    })
  }

  const save = () => {
    if (!draft || inConflict) return
    const at = locale
    const sent = draft.fields
    const expectedVersion = draft.baseVersion
    const shown = checked && copy?.stale ? copy.currentSourceHash : null
    setTogether([])
    run(
      async (): Promise<CopyResult<ProductCopyView & { note?: string }>> => {
        const saved = await saveProductCopy({ productId, locale: at, expectedVersion, fields: sent, sourceHash: at === SOURCE_LOCALE ? undefined : draft.sourceHash })
        if (!saved.ok || shown === null || !saved.value.stale) return saved
        // The save stands whatever the tick's answer, also none: without the save's answer the draft would be in conflict with its own text.
        const marked = await confirmTranslationChecked({ productId, locale: at, expectedVersion: saved.value.version, sourceHash: shown }).catch(() => null)
        if (!marked) return { ok: true, value: { ...saved.value, note: 'Saved as a draft. The tick got no answer.' } }
        return marked.ok ? { ok: true, value: { ...marked.value, note: 'Saved and marked as checked.' } } : { ok: true, value: { ...saved.value, note: `Saved as a draft. ${marked.message}` } }
      },
      (saved) => {
        if (saved.version === expectedVersion) {
          update(at, (current) => (current && current.fields === sent ? undefined : current))
          setMessage('Nothing had changed.')
          return
        }
        update(at, (current) => afterSave(current, sent, saved))
        setChecked(false)
        setMessage(saved.note ?? 'Saved as a draft.')
      },
    )
  }

  /** An action on the stored copy that leaves its text alone. */
  const restate = (action: (at: ShopLocale, expectedVersion: number) => Promise<CopyResult<ProductCopyView>>, done: (value: ProductCopyView) => void) => {
    if (!copy) return
    const at = locale
    const expectedVersion = copy.version
    run(
      () => action(at, expectedVersion),
      (value) => {
        update(at, (current) => carried(current, expectedVersion, value))
        done(value)
      },
    )
  }

  const submit = () => restate((at, expectedVersion) => submitCopyForReview({ productId, locale: at, expectedVersion }), () => setMessage('Sent to review.'))

  const returnToDraft = () => restate((at, expectedVersion) => returnCopyToDraft({ productId, locale: at, expectedVersion }), () => setMessage('Set back to draft.'))

  const markChecked = () => restate(
    (at, expectedVersion) => confirmTranslationChecked({ productId, locale: at, expectedVersion, sourceHash: copy!.currentSourceHash }),
    () => {
      setChecked(false)
      setMessage('Marked as checked.')
    },
  )

  const approve = () => restate(
    async (at, expectedVersion) => {
      const approved = await approveCopy({ productId, locale: at, expectedVersion, sourceHash: at === SOURCE_LOCALE ? undefined : copy!.currentSourceHash })
      if (approved.ok) setFindings(approved.value.warnings)
      return approved
    },
    () => setMessage('Approved.'),
  )

  /** Nothing is published here: what would go out is read and shown first. */
  const publish = (withOthers: boolean) => {
    const ids = withOthers ? [productId, ...together.map((held) => held.holderId)] : [productId]
    if (!withOthers) setTogether([])
    run(() => getPublicationPlan(ids), (plans) => setPublishing({ ids, plans, again: null }))
  }

  const confirmPublish = () => {
    if (!publishing) return
    const { ids, plans } = publishing
    type Answer = { published: Published[] | null; fresh: PublicationPlan[]; why: string }
    run(
      async (): Promise<CopyResult<Answer>> => {
        const published = await publishProductAction(ids, Object.fromEntries(plans.map((plan) => [plan.productId, plan.token])))
        if (published.ok) return { ok: true, value: { published: published.value, fresh: [], why: '' } }
        if (published.code !== 'conflict') return published
        // A product changed since the list was read: it is read again and shown again.
        const fresh = await getPublicationPlan(ids)
        return fresh.ok ? { ok: true, value: { published: null, fresh: fresh.value, why: published.message } } : fresh
      },
      ({ published, fresh, why }) => {
        if (!published) return setPublishing({ ids, plans: fresh, again: why })
        setPublishing(null)
        setTogether([])
        setMessage(publishedText(published, plans, productId))
      },
      (result) => {
        setPublishing(null)
        refused(result)
      },
    )
  }

  const askTakeOff = () => {
    const each = locale
    // Read now, so that what the confirmation lists is what goes out: the token holds the click to it (R298).
    run(() => getTakeOffPlan({ productId, locale: each }), (plan) => setTakeOff({ locale: each, ...plan, again: null }))
  }

  const confirmTakeOff = () => {
    if (!takeOff) return
    const { locale: off, token } = takeOff
    type Answer = { taken: TakenOff; fresh: null } | { taken: null; fresh: TakeOffPlan; why: string }
    run(
      async (): Promise<CopyResult<Answer>> => {
        const taken = await takeLanguageOffPublication({ productId, locale: off, expected: token })
        if (taken.ok) return { ok: true, value: { taken: taken.value, fresh: null } }
        if (taken.code !== 'conflict') return taken
        // The product changed since the dialog was read: it is read again and shown again.
        const fresh = await getTakeOffPlan({ productId, locale: off })
        return fresh.ok ? { ok: true, value: { taken: null, fresh: fresh.value, why: taken.message } } : fresh
      },
      (answer) => {
        if (!answer.taken) return setTakeOff({ locale: off, ...answer.fresh, again: answer.why })
        const { taken } = answer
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

  const showInLists = (shown: boolean) => run(() => setShownInShopLists(productId, shown), () => setMessage(`${shown ? 'Shown in shop lists.' : 'Kept out of shop lists.'} The page follows at the next publication.`))

  const unlock = () => restate(
    (at, expectedVersion) => unlockProductCopyForImport({ productId, locale: at, expectedVersion }),
    () => setMessage('Given back to the import: the next run brings the shop\'s text.'),
  )

  const boxOf = (item: MediaItem): MediaBox => (item.kind !== 'image' ? 'download' : item.id === images[0]?.id ? 'picture' : 'gallery')
  const refusedMedia = (from: MediaBox) => (result: CopyRefusal) => {
    setMediaError({ from, message: result.message })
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
    if (value === stored && !pending) forget(key)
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
        // What was typed while it ran stays, over the text that is stored now.
        setMediaDrafts((current) => {
          const rest = { ...current }
          if (rest[key]?.value === typed.value) delete rest[key]
          else if (rest[key]) rest[key] = { base: typed.value, value: rest[key].value }
          return rest
        })
        setMessage('Saved.')
      },
      refusedMedia(boxOf(item)),
    )
  }
  const order = (from: MediaBox) => (ids: string[], movedId: string) => run(
    () => reorderProductMedia(productId, ids, editor.media.version),
    () => {
      router.refresh()
      setMoved(movedText(editor.media.items, ids, movedId))
    },
    refusedMedia(from),
  )
  const remove = (from: MediaBox) => (item: MediaItem) => run(
    () => deleteProductMedia(productId, item.id),
    () => setMediaDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(`${item.id}:`)))),
    refusedMedia(from),
  )
  const upload = (from: MediaBox, file: File) => run(
    async (): Promise<CopyResult<null>> => {
      const form = new FormData()
      form.set('productId', productId)
      form.set('kind', from === 'download' ? 'download' : 'image')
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
    refusedMedia(from),
  )

  const draftAttribute = (attributeId: string, next: AttributeDraft | undefined) => setAttributeDrafts((current) => {
    const rest = { ...current }
    if (next) rest[attributeId] = next
    else delete rest[attributeId]
    return rest
  })
  const saveAttribute = (attributeId: string, entries: AttributeAssignmentInput[], loaded: AttributeAssignmentInput[]) => {
    const sent = attributeDrafts[attributeId]
    setAttributeError(null)
    run(
      async (): Promise<CopyResult<null>> => {
        const saved = await setProductAttributes(productId, entries, loaded)
        return saved.ok ? { ok: true, value: null } : { ok: false, code: saved.code === 'conflict' ? 'conflict' : 'invalid', message: saved.message }
      },
      () => {
        // What was typed while it ran stays, over what is stored now.
        setAttributeDrafts((current) => {
          const rest = { ...current }
          const typed = rest[attributeId]
          if (typed === sent) delete rest[attributeId]
          else if (typed) rest[attributeId] = { ...typed, base: entries }
          return rest
        })
        router.refresh()
        setMessage('Saved.')
      },
      (result) => {
        setAttributeError(result.message)
        if (result.code === 'conflict') router.refresh()
      },
    )
  }

  const section = { fields, onChange: edit, readOnly, disabled: inConflict }
  const media = {
    // A picture just put into a text that is not saved yet counts as shown, as one the stored texts show does.
    items: editor.media.items.map((item) => {
      const typed = SHOP_LOCALES.filter((each) => item.publicUrl && [draftOf(each)?.fields.description, draftOf(each)?.fields.shortDescription].some((value) => value?.includes(item.publicUrl!)))
      return typed.length === 0 ? item : { ...item, textIn: SHOP_LOCALES.filter((each) => typed.includes(each) || item.textIn?.includes(each)) }
    }),
    locale,
    drafts: mediaDrafts,
    filesReadOnly: editor.masters.media !== 'ims',
    pending,
    onText: typeMediaText,
    onSaveText: saveMediaText,
    message: pending ? null : (moved ?? message),
    failure: error,
    onOpen: () => {
      // What was said before the dialog was opened stays on the page, and is not said again in the dialog.
      setQuiet(true)
    },
    quiet,
  }
  const mediaOf = (from: MediaBox) => ({
    ...media,
    error: mediaError?.from === from ? mediaError.message : null,
    onOrder: order(from),
    onDelete: remove(from),
    textsReadOnly: readOnly.has(from === 'download' ? 'media.title' : 'media.alt'),
    onUpload: (file: File) => upload(from, file),
  })

  const notes = (names: readonly string[]) => boxNotes(names, { fields, stored: fieldsOfCopy(copy), typed: Boolean(draft) && !waitingForSave, refused: refusedIn, findings })
  const images = editor.media.items.filter((item) => item.kind === 'image')
  const boxed = (box: 'picture' | 'gallery') => pictureNotes(box, { items: editor.media.items, locale, drafts: mediaDrafts, refused: mediaError?.from === box, findings })
  const downloadNotes = [
    editor.media.items.some((item) => item.kind === 'download' && Object.keys(mediaDrafts).some((key) => key.startsWith(`${item.id}:`))) ? 'not saved' : null,
    mediaError?.from === 'download' ? 'refused' : null,
  ].filter((note): note is string => note !== null)
  const textPictures = images.map((item) => ({ id: item.id, name: item.name, alt: item.alt[locale] ?? '', thumb: thumbnail(item), src: item.publicUrl }))
  const refusedBox = (id: string, title: string, reason: string | undefined) => <Box id={id} title={title}><p className="text-sm text-muted-foreground">{reason}</p></Box>
  const ruleNotes = [discontinuedChanged(rulePick, editor.discontinued) ? 'not saved' : null, discontinuedProblem(editor.discontinued) ? 'to put right' : null].filter((note): note is string => note !== null)

  return (
    <div id="product-editor" inert={!started} aria-busy={!started || undefined} className={started ? undefined : 'cursor-progress opacity-60'}>
      <LanguageRoot value={locale} onValueChange={(value) => choose(value as ShopLocale)}>
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:grid-rows-[auto_1fr]">
          <div className="space-y-4 lg:col-start-2 lg:row-start-1">
            <LanguageBox locale={locale} onChange={choose} copies={editor.copies} unsaved={unsaved.languages} reviewOf={reviewScreen ? productId : undefined} />
            <PublishBar
              key={locale}
              editor={editor}
              locale={locale}
              unsaved={unsaved.page}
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
              onReturnToDraft={returnToDraft}
              checked={checked}
              onChecked={setChecked}
              onMarkChecked={markChecked}
              onPublish={publish}
              onAskTakeOff={askTakeOff}
              onTakeOff={confirmTakeOff}
              onCancelTakeOff={() => setTakeOff(null)}
              onHidden={hide}
              onShown={showInLists}
              onUnlock={unlock}
            />
          </div>

          <LanguagePanel value={locale} className="min-w-0 lg:col-start-1 lg:row-span-2 lg:row-start-1">
            {/* Keyed by language: a text field keeps its undo history, which must not cross into another language. */}
            <div key={locale} className="space-y-4">
              {inConflict && draft ? (
                <ConflictPanel rows={differences(draft.fields, fieldsOfCopy(copy))} onKeep={() => { setDraft(locale, rebased(draft, copy)); setError(null) }} onTakeStored={() => { setDraft(locale, undefined); setError(null) }} />
              ) : null}
              <NameAndAddress {...section} shopHost={editor.shopHost} />
              <Box id="description" title="Product description" notes={notes(['description'])}>
                <RichTextField id="field-description" label="Product description" tables pictures={textPictures} language={LANGUAGE_NAMES[locale]} value={fields.description ?? ''} disabled={inConflict || readOnly.has('description')} onChange={(description) => edit({ ...fields, description: description || null })} />
              </Box>
              <ProductData
                tabs={[
                  { id: 'product', label: 'From the product tab', content: <FromProductPanel product={editor.product} data={editor.data} currency={currency} /> },
                  {
                    id: 'seo', label: 'Search engines (SEO)', notes: notes(['seo']),
                    content: <SeoPanel {...section} shopHost={editor.shopHost} findings={findings} pictures={images.map((item) => ({ id: item.id, label: item.alt[locale] || item.name, src: thumbnail(item) }))} />,
                  },
                  { id: 'specs', label: 'Specifications', notes: notes(['specs']), content: <SectionSpecs {...section} /> },
                  {
                    id: 'attributes', label: 'Attributes', notes: [attributesTyped ? 'not saved' : null, attributeError ? 'refused' : null].filter((note): note is string => note !== null),
                    content: taxonomy
                      ? <AttributesPanel taxonomy={taxonomy} locale={locale} drafts={attributeDrafts} onDraft={draftAttribute} pending={pending} readOnly={editor.masters.taxonomy !== 'ims'} error={attributeError} onSave={saveAttribute} />
                      : <p className="text-sm text-muted-foreground">{taxonomyRefused}</p>,
                  },
                  { id: 'downloads', label: 'Downloads', notes: downloadNotes, content: <SectionMedia {...mediaOf('download')} /> },
                  {
                    id: 'discontinued', label: 'When discontinued', notes: ruleNotes,
                    content: (
                      <DiscontinuedRuleForm
                        editor={editor}
                        pick={rulePick}
                        onPick={setRulePick}
                        pending={pending}
                        onSave={(rule, successorProductId) => {
                          const sent = rulePick
                          run(() => setDiscontinuedRule({ productId, rule, successorProductId }), () => {
                            // What was chosen while it ran stays.
                            setRulePick((current) => pickAfterSave(current, sent))
                            setMessage('Saved.')
                          })
                        }}
                      />
                    ),
                  },
                ]}
              />
              <Box id="short" title="Product short description" notes={notes(['shortDescription'])}>
                <RichTextField id="field-short-description" label="Product short description" value={fields.shortDescription ?? ''} disabled={inConflict || readOnly.has('shortDescription')} onChange={(shortDescription) => edit({ ...fields, shortDescription: shortDescription || null })} />
              </Box>
            </div>
          </LanguagePanel>

          <div className="space-y-4 lg:col-start-2 lg:row-start-2">
            <Box id="picture" title="Product picture" notes={boxed('picture')}><ProductPicture {...mediaOf('picture')} /></Box>
            <Box id="gallery" title="Gallery" count={Math.max(0, images.length - 1)} notes={boxed('gallery')}><Gallery {...mediaOf('gallery')} /></Box>
            {categories ? <ProductCategories productId={productId} readOnly={editor.masters.taxonomy !== 'ims'} {...categories} /> : refusedBox('categories', 'Categories', categoriesRefused)}
            {taxonomy ? <ProductTags productId={productId} tags={taxonomy.tags} selected={taxonomy.tagIds} readOnly={editor.masters.taxonomy !== 'ims'} /> : refusedBox('tags', 'Tags', taxonomyRefused)}
            {taxonomy ? <ProductBrand productId={productId} brands={taxonomy.brands} brandId={taxonomy.brandId} readOnly={editor.masters.taxonomy !== 'ims'} /> : refusedBox('brand', 'Brand', taxonomyRefused)}
          </div>
        </div>
        <p role="status" className="sr-only">{moved}</p>
        <PublishDialog plans={publishing?.plans ?? null} again={publishing?.again ?? null} pending={pending} onPublish={confirmPublish} onCancel={() => setPublishing(null)} />
      </LanguageRoot>
    </div>
  )
}
