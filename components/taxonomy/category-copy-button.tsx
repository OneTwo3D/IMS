'use client'

import { useState, useTransition } from 'react'
import { Languages } from 'lucide-react'

import { getCategoryCopies, removeCategoryCopy, saveCategoryCopy } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'

import { LocaleTabs } from './locale-tabs'
import { categoryCopyInputOf, draftOf, EMPTY_DRAFT, LOCALE_NAMES, localeMarks, type TermDraft } from './payloads'
import { TermFields } from './term-fields'

type Draft = TermDraft & { name: string }

const NO_ANSWER = 'The action did not get an answer. Where you have been signed out, signing in again in another tab and repeating it here works.'

/** A category's webshop page, one language at a time. Shown on the category tree only while the product editor is switched on. */
export function CategoryCopyButton({ categoryId, categoryName }: { categoryId: string; categoryName: string }) {
  const [drafts, setDrafts] = useState<Record<ShopLocale, Draft> | null>(null)
  const [open, setOpen] = useState(false)
  const [locale, setLocale] = useState<ShopLocale>('en')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()
  const [saved, setSaved] = useState<readonly ShopLocale[]>([])
  const [removing, setRemoving] = useState(false)
  /** The drafts as they are stored: what differs was typed and not saved. */
  const [stored, setStored] = useState<Record<ShopLocale, Draft> | null>(null)
  const [discarding, setDiscarding] = useState(false)
  const typed = drafts !== null && JSON.stringify(drafts) !== JSON.stringify(stored)

  function load() {
    setOpen(true)
    setLocale('en')
    setMessage(null)
    setDrafts(null)
    startTransition(async () => {
      try {
        const result = await getCategoryCopies(categoryId)
        if (!result.ok) return setMessage({ ok: false, text: result.message })
        setSaved(result.value.map((row) => row.locale))
        const read = Object.fromEntries(SHOP_LOCALES.map((entry) => {
          const copy = result.value.find((row) => row.locale === entry)
          return [entry, { ...draftOf(copy), name: copy?.name ?? (entry === 'en' ? categoryName : '') }]
        })) as Record<ShopLocale, Draft>
        setStored(read)
        setDrafts(read)
      } catch {
        setMessage({ ok: false, text: NO_ANSWER })
      }
    })
  }

  function save() {
    const sent = drafts![locale]
    const input = categoryCopyInputOf(categoryId, locale, sent)
    if (!input.ok) return setMessage({ ok: false, text: input.message })
    setMessage(null)
    startTransition(async () => {
      try {
        const result = await saveCategoryCopy(input.value)
        if (result.ok) {
          setSaved((before) => [...before.filter((entry) => entry !== locale), locale])
          setStored((before) => before && { ...before, [locale]: sent })
        }
        setMessage(result.ok ? { ok: true, text: `${LOCALE_NAMES[locale]} saved.` } : { ok: false, text: result.message })
      } catch {
        setMessage({ ok: false, text: NO_ANSWER })
      }
    })
  }

  function remove() {
    startTransition(async () => {
      try {
        const result = await removeCategoryCopy(categoryId, locale)
        setRemoving(false)
        if (!result.ok) return setMessage({ ok: false, text: result.message })
        setSaved((before) => before.filter((entry) => entry !== locale))
        const empty = (before: Record<ShopLocale, Draft> | null) => before && { ...before, [locale]: { ...EMPTY_DRAFT, name: locale === 'en' ? categoryName : '' } }
        setStored(empty)
        setDrafts(empty)
        setMessage({ ok: true, text: `${LOCALE_NAMES[locale]} removed.` })
      } catch {
        setRemoving(false)
        setMessage({ ok: false, text: NO_ANSWER })
      }
    })
  }

  return (
    <>
      <Button size="icon" variant="ghost" className="h-7 w-7" title="Webshop texts" aria-label={`Webshop texts of ${categoryName}`} onClick={load}>
        <Languages className="h-3.5 w-3.5" />
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (next || !typed) setOpen(next); else setDiscarding(true) }}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Webshop texts of &ldquo;{categoryName}&rdquo;</DialogTitle>
            <DialogDescription>Each language is saved on its own.</DialogDescription>
          </DialogHeader>
          {drafts ? (
            <LocaleTabs
              locale={locale}
              onChange={(next) => { setLocale(next); setMessage(null) }}
              marks={Object.fromEntries(SHOP_LOCALES.map((entry) => [entry, { missing: !saved.includes(entry), unsaved: stored ? localeMarks(drafts, stored)[entry]!.unsaved : false }]))}
            >
              {(entry) => {
                const set = (draft: Draft) => setDrafts({ ...drafts, [entry]: draft })
                return (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor={`category-${entry}-name`}>Name</Label>
                      <Input id={`category-${entry}-name`} value={drafts[entry].name} onChange={(event) => set({ ...drafts[entry], name: event.target.value })} />
                    </div>
                    <TermFields idPrefix={`category-${entry}`} draft={drafts[entry]} onChange={(draft) => set({ ...draft, name: drafts[entry].name })} />
                  </>
                )
              }}
            </LocaleTabs>
          ) : null}
          {message ? <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'text-sm' : 'text-sm text-destructive'}>{message.text}</p> : null}
          <DialogFooter showCloseButton>
            {saved.includes(locale) ? <Button variant="outline" disabled={pending} onClick={() => setRemoving(true)}>Remove {LOCALE_NAMES[locale]}</Button> : null}
            <Button disabled={pending || !drafts} onClick={save}>Save {LOCALE_NAMES[locale]}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={discarding}
        onOpenChange={setDiscarding}
        title="Discard what was typed?"
        description={<p>Texts of this category that are not saved are lost.</p>}
        confirmLabel="Discard"
        destructive
        onConfirm={() => { setDiscarding(false); setOpen(false) }}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove the ${LOCALE_NAMES[locale]} text of "${categoryName}"?`}
        description={<p>The category then has no webshop page in this language.</p>}
        confirmLabel="Remove"
        destructive
        pending={pending}
        onConfirm={remove}
      />
    </>
  )
}
