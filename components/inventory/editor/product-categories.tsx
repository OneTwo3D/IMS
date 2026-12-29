'use client'

import { Star } from 'lucide-react'

import { setProductCategories } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'

import { Box } from './box'
import { SaveStatus, TAXONOMY_READ_ONLY, useInstantSave } from './instant-save'
import { TickList } from './tick-list'

export type ProductCategoriesProps = {
  productId: string
  /** Every category, with its full path. */
  categories: { id: string; path: string }[]
  selected: string[]
  primaryId: string | null
  /** WooCommerce masters the taxonomy group. */
  readOnly: boolean
}

/** The categories as they become when one is added or removed: the first there is becomes the primary, and a removed primary is replaced by the first left. */
export function withCategory(selected: readonly string[], primaryId: string | null, id: string, add: boolean): { ids: string[]; primaryId: string | null } {
  const ids = add ? [...new Set([...selected, id])] : selected.filter((each) => each !== id)
  return { ids, primaryId: primaryId && ids.includes(primaryId) ? primaryId : (ids[0] ?? null) }
}

/** The product's categories in the webshop. A change is saved at once; the published page follows at the next publication. */
export function ProductCategories({ productId, categories, selected, primaryId, readOnly }: ProductCategoriesProps) {
  const { save, pending, error, status } = useInstantSave()
  const path = new Map(categories.map((category) => [category.id, category.path]))
  const name = (id: string) => path.get(id) ?? id
  const items = categories.map((category) => ({ id: category.id, name: category.path }))

  const store = (next: { ids: string[]; primaryId: string | null }, done: string, notTaken: string) =>
    save(() => setProductCategories(productId, next.ids, next.primaryId, { categoryIds: selected, primaryCategoryId: primaryId }), done, notTaken)

  const toggle = (id: string, add: boolean) => store(
    withCategory(selected, primaryId, id, add),
    `${name(id)} ${add ? 'added' : 'removed'}.`,
    `${name(id)} was not ${add ? 'added' : 'removed'}, because the last change was still being saved. It can be chosen again.`,
  )

  return (
    <Box id="categories" title="Categories" count={selected.length} notes={error ? ['refused'] : []}>
      <div className="space-y-2">
        {readOnly ? (
          <>
            <p className="text-sm text-muted-foreground">{TAXONOMY_READ_ONLY}</p>
            {selected.length === 0 ? <p className="text-sm text-muted-foreground">No categories.</p> : (
              <ul className="space-y-1">{selected.map((id) => <li key={id} className="text-sm">{name(id)}{id === primaryId ? <span className="ml-2 text-muted-foreground">main</span> : null}</li>)}</ul>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">A tick is saved at once. The star makes a ticked category the main one, which is also the category of the IMS reports.</p>
            <TickList
              label="Search categories"
              items={items}
              selected={selected}
              onToggle={toggle}
              extra={({ id }) => (id === primaryId ? <span className="rounded-md bg-muted px-2 text-xs">main</span> : selected.includes(id) ? (
                <Button type="button" size="icon-sm" variant="ghost" aria-label={`Make ${name(id)} the main category`} title="Make main" focusableWhenDisabled disabled={pending} onClick={() => store({ ids: selected, primaryId: id }, `${name(id)} is now the main category.`, '')}><Star aria-hidden="true" /></Button>
              ) : null)}
            />
          </>
        )}
        <SaveStatus status={status} error={error} />
      </div>
    </Box>
  )
}
