'use client'

import { setProductBrand } from '@/app/actions/product-taxonomy'

import { Box } from './box'
import { SaveStatus, TAXONOMY_READ_ONLY, useInstantSave } from './instant-save'

/** The product's brand, saved at once. */
export function ProductBrand({ productId, brands, brandId, readOnly }: { productId: string; brands: readonly { id: string; name: string }[]; brandId: string | null; readOnly: boolean }) {
  const { save, error, status } = useInstantSave()
  const name = (id: string | null) => brands.find((brand) => brand.id === id)?.name ?? 'No brand'
  return (
    <Box id="brand" title="Brand" defaultOpen={false} notes={error ? ['refused'] : []}>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{readOnly ? TAXONOMY_READ_ONLY : 'A choice is saved at once.'}</p>
        {readOnly ? <p className="text-sm">{name(brandId)}</p> : (
          <select
            aria-label="Brand"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={brandId ?? ''}
            onChange={(event) => {
              const chosen = event.target.value || null
              save(() => setProductBrand(productId, chosen, brandId), chosen ? `${name(chosen)} set as the brand.` : 'Brand removed.', `${name(chosen)} was not set, because the last change was still being saved. It can be chosen again.`)
            }}
          >
            <option value="">No brand</option>
            {brands.map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
          </select>
        )}
        <SaveStatus status={status} error={error} />
      </div>
    </Box>
  )
}
