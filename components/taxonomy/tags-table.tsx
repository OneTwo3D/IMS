'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Eye, Pencil, Plus, Trash2 } from 'lucide-react'

import { deleteTag, saveTag } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { TagView } from '@/lib/domain/product-master/taxonomy/tags'

import { LanguagePages } from './language-pages'
import { LocaleTabs } from './locale-tabs'
import { LOCALE_NAMES, localeMarks, tagDraftOf, tagInputOf, type TagDraft } from './payloads'
import { TermFields } from './term-fields'

const NO_ANSWER = 'The action did not get an answer. Where you have been signed out, signing in again in another tab and repeating it here works.'

/**
 * The webshop's tags. `taxonomyReadOnly`: WooCommerce masters brands, categories, tags and attributes, so nothing is added, changed or removed here. `translationsReadOnly`: the same of the
 * other languages.
 */
export function TagsTable({ tags, taxonomyReadOnly, translationsReadOnly }: { tags: TagView[]; taxonomyReadOnly: boolean; translationsReadOnly: boolean }) {
  const router = useRouter()
  const [editing, setEditing] = useState<{ draft: TagDraft; stored: TagDraft } | null>(null)
  const [deleting, setDeleting] = useState<TagView | null>(null)
  const [discarding, setDiscarding] = useState(false)
  const [locale, setLocale] = useState<ShopLocale>(SOURCE_LOCALE)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function open(tag?: TagView) {
    setError(null)
    setLocale(SOURCE_LOCALE)
    const draft = tagDraftOf(tag)
    setEditing({ draft, stored: draft })
  }
  /** Escape, a click outside and Close all come here: typed text is not dropped without asking. */
  function close() {
    if (editing && JSON.stringify(editing.draft) !== JSON.stringify(editing.stored)) return setDiscarding(true)
    setEditing(null)
  }
  const change = (draft: TagDraft) => setEditing((current) => (current ? { ...current, draft } : current))

  function save() {
    const input = tagInputOf(editing!.draft, editing!.stored)
    if (!input.ok) return setError(input.message)
    setError(null)
    // Caught inside the transition: thrown out of it, the error would replace the page and what is typed.
    startTransition(async () => {
      try {
        const result = await saveTag(input.value)
        if (!result.ok) return setError(result.message)
        setEditing(null)
        router.refresh()
      } catch {
        setError(NO_ANSWER)
      }
    })
  }

  function remove() {
    startTransition(async () => {
      try {
        const result = await deleteTag(deleting!.id)
        if (!result.ok) return setError(result.message)
        setDeleting(null)
        router.refresh()
      } catch {
        setError(NO_ANSWER)
      }
    })
  }

  return (
    <div className="space-y-3">
      {taxonomyReadOnly ? (
        <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of brands, categories, tags and attributes (group taxonomy). The import brings them from the shop.</p>
      ) : (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => open()}><Plus className="mr-1 h-3.5 w-3.5" />New tag</Button>
        </div>
      )}
      {tags.length === 0 ? <p className="text-sm text-muted-foreground">No tags yet.</p> : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Pages</TableHead>
              <TableHead className="text-right">Products</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tags.map((tag) => (
              <TableRow key={tag.id}>
                <TableCell>{tag.name}</TableCell>
                <TableCell><LanguagePages copy={tag.copy} /></TableCell>
                <TableCell className="text-right tabular-nums">{tag.productCount}</TableCell>
                <TableCell className="text-right">
                  <Button size="icon" variant="ghost" aria-label={`${taxonomyReadOnly ? 'View' : 'Edit'} ${tag.name}`} onClick={() => open(tag)}>
                    {taxonomyReadOnly ? <Eye className="h-3.5 w-3.5" /> : <Pencil className="h-3.5 w-3.5" />}
                  </Button>
                  {taxonomyReadOnly ? null : (
                    <Button size="icon" variant="ghost" className="text-destructive" aria-label={`Delete ${tag.name}`} onClick={() => { setError(null); setDeleting(tag) }}><Trash2 className="h-3.5 w-3.5" /></Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <Dialog open={editing !== null} onOpenChange={(next) => { if (!next) close() }}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{taxonomyReadOnly ? 'Tag' : editing?.draft.id ? 'Edit tag' : 'New tag'}</DialogTitle>
            <DialogDescription>A language with every field empty has no page for the tag.</DialogDescription>
          </DialogHeader>
          {editing ? (
            <>
              <div className="space-y-1">
                <Label htmlFor="tag-name">Name (English)</Label>
                <Input id="tag-name" value={editing.draft.name} disabled={taxonomyReadOnly} onChange={(event) => change({ ...editing.draft, name: event.target.value })} />
              </div>
              <LocaleTabs locale={locale} onChange={setLocale} marks={localeMarks(editing.draft.copy, editing.stored.copy)}>
                {(entry) => {
                  const readOnly = taxonomyReadOnly || (entry !== SOURCE_LOCALE && translationsReadOnly)
                  const page = editing.draft.copy[entry]
                  const set = (next: typeof page) => change({ ...editing.draft, copy: { ...editing.draft.copy, [entry]: next } })
                  return (
                    <fieldset disabled={readOnly} className="space-y-3">
                      {readOnly && !taxonomyReadOnly ? <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of the translations.</p> : null}
                      {entry === SOURCE_LOCALE ? null : (
                        <div className="space-y-1">
                          <Label htmlFor={`tag-${entry}-name`}>Name ({LOCALE_NAMES[entry]})</Label>
                          <Input id={`tag-${entry}-name`} value={page.name} onChange={(event) => set({ ...page, name: event.target.value })} />
                        </div>
                      )}
                      <TermFields idPrefix={`tag-${entry}`} draft={page} onChange={(draft) => set({ ...page, ...draft })} />
                    </fieldset>
                  )
                }}
              </LocaleTabs>
            </>
          ) : null}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter showCloseButton>
            {taxonomyReadOnly ? null : <Button focusableWhenDisabled className="aria-disabled:pointer-events-none aria-disabled:opacity-50" disabled={pending} onClick={save}>Save</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={discarding}
        onOpenChange={setDiscarding}
        title="Discard what was typed?"
        description={<p>The tag is not saved.</p>}
        confirmLabel="Discard"
        destructive
        onConfirm={() => { setDiscarding(false); setEditing(null) }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => { if (!next) setDeleting(null) }}
        title={`Delete the tag ${deleting?.name ?? ''}?`}
        description={<p>The tag and its pages are removed. A tag that products use is not deleted.</p>}
        confirmLabel="Delete tag"
        destructive
        pending={pending}
        error={error}
        onConfirm={remove}
      />
    </div>
  )
}
