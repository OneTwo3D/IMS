'use client'

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'

import { approveTranslation, draftTranslationAgain, saveTranslation, sendTranslationBack } from '@/app/actions/product-translations'
import { ConflictPanel } from '@/components/inventory/editor/conflict-panel'
import {
  approveWarning, conflicting, copyNotes, copyState, differences, draftAfter, fieldsOfCopy, LANGUAGE_NAMES, plainRefusal, rebased, type Draft,
} from '@/components/inventory/editor/editor-model'
import { RichTextField } from '@/components/inventory/editor/rich-text-field'
import { NameAndAddress } from '@/components/inventory/editor/section-description'
import { thumbnail } from '@/components/inventory/editor/section-media'
import { SectionSpecs } from '@/components/inventory/editor/section-specs'
import { SeoPanel } from '@/components/inventory/editor/seo-panel'
import { useUnsavedWarning } from '@/components/inventory/editor/use-unsaved-warning'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Flag } from '@/components/ui/flag'
import { Input } from '@/components/ui/input'
import { ToneBadge } from '@/components/ui/status-badge'
import { sanitiseDescriptionHtml } from '@/lib/domain/product-master/copy/sanitise'
import { SOURCE_LOCALE, type CopyFields } from '@/lib/domain/product-master/copy/types'
import type { QaFinding } from '@/lib/domain/product-master/translate/qa'
import type { TranslationReview } from '@/lib/domain/product-master/translate/review'

import { fieldId, fieldLabel, listedFindings, mayApprove, readsAgain, reviewFields, typedPictureTexts, type ReviewField, type ReviewFieldKey, type TypedText } from './review-model'

const NO_ANSWER = 'The action did not get an answer in time. It may still finish on the server. Where you have been signed out, signing in again in another tab and repeating it here works.'
/** With something typed nothing is read again by itself: a read that fails, or one that ends at the sign-in page, would take the typed text with it. */
const NOT_READ = 'What is typed here is still here, and the page has not been read again.'
const READ = 'The page has been read again.'

/** As the editor's text field draws a formatted text. */
const FORMATTED = 'leading-relaxed [&_a]:underline [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:text-lg [&_h3]:font-semibold [&_h4]:font-semibold [&_img]:max-w-full [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_th]:border [&_th]:px-2 [&_ul]:list-disc [&_ul]:pl-6'

const NOTHING = <span className="text-muted-foreground">Empty</span>

/** One value, read only. A formatted text is cleaned again before it is shown, and its links open apart from this page. */
export function Value({ field, fields, lang }: { field: ReviewFieldKey; fields: CopyFields; lang: string }) {
  if (field === 'specs') {
    if (fields.specs.length === 0) return NOTHING
    return <ol lang={lang} className="space-y-1">{fields.specs.map((row, index) => <li key={index} className="wrap-anywhere"><span className="font-medium">{row.label}:</span> {row.value}</li>)}</ol>
  }
  const value = field === 'seo.titleOverride' ? fields.seo.titleOverride : field === 'seo.description' ? fields.seo.description : fields[field]
  if (!value) return NOTHING
  if (field !== 'shortDescription' && field !== 'description') return <p lang={lang} className="wrap-anywhere">{value}</p>
  const html = sanitiseDescriptionHtml(value).replace(/<a /g, '<a target="_blank" rel="noopener noreferrer" ')
  return <div lang={lang} className={`overflow-x-auto wrap-anywhere ${FORMATTED}`} dangerouslySetInnerHTML={{ __html: html }} />
}

/** English on the left, the other language on the right; under each other on a narrow screen. */
function Pair({ english, other, language }: { english: ReactNode; other: ReactNode; language: string }) {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="min-w-0 rounded-md border bg-muted/40 p-3"><p className="mb-1 text-xs font-semibold text-muted-foreground">English</p>{english}</div>
      <div className="min-w-0 rounded-md border p-3"><p className="mb-1 text-xs font-semibold text-muted-foreground">{language}</p>{other}</div>
    </div>
  )
}

function Marks({ field }: { field: ReviewField }) {
  return (
    <span className="ml-2 inline-flex flex-wrap gap-1 align-middle font-normal">
      {field.changed === 'new' ? <ToneBadge tone="info">New</ToneBadge> : field.changed === 'changed' ? <ToneBadge tone="info">Differs from the published text</ToneBadge> : null}
      {field.englishChanged ? <ToneBadge tone="warning">English changed since the draft</ToneBadge> : null}
    </span>
  )
}

function Found({ findings }: { findings: readonly QaFinding[] }) {
  if (findings.length === 0) return null
  return (
    <ul className="space-y-1 text-sm">
      {findings.map((finding, index) => <li key={index}><ToneBadge tone="warning">Finding</ToneBadge> {finding.row ? `Row ${finding.row}: ` : ''}{finding.detail}</li>)}
    </ul>
  )
}

/** ONE TRANSLATION: the English beside the draft, what the checks found, and what can be done with it. */
export function ReviewItem({ review, onDone }: { review: TranslationReview; onDone: (said: string) => void }) {
  const router = useRouter()
  const { editor, locale, published, proposals, refused, held } = review
  const productId = editor.product.id
  const copy = editor.copies[locale]!
  const english = editor.copies[SOURCE_LOCALE]
  const language = LANGUAGE_NAMES[locale]
  const readOnly = new Set(editor.readOnly[locale].fields)
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [editing, setEditing] = useState(false)
  /** What is typed into a proposed picture text, by picture and kind. */
  const [typed, setTyped] = useState<Record<string, TypedText>>({})
  /** The version whose findings the person has ticked as looked at. */
  const [accepted, setAccepted] = useState<number | null>(null)
  const [pending, startTransition] = useTransition()
  const [running, setRunning] = useState<'approve' | 'save' | 'back' | 'draft' | null>(null)
  const busy = useRef(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [asking, setAsking] = useState<'draft' | 'back' | 'read' | null>(null)
  /** An action got no answer while something was typed, so the page has not been read since. */
  const [unread, setUnread] = useState(false)

  const inConflict = conflicting(draft, copy)
  const fields = draft?.fields ?? fieldsOfCopy(copy)
  const unsaved = draft !== undefined || Object.keys(typed).length > 0
  useUnsavedWarning(unsaved)
  // For the answer of an action, which comes after the render that started it.
  const unsavedNow = useRef(unsaved)
  useEffect(() => {
    unsavedNow.current = unsaved
  }, [unsaved])

  const textPictures = editor.media.items.filter((item) => item.kind === 'image')
  const rows = english ? reviewFields({ english, draft: copy, published, changedSourceFields: copy.stale ? copy.changedSourceFields : [], findings: copy.findings }) : []
  const findings = listedFindings(copy.findings, [...proposals, ...refused], editing)
  const pictureTexts = typedPictureTexts(typed, proposals)
  const open = copy.findings.length > 0
  const approved = copy.state === 'APPROVED'
  const warning = approveWarning(editor, locale)
  const proposalKey = (mediaId: string, field: string) => `${mediaId} ${field}`

  /** One action at a time, also against a second click before the button is drawn disabled. */
  function run<T>(which: NonNullable<typeof running>, action: () => Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }>, done: (value: T) => void) {
    if (busy.current) return
    busy.current = true
    setRunning(which)
    setMessage(null)
    setError(null)
    setUnread(false)
    startTransition(async () => {
      try {
        const result = await action()
        if (result.ok) done(result.value)
        else {
          setError(result.code === 'invalid' ? plainRefusal(result.message) : result.message)
          // The data may have moved under the screen: it is read again, and what is typed stays.
          if (readsAgain(result.code)) router.refresh()
        }
      } catch {
        const kept = unsavedNow.current
        setError(`${NO_ANSWER} ${kept ? NOT_READ : READ}`)
        setUnread(kept)
        if (!kept) router.refresh()
      } finally {
        busy.current = false
        setRunning(null)
      }
    })
  }
  const at = { productId, locale, expectedVersion: copy.version }

  const approve = () => run(
    'approve',
    () => approveTranslation({
      ...at, sourceHash: copy.currentSourceHash, acceptFindings: open && accepted === copy.version,
      mediaTexts: proposals.map(({ mediaId, field, text }) => ({ mediaId, field, text: pictureTexts.current[proposalKey(mediaId, field)] ?? text })),
    }),
    (approved) => {
      setTyped({})
      const skipped = approved.skippedMediaTexts.map(({ mediaId, field }) => `${field === 'alt' ? 'alt text' : 'title'} of ${proposals.find((each) => each.mediaId === mediaId)?.name ?? 'a file that is gone'}`)
      onDone(`Approved the ${language} text of ${english?.name ?? editor.product.name}.${skipped.length > 0 ? ` Not written, because the picture, the download or its English text changed meanwhile: ${skipped.join(', ')}.` : ''}`)
    },
  )
  const back = () => run('back', () => sendTranslationBack(at), () => {
    setTyped({})
    setDraft(undefined)
    onDone(`Sent back the ${language} text of ${english?.name ?? editor.product.name}.`)
  })
  const again = () => run('draft', () => draftTranslationAgain(at), () => {
    setTyped({})
    setDraft(undefined)
    setEditing(false)
    setMessage('A new draft is in place.')
  })
  const save = () => {
    if (!draft || inConflict) return
    run('save', () => saveTranslation({ productId, locale, expectedVersion: draft.baseVersion, fields: draft.fields, sourceHash: draft.sourceHash }), (saved) => {
      setDraft(undefined)
      setEditing(false)
      setMessage(!saved.unchanged ? 'Saved as your own text. It waits here for approval.'
        : saved.state === 'APPROVED' ? 'No text had changed, so nothing was saved; the text stays approved.' : 'No text had changed, so nothing was saved. The text waits here for approval.')
    })
  }
  const edit = (next: CopyFields) => setDraft((current) => draftAfter(current, copy, english, next))
  const section = { fields, onChange: edit, readOnly, disabled: inConflict }

  /** The right-hand side of a field while it is edited. */
  function editorOf(field: ReviewFieldKey): ReactNode {
    if (field === 'name' || field === 'slug') return <NameAndAddress {...section} shopHost={editor.shopHost} narrow />
    if (field === 'specs') return <SectionSpecs {...section} narrow />
    if (field === 'shortDescription' || field === 'description') {
      const label = field === 'description' ? 'Product description' : 'Product short description'
      const pictures = textPictures.map((item) => ({ id: item.id, name: item.name, alt: item.alt[locale] ?? '', thumb: thumbnail(item), src: item.publicUrl }))
      return <RichTextField id={`field-${field}`} label={label} tables={field === 'description'} pictures={field === 'description' ? pictures : undefined} language={language} value={fields[field] ?? ''} disabled={inConflict || readOnly.has(field)} onChange={(value) => edit({ ...fields, [field]: value || null })} />
    }
    return <SeoPanel {...section} shopHost={editor.shopHost} findings={[]} pictures={textPictures.map((item) => ({ id: item.id, label: item.alt[locale] || item.name, src: thumbnail(item) }))} />
  }
  // While editing, the address stands with the name and every search field in one block.
  const shown = !editing ? rows : rows.filter((row) => row.field !== 'slug' && row.field !== 'seo.description' && row.field !== 'seo.titleOverride')
  const searchRows = rows.filter((row) => row.field.startsWith('seo.'))

  return (
    <article aria-labelledby="review-item-title" className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <h2 id="review-item-title" tabIndex={-1} className="flex flex-wrap items-center gap-3 text-lg font-semibold">
          <Flag locale={locale} className="h-5 w-8" />
          <span>{language}</span>
          <ProductIdentity name={english?.name ?? editor.product.name} sku={editor.product.sku} />
        </h2>
        <ToneBadge tone={copyState(copy).tone}>{copyState(copy).text}</ToneBadge>
      </header>

      <div className="space-y-1 text-sm">
        {copyNotes(copy).map((note) => <p key={note.text}><ToneBadge tone={note.tone}>Note</ToneBadge> {note.text}</p>)}
        {copy.stale ? null : <p className="text-muted-foreground">The English text has not changed since this translation was made.</p>}
        {published ? null : <p className="text-muted-foreground">The published page has no {language} text yet.</p>}
        {!english ? <p role="alert">There is no English copy to compare with.</p> : null}
      </div>

      {findings.length > 0 ? (
        <section aria-labelledby="review-findings-title" className="rounded-lg border border-border bg-warning-soft p-3 text-warning-ink">
          <h3 id="review-findings-title" className="text-sm font-semibold">{findings.length} {findings.length === 1 ? 'finding' : 'findings'} of the checks</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {findings.map((finding) => (
              <li key={finding.key}>
                <a className="font-medium underline" href={finding.href} onClick={(event) => {
                  event.preventDefault()
                  const target = document.getElementById(finding.href.slice(1))
                  target?.closest('details')?.setAttribute('open', '')
                  target?.scrollIntoView({ block: 'center' })
                  target?.focus()
                }}>{finding.where}</a>: {finding.detail}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {inConflict && draft ? <ConflictPanel rows={differences(draft.fields, fieldsOfCopy(copy))} onKeep={() => setDraft(rebased(draft, copy))} onTakeStored={() => setDraft(undefined)} /> : null}

      {shown.map((row) => {
        const body = (
          <div className="space-y-2">
            <Pair language={language} english={<Value field={row.field} fields={english!} lang="en" />} other={editing ? editorOf(row.field) : <Value field={row.field} fields={copy} lang={locale} />} />
            <Found findings={row.findings} />
            {published ? (
              <details className="text-sm">
                <summary className="min-h-6 cursor-pointer underline">Published now: {fieldLabel(row.field)}</summary>
                <div className="mt-1 rounded-md border p-3"><Value field={row.field} fields={published} lang={locale} /></div>
              </details>
            ) : null}
          </div>
        )
        return row.folded && !editing ? (
          <details key={row.field} id={fieldId(row.field)} tabIndex={-1} className="rounded-lg border bg-card p-3">
            <summary className="min-h-6 cursor-pointer text-sm font-semibold">{fieldLabel(row.field)}<span className="font-normal text-muted-foreground">: unchanged from what is published</span></summary>
            <div className="mt-2">{body}</div>
          </details>
        ) : (
          <section key={row.field} id={fieldId(row.field)} tabIndex={-1} aria-label={fieldLabel(row.field)} className="space-y-2 rounded-lg border bg-card p-3">
            <h3 className="text-sm font-semibold">{fieldLabel(row.field)}<Marks field={row} /></h3>
            {body}
          </section>
        )
      })}
      {editing && english ? (
        <section id={fieldId('seo.titleOverride')} tabIndex={-1} aria-label="Search engines (SEO)" className="space-y-2 rounded-lg border bg-card p-3">
          <h3 className="text-sm font-semibold">Search engines (SEO)</h3>
          <Pair
            language={language}
            english={(
              <dl className="space-y-2">
                {(['seo.titleOverride', 'seo.description'] as const).map((field) => <div key={field}><dt className="text-xs font-medium">{fieldLabel(field)}</dt><dd><Value field={field} fields={english} lang="en" /></dd></div>)}
              </dl>
            )}
            other={editorOf('seo.titleOverride')}
          />
          <Found findings={searchRows.flatMap((row) => row.findings)} />
        </section>
      ) : null}

      {editing ? (
        <p className="text-sm text-muted-foreground">
          A field that is empty in both languages is not shown here. The <Link className="underline" href={`/inventory/${productId}/editor`}>Webshop tab of the product</Link> has every field.
        </p>
      ) : null}

      {proposals.length > 0 || refused.length > 0 || pictureTexts.outdated.length > 0 || copy.findings.some((finding) => finding.mediaId) ? (
        <section id="review-media" tabIndex={-1} aria-labelledby="review-media-title" className="space-y-3 rounded-lg border bg-card p-3">
          <h3 id="review-media-title" className="text-sm font-semibold">Picture texts and download titles</h3>
          <p className="text-sm text-muted-foreground">Proposed with this draft. An approval on this screen writes each to its picture or download where that still has no text; an emptied box is not written.</p>
          <ul className="space-y-3">
            {proposals.map((proposal) => {
              const key = proposalKey(proposal.mediaId, proposal.field)
              const label = `${language} ${proposal.field === 'alt' ? 'alt text' : 'title'} of ${proposal.name}`
              return (
                <li key={key} id={`review-media-${proposal.mediaId}`} tabIndex={-1} className="flex flex-wrap items-start gap-3">
                  {proposal.thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={proposal.thumb} alt="" width={64} height={64} className="h-16 w-16 shrink-0 rounded border bg-muted object-contain" />
                  ) : null}
                  <div className="min-w-0 flex-1 basis-64 space-y-1 text-sm">
                    <p className="wrap-anywhere"><span className="text-muted-foreground">English:</span> <span lang="en">{proposal.source}</span></p>
                    <label className="block">
                      <span className="wrap-anywhere">{label}</span>
                      <Input lang={locale} className="mt-1" maxLength={500} value={pictureTexts.current[key] ?? proposal.text} disabled={approved || pending || pictureTexts.outdated.some((each) => each.key === key)} onChange={(event) => setTyped((current) => {
                        const next = { ...current, [key]: { text: event.target.value, over: proposal.text, name: label } }
                        if (event.target.value === proposal.text) delete next[key]
                        return next
                      })} />
                    </label>
                    <Found findings={copy.findings.filter((finding) => finding.mediaId === proposal.mediaId)} />
                  </div>
                </li>
              )
            })}
            {refused.map((each) => (
              <li key={`${each.mediaId} ${each.field}`} id={`review-media-${each.mediaId}`} tabIndex={-1} className="flex flex-wrap items-start gap-3">
                {each.thumb ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={each.thumb} alt="" width={64} height={64} className="h-16 w-16 shrink-0 rounded border bg-muted object-contain" />
                ) : null}
                <div className="min-w-0 flex-1 basis-64 space-y-1 text-sm">
                  <p className="wrap-anywhere">{language} {each.field === 'alt' ? 'alt text' : 'title'} of {each.name}</p>
                  <p className="text-muted-foreground">{each.stale ? 'The proposal no longer applies.' : 'No text is proposed for it.'}</p>
                  <Found findings={copy.findings.filter((finding) => finding.mediaId === each.mediaId)} />
                </div>
              </li>
            ))}
          </ul>
          {pictureTexts.outdated.length > 0 ? (
            <div role="alert" className="rounded-md border bg-warning-soft p-3 text-sm text-warning-ink">
              <ul className="space-y-2">
                  {pictureTexts.outdated.map((each) => (
                  <li key={each.key} className="space-y-1">
                    <p className="wrap-anywhere">
                      {each.name}: <q lang={locale}>{each.text}</q> was typed over a proposal that has {each.proposal === null ? 'gone' : 'changed'}. It is not applied, and approval waits until it is used or dropped.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {each.proposal === null ? null : <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setTyped((current) => ({ ...current, [each.key]: { text: each.text, over: each.proposal!, name: each.name } }))}>Use what was typed</Button>}
                      <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setTyped((current) => {
                        const next = { ...current }
                        delete next[each.key]
                        return next
                      })}>Drop what was typed</Button>
                    </div>
                  </li>
                  ))}
              </ul>
          </div>
          ) : null}
        </section>
      ) : null}

      <section aria-label="Decision" className="space-y-3 rounded-lg border bg-card p-3">
        {open && !approved ? (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-5 w-5" checked={accepted === copy.version} onChange={(event) => setAccepted(event.target.checked ? copy.version : null)} />
            The findings above have been looked at, and the text is approved with them
          </label>
        ) : null}
        {warning && !approved ? <p id="approve-warning" className="text-sm">{warning}</p> : null}
        <div className="flex flex-wrap gap-2">
          {approved ? null : (
            <Button type="button" disabled={!mayApprove({ pending, editing, english: Boolean(english), outdated: pictureTexts.outdated.length, open, accepted, version: copy.version })} aria-describedby={warning ? 'approve-warning' : undefined} onClick={approve}>
              {running === 'approve' ? 'Approving…' : 'Approve'}
            </Button>
          )}
          {editing ? (
            <>
              <Button type="button" disabled={pending || !draft || inConflict} onClick={save}>{running === 'save' ? 'Saving…' : 'Save'}</Button>
              <Button type="button" variant="outline" disabled={pending} onClick={() => { setDraft(undefined); setEditing(false) }}>Stop editing, discard changes</Button>
            </>
          ) : <Button type="button" variant="outline" disabled={pending} onClick={() => setEditing(true)}>Edit</Button>}
          {copy.state === 'DRAFT' || approved ? null : <Button type="button" variant="outline" disabled={pending || editing} onClick={() => (pictureTexts.names.length > 0 ? setAsking('back') : back())}>{running === 'back' ? 'Sending back…' : 'Send back'}</Button>}
          <Button type="button" variant="outline" disabled={pending || editing || held !== null || editor.masters.translations !== 'ims'} aria-describedby={held ? 'draft-held' : undefined} onClick={() => setAsking('draft')}>
            {running === 'draft' ? 'Drafting, which can take a few minutes…' : 'Draft again'}
          </Button>
        </div>
        {held ? <p id="draft-held" className="text-sm text-muted-foreground">{held}</p> : null}
        {!held && english && english.state !== 'APPROVED' ? <p className="text-sm text-muted-foreground">The English text is not approved. A new draft is made from it as it stands.</p> : null}
        {editor.masters.translations !== 'ims' ? <p className="text-sm text-muted-foreground">WooCommerce is the master of translations, so no text is changed or drafted here.</p> : null}
        <p className="text-sm">
          Approving does not publish. The page changes when the product is published in the <Link className="underline" href={`/inventory/${productId}/editor#box-publish-title`}>publish box of the Webshop tab</Link>.
        </p>
        <p role="status" aria-live="polite" className="text-sm empty:sr-only">{message}</p>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {unread ? <Button type="button" variant="outline" disabled={pending} onClick={() => setAsking('read')}>Read the page again</Button> : null}
      </section>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(next) => { if (!next) setAsking(null) }}
        title={asking === 'read' ? 'Read the page again?' : asking === 'back' ? 'Send this translation back?' : 'Draft this translation again?'}
        description={asking === 'read' ? <p>Where the server cannot be reached, or you have been signed out, the page is left and what is typed here and not saved is lost.</p> : (
          <>
            {asking === 'back'
              ? <p>The {language} text is set back to draft.</p>
              : <p>The present {language} text is replaced by a new machine draft, which waits here for approval. It is paid for out of the day’s translation budget.{english && english.state !== 'APPROVED' ? ' The English text is not approved; the draft is made from it as it stands.' : ''}</p>}
            {pictureTexts.names.length > 0 ? <p className="wrap-anywhere">What was typed here and is not saved will be lost: {pictureTexts.names.join(', ')}.</p> : null}
          </>
        )}
        confirmLabel={asking === 'read' ? 'Read again' : asking === 'back' ? 'Send back' : 'Draft again'}
        onConfirm={() => {
          const which = asking
          setAsking(null)
          if (which === 'back') back()
          else if (which === 'draft') again()
          else {
            setUnread(false)
            setError(null)
            router.refresh()
          }
        }}
      />
    </article>
  )
}
