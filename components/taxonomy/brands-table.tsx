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
import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { BrandView } from '@/lib/domain/product-master/taxonomy/brands'

import { LanguagePages } from './language-pages'
import { LocaleTabs } from './locale-tabs'
import { brandDraftOf, brandInputOf, localeMarks, type BrandDraft } from './payloads'
import { TermFields } from './term-fields'

export function BrandsTable({ brands }: { brands: BrandView[] }) {
  const router = useRouter()
  const [editing, setEditing] = useState<BrandDraft | null>(null)
  const [deleting, setDeleting] = useState<BrandView | null>(null)
  const [locale, setLocale] = useState<ShopLocale>('en')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function open(brand?: BrandView) {
    setError(null)
    setLocale('en')
    setEditing(brandDraftOf(brand))
  }

  function save() {
    const input = brandInputOf(editing!)
    if (!input.ok) return setError(input.message)
    setError(null)
    startTransition(async () => {
      const result = await saveBrand(input.value)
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
                <TableCell><LanguagePages copy={brand.copy} /></TableCell>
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
            <DialogDescription>A language with every field empty has no page for the brand.</DialogDescription>
          </DialogHeader>
          {editing ? (
            <>
              <div className="space-y-1">
                <Label htmlFor="brand-name">Name</Label>
                <Input id="brand-name" value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
              </div>
              <LocaleTabs locale={locale} onChange={setLocale} marks={localeMarks(editing.copy, brandDraftOf(brands.find((brand) => brand.id === editing.id)).copy)}>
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
