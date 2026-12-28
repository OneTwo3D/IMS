'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Pencil, Plus, Trash2 } from 'lucide-react'

import { deleteBrand, saveBrand } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { BrandView } from '@/lib/domain/product-master/taxonomy/brands'

import { LocaleTabs, LOCALE_NAMES } from './locale-tabs'
import { draftOf, entryOf, TermFields, type TermDraft } from './term-fields'

type Editing = { id?: string; name: string; copy: Record<ShopLocale, TermDraft> }

const editingOf = (brand?: BrandView): Editing => ({
  id: brand?.id,
  name: brand?.name ?? '',
  copy: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, draftOf(brand?.copy[locale])])) as Record<ShopLocale, TermDraft>,
})

export function BrandsTable({ brands }: { brands: BrandView[] }) {
  const router = useRouter()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [deleting, setDeleting] = useState<BrandView | null>(null)
  const [locale, setLocale] = useState<ShopLocale>('en')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function open(brand?: BrandView) {
    setError(null)
    setLocale('en')
    setEditing(editingOf(brand))
  }

  function save() {
    const { id, name, copy } = editing!
    setError(null)
    startTransition(async () => {
      // A language with no slug has no page.
      const result = await saveBrand({ id, name, copy: Object.fromEntries(SHOP_LOCALES.map((entry) => [entry, copy[entry].slug.trim() ? entryOf(copy[entry]) : null])) })
      if (!result.ok) return setError(result.message)
      setEditing(null)
      router.refresh()
    })
  }

  function remove() {
    startTransition(async () => {
      const result = await deleteBrand(deleting!.id)
      if (!result.ok) return setError(result.message)
      setDeleting(null)
      router.refresh()
    })
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button size="sm" onClick={() => open()}><Plus className="mr-1 h-3.5 w-3.5" />New brand</Button>
      </div>
      {brands.length === 0 ? <p className="text-sm text-muted-foreground">No brands yet.</p> : (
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
            {brands.map((brand) => (
              <TableRow key={brand.id}>
                <TableCell>{brand.name}</TableCell>
                <TableCell>{SHOP_LOCALES.filter((entry) => brand.copy[entry]).map((entry) => LOCALE_NAMES[entry]).join(', ') || 'none'}</TableCell>
                <TableCell className="text-right tabular-nums">{brand.productCount}</TableCell>
                <TableCell className="text-right">
                  <Button size="icon" variant="ghost" aria-label={`Edit ${brand.name}`} onClick={() => open(brand)}><Pencil className="h-3.5 w-3.5" /></Button>
                  <Button size="icon" variant="ghost" className="text-destructive" aria-label={`Delete ${brand.name}`} onClick={() => { setError(null); setDeleting(brand) }}><Trash2 className="h-3.5 w-3.5" /></Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <Dialog open={editing !== null} onOpenChange={(next) => { if (!next) setEditing(null) }}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing?.id ? 'Edit brand' : 'New brand'}</DialogTitle>
            <DialogDescription>A language without an address part has no page for the brand.</DialogDescription>
          </DialogHeader>
          {editing ? (
            <>
              <div className="space-y-1">
                <Label htmlFor="brand-name">Name</Label>
                <Input id="brand-name" value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
              </div>
              <LocaleTabs locale={locale} onChange={setLocale}>
                {(entry) => <TermFields idPrefix={`brand-${entry}`} draft={editing.copy[entry]} onChange={(draft) => setEditing({ ...editing, copy: { ...editing.copy, [entry]: draft } })} />}
              </LocaleTabs>
            </>
          ) : null}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter showCloseButton>
            <Button disabled={pending} onClick={save}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => { if (!next) setDeleting(null) }}
        title={`Delete the brand ${deleting?.name ?? ''}?`}
        description={<p>The brand and its pages are removed. A brand that products use is not deleted.</p>}
        confirmLabel="Delete brand"
        destructive
        pending={pending}
        error={error}
        onConfirm={remove}
      />
    </div>
  )
}
