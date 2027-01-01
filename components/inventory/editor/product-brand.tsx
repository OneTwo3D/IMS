'use client'

import { useState } from 'react'

import { setProductBrand } from '@/app/actions/product-taxonomy'

import { Input } from '@/components/ui/input'

import { Box } from './box'
import { SaveStatus, TAXONOMY_READ_ONLY, useInstantSave } from './instant-save'

/** The product's brand, searched and chosen: saved when it is chosen. (A list that saves each step would save one brand for every press of an arrow key.) */
export function ProductBrand({ productId, brands, brandId, readOnly }: { productId: string; brands: readonly { id: string; name: string }[]; brandId: string | null; readOnly: boolean }) {
  const { save, error, status } = useInstantSave()
  const [query, setQuery] = useState('')
  const name = (id: string | null) => brands.find((brand) => brand.id === id)?.name ?? 'No brand'
  const wanted = query.trim().toLowerCase()
  const found = brands.filter((brand) => !wanted || brand.name.toLowerCase().includes(wanted))
  // The one set stands first.
  const choices = [{ id: null, name: 'No brand' }, ...[...found].sort((a, b) => Number(b.id === brandId) - Number(a.id === brandId))]
  const choose = (chosen: string | null) => {
    if (chosen === brandId) return
    save(() => setProductBrand(productId, chosen, brandId), chosen ? `${name(chosen)} set as the brand.` : 'Brand removed.', `${name(chosen)} was not set, because the last change was still being saved. It can be chosen again.`)
  }
  return (
    <Box id="brand" title="Brand" defaultOpen={false} notes={error ? ['refused'] : []}>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{readOnly ? TAXONOMY_READ_ONLY : 'A choice is saved at once.'}</p>
        {readOnly ? <p className="text-sm">{name(brandId)}</p> : (
          <>
            <Input type="search" aria-label="Search brands" placeholder="Search brands" value={query} onChange={(event) => setQuery(event.target.value)} />
            <p aria-live="polite" className="sr-only">{wanted ? `${found.length} found` : ''}</p>
            <ul className="max-h-48 overflow-y-auto">
              {choices.map((brand) => (
                <li key={brand.id ?? ''}>
                  <button type="button" aria-pressed={brand.id === brandId} onClick={() => choose(brand.id)} className="w-full rounded px-2 py-1 text-left text-sm break-words hover:bg-muted aria-pressed:bg-info-soft aria-pressed:font-semibold">{brand.name}</button>
                </li>
              ))}
            </ul>
          </>
        )}
        <SaveStatus status={status} error={error} />
      </div>
    </Box>
  )
}
