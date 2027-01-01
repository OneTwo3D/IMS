'use client'

import { useRef, useState } from 'react'
import { Eye } from 'lucide-react'

import { ProductIdentity } from '@/components/inventory/product-identity'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ToneBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import type { PublicationDifference } from '@/lib/domain/product-master/copy/publish'
import type { AddressTaken, ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { Box, reveal } from './box'
import { PreviewFrame } from './preview-frame'

import { allWoo, approveWarning, canTakeOff, canUnlock, copyNotes, copyState, FIELD_LABELS, LANGUAGE_NAMES, findingField, readOnlyNames, waitingChanges, type Finding } from './editor-model'

/** What the dialog before a language is taken off shows. `again`: why it is shown a second time. */
export type TakeOff = { locale: ShopLocale; waiting: PublicationDifference | null; token: string; again: string | null }

export type PublishBarProps = {
  editor: ProductEditor
  locale: ShopLocale
  /** Something on the page is not saved: nothing is approved or published over it. */
  unsaved: boolean
  /** This language has something typed that can be saved. */
  canSave: boolean
  pending: boolean
  message: string | null
  error: string | null
  /** Of the last approval: what blocked it, or what it warns of. */
  findings: readonly Finding[]
  /** Products whose published page holds an address this one wants: published together. */
  together: readonly AddressTaken[]
  takeOff: TakeOff | null
  onSave: () => void
  onSubmit: () => void
  onApprove: () => void
  onReturnToDraft: () => void
  /** A person's tick that the translation on screen was checked against the English text. Never ticked when the page is opened. */
  checked: boolean
  onChecked: (checked: boolean) => void
  onMarkChecked: () => void
  onPublish: (withOthers: boolean) => void
  onAskTakeOff: () => void
  onTakeOff: () => void
  onCancelTakeOff: () => void
  onHidden: (hidden: boolean) => void
  onShown: (shown: boolean) => void
  onUnlock: () => void
}

/** At most this many products are published at once (copy/publish.ts). */
const MAX_TOGETHER = 50

/** A button keeps the focus while the action it started runs, and where it has nothing to do afterwards. */
const KEEP = { focusableWhenDisabled: true, className: 'aria-disabled:pointer-events-none aria-disabled:opacity-50' } as const

/** Where the product stands, and what can be done with the language on screen. */
export function PublishBar(props: PublishBarProps) {
  const { editor, locale, unsaved, pending } = props
  const copy = editor.copies[locale]
  const state = copyState(copy)
  const language = LANGUAGE_NAMES[locale]
  const waiting = waitingChanges(editor.changesWaiting)
  const publication = editor.publication
  const publishable = waiting.publishable && !editor.component
  const warning = approveWarning(editor, locale)
  const readOnly = editor.readOnly[locale]
  const [confirm, setConfirm] = useState<'hide' | 'unlock' | 'approve' | null>(null)
  const [previewing, setPreviewing] = useState(false)
  /** The switch was pressed while another change was being saved. */
  const [ignored, setIgnored] = useState('')
  const previewTitle = useRef<HTMLHeadingElement>(null)
  const formatDateTime = useFormatDateTime()
  const changedEnglish = copy?.changedSourceFields?.map((field) => FIELD_LABELS[field] ?? field).join(', ')
  const idle = !pending && !unsaved
  const off = props.takeOff
  const offWaiting = off ? waitingChanges(off.waiting, off.locale) : null

  const blocking = props.findings.filter((finding) => finding.severity === 'block').length
  const warnings = props.findings.length - blocking
  const notes = [props.error ? 'refused' : null, blocking > 0 ? 'blocked by a check' : null, unsaved ? 'not saved' : null].filter((note): note is string => note !== null)
  const row = 'flex flex-wrap items-center justify-between gap-2'

  return (
    <Box id="publish" title="Publish" notes={notes}>
      <div className="space-y-3">
        <div className={row}>
          <Button type="button" size="sm" variant="outline" onClick={() => setPreviewing(true)}><Eye aria-hidden="true" />Preview</Button>
          <Button type="button" size="sm" variant="outline" aria-label={`Save draft (${language})`} {...KEEP} disabled={pending || !props.canSave} onClick={props.onSave}>Save draft</Button>
        </div>

        <dl className="space-y-1 text-sm">
          <div className={row}><dt>State</dt><dd><ToneBadge tone={state.tone}>{state.text}</ToneBadge></dd></div>
          <div className={row}><dt>Webshop page</dt><dd>{publication ? <ToneBadge tone={editor.component ? 'neutral' : 'success'}>{`${editor.component ? 'Not shown' : 'Published'}, version ${publication.version}`}</ToneBadge> : <ToneBadge tone="neutral">Not published</ToneBadge>}</dd></div>
          {publication ? (
            <>
              <div className={row}><dt>Last published</dt><dd className="font-semibold">{formatDateTime(publication.publishedAt, { day: 'numeric', month: 'short', year: 'numeric' })}</dd></div>
              <div className={row}><dt>On the page</dt><dd className="text-muted-foreground">{publication.languages.map((each) => LANGUAGE_NAMES[each]).join(', ')}</dd></div>
            </>
          ) : null}
          <div className={row}>
            <dt>Shown in shop lists</dt>
            <dd>
              {editor.masters.content === 'ims'
                ? <Switch aria-label="Shown in shop lists" checked={editor.product.catalogueVisible} onCheckedChange={(shown) => {
                    setIgnored(pending ? 'Shop lists not changed, because the last change was still being saved. It can be changed again.' : '')
                    if (!pending) props.onShown(shown)
                  }} />
                : <span className="font-semibold">{editor.product.catalogueVisible ? 'Yes' : 'No'}</span>}
            </dd>
          </div>
          {editor.masters.content === 'ims' ? null : <p className="text-muted-foreground">Read only: WooCommerce is the master of whether shop lists show the product (group content).</p>}
          <div className={row}>
            <dt>Checks</dt>
            <dd>
              {props.findings.length > 0
                ? <button type="button" className="underline" onClick={() => reveal('publish-findings')}>{blocking} blocking, {warnings} {warnings === 1 ? 'warning' : 'warnings'}</button>
                : <span className="text-muted-foreground">Run at approval</span>}
            </dd>
          </div>
        </dl>
        <p role="status" className="text-sm text-warning-ink empty:sr-only">{ignored}</p>
        <div className="flex flex-wrap gap-2 empty:hidden">
          {publishable ? <ToneBadge tone="warning">Changes waiting</ToneBadge> : null}
          {editor.hidden ? <ToneBadge tone="warning">Hidden by a person</ToneBadge> : null}
        </div>

        {copyNotes(copy).map((note) => (
          <p key={note.text} className="text-sm"><ToneBadge tone={note.tone}>Note</ToneBadge> {note.text}</p>
        ))}
        {publishable ? (
          <div className="text-sm">
            <p>Publishing would change:</p>
            <ul className="list-disc pl-5">{waiting.lines.map((line) => <li key={line}>{line}</li>)}</ul>
          </div>
        ) : null}
        {waiting.notes.map((note) => <p key={note} className="text-sm">{note}</p>)}
        {editor.notShown.length > 0 ? (
          <div className="text-sm">
            <p>The webshop does not show this product:</p>
            <ul className="list-disc pl-5">{editor.notShown.map((reason) => <li key={`${reason.code} ${reason.why}`}>{reason.why}</li>)}</ul>
          </div>
        ) : null}
        {editor.notSold ? <p className="text-sm">The webshop does not sell this product: {editor.notSold}.</p> : null}
        {readOnly.fields.length > 0 && readOnly.groups.length > 0 ? (
          <p className="text-sm text-muted-foreground">Read only here, because WooCommerce is the master of them: {readOnlyNames(readOnly.groups)}.{readOnly.note ? ` ${readOnly.note}` : ''}</p>
        ) : null}

        {copy?.stale ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="h-4 w-4" checked={props.checked} onChange={(event) => props.onChecked(event.target.checked)} />
              Checked against the English text
            </label>
            <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle || !props.checked} onClick={props.onMarkChecked}>Mark as checked</Button>
          </div>
        ) : null}
        {warning ? <p id="approve-warning" className="text-sm">{warning}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle || !copy || copy.state !== 'DRAFT'} onClick={props.onSubmit}>Send to review</Button>
          <Button type="button" size="sm" variant="outline" {...KEEP} aria-describedby={warning ? 'approve-warning' : undefined} disabled={!idle || !copy || (copy.state === 'APPROVED' && !copy.stale)} onClick={() => (copy?.stale ? setConfirm('approve') : props.onApprove())}>Approve</Button>
          {copy && copy.state !== 'DRAFT' ? <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle} onClick={props.onReturnToDraft}>Back to draft</Button> : null}
          {canTakeOff(editor, locale) ? <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle || allWoo(editor)} onClick={props.onAskTakeOff}>Take {language} off the page</Button> : null}
          {canUnlock(editor, locale) ? <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle} onClick={() => setConfirm('unlock')}>Give {language} back to the import</Button> : null}
        </div>
        {unsaved ? <p className="text-sm text-muted-foreground">Save what you typed before sending to review, approving or publishing.</p> : null}
        {allWoo(editor) ? <p className="text-sm text-muted-foreground">Nothing can be published from here while WooCommerce is the master of every group of product fields.</p> : null}

        <p aria-live="polite" role="status" className="text-sm">{props.message}</p>
        {props.error ? <p role="alert" className="text-sm text-destructive">{props.error}</p> : null}
        {props.findings.length > 0 ? (
          <ul id="publish-findings" tabIndex={-1} aria-label="Findings of the checks" className="space-y-1 text-sm">
            {props.findings.map((finding) => (
              <li key={`${finding.code} ${finding.detail}`}>
                <ToneBadge tone={finding.severity === 'block' ? 'danger' : 'warning'}>{finding.severity === 'block' ? 'Blocks approval' : 'Warning'}</ToneBadge> {finding.detail}{' '}
                <button type="button" className="underline" aria-label={`Go to the field: ${finding.detail}`} onClick={() => reveal(findingField(finding.code, { items: editor.media.items, locale }))}>Go to the field</button>
              </li>
            ))}
          </ul>
        ) : null}
        {props.together.length > 0 ? (
          <div className="space-y-2 rounded-md border p-3 text-sm">
            {props.together.map((held) => (
              <p key={held.holderId}>
                <a className="inline-block align-top underline" href={`/inventory/${held.holderId}/editor`}><ProductIdentity name={held.name} sku={held.sku} /></a> has the address {held.slug} in {LANGUAGE_NAMES[held.locale]} on its published page
                {held.shown ? ' and is shown.' : `. It is not shown (${held.notShown.map((reason) => reason.why).join(', ')}) and keeps the address.`}
              </p>
            ))}
            <p>Where the products have exchanged their addresses, publish them together.</p>
            {props.together.length < MAX_TOGETHER
              ? <Button type="button" size="sm" {...KEEP} disabled={!idle} onClick={() => props.onPublish(true)}>Publish together with {props.together.map((held) => `${held.name} (${held.sku})`).join(', ')}</Button>
              : <p>More than {MAX_TOGETHER} products cannot be published at once.</p>}
          </div>
        ) : null}

        <div className={`${row} border-t pt-3`}>
          {editor.hidden
            ? <Button type="button" size="sm" variant="outline" {...KEEP} disabled={!idle} onClick={() => props.onHidden(false)}>Show in the webshop again</Button>
            : <Button type="button" size="sm" variant="link" {...KEEP} className={`${KEEP.className} h-auto min-h-6 px-0 text-destructive underline`} disabled={!idle} onClick={() => setConfirm('hide')}>Hide from the webshop</Button>}
          <Button type="button" {...KEEP} disabled={!idle || allWoo(editor)} onClick={() => props.onPublish(false)}>Publish</Button>
        </div>
      </div>

      <Dialog open={previewing} onOpenChange={setPreviewing}>
        {/* The focus starts on the title, not in the frame: a key pressed inside the frame (Escape) never reaches the dialog. */}
        <DialogContent className="sm:max-w-3xl" initialFocus={previewTitle}>
          <DialogHeader>
            <DialogTitle ref={previewTitle} tabIndex={-1}>Preview, {language}</DialogTitle>
          </DialogHeader>
          <PreviewFrame productId={editor.product.id} locale={locale} version={copy?.version ?? null} downloads={editor.media.items.filter((item) => item.kind === 'download')} />
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={off !== null}
        onOpenChange={(open) => { if (!open) props.onCancelTakeOff() }}
        title={`Take ${off ? LANGUAGE_NAMES[off.locale] : ''} off the page?`}
        description={
          <>
            {off?.again ? <p role="alert">{off.again}</p> : null}
            <p>The {off ? LANGUAGE_NAMES[off.locale] : ''} copy becomes a draft, also through the import, until a person approves it or gives it back to the import.</p>
            {offWaiting && offWaiting.lines.length > 0 ? (
              <>
                <p>The page is published again, so this goes public at the same time:</p>
                <ul className="list-disc pl-5">{offWaiting.lines.map((line) => <li key={line}>{line}</li>)}</ul>
              </>
            ) : <p>Nothing else is waiting to be published.</p>}
          </>
        }
        confirmLabel="Take it off"
        destructive
        pending={pending}
        onConfirm={props.onTakeOff}
      />
      <ConfirmDialog
        open={confirm === 'approve'}
        onOpenChange={(open) => { if (!open) setConfirm(null) }}
        title={`Approve the out-of-date ${language} copy?`}
        description={<p>The English text has changed since this translation was made. {changedEnglish ? `Changed in English: ${changedEnglish}.` : ''} Approving takes the mark off.</p>}
        acknowledgement="Checked against the English text"
        confirmLabel="Approve"
        onConfirm={() => { setConfirm(null); props.onApprove() }}
      />
      <ConfirmDialog
        open={confirm === 'hide'}
        onOpenChange={(open) => { if (!open) setConfirm(null) }}
        title="Hide this product from the webshop?"
        description={<p>Its page is not shown in any language until somebody shows it again. The import does not change this.</p>}
        confirmLabel="Hide it"
        destructive
        onConfirm={() => { setConfirm(null); props.onHidden(true) }}
      />
      <ConfirmDialog
        open={confirm === 'unlock'}
        onOpenChange={(open) => { if (!open) setConfirm(null) }}
        title={`Give the ${language} copy back to the import?`}
        description={<p>From the next import run on it has the shop&apos;s text and follows the shop&apos;s status, and keeps doing so. The protection against machine translation ends until the shop&apos;s text changes.</p>}
        confirmLabel="Give it back"
        destructive
        onConfirm={() => { setConfirm(null); props.onUnlock() }}
      />
    </Box>
  )
}
