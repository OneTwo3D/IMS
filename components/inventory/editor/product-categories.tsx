'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { X } from 'lucide-react'

import { setProductCategories } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'

import { Box } from './box'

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

const NO_ANSWER = 'The action did not get an answer. Where you have been signed out, signing in again in another tab and repeating it here works.'

/** The product's categories in the webshop. A change is saved at once; the published page follows at the next publication. */
export function ProductCategories({ productId, categories, selected, primaryId, readOnly }: ProductCategoriesProps) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  // A category chosen while a change was still being saved: said, so that the choice does not just jump back.
  const [ignored, setIgnored] = useState('')
  const [pending, startTransition] = useTransition()
  const path = new Map(categories.map((category) => [category.id, category.path]))
  const name = (id: string) => path.get(id) ?? id
  const others = categories.filter((category) => !selected.includes(category.id))

  function save(next: { ids: string[]; primaryId: string | null }, done: string) {
    setError(null)
    setMessage('')
    setIgnored('')
    startTransition(async () => {
      try {
        const result = await setProductCategories(productId, next.ids, next.primaryId, { categoryIds: selected, primaryCategoryId: primaryId })
        if (!result.ok) {
          setError(result.message)
          // Somebody else set them: the list is read again.
          if (result.code === 'conflict') router.refresh()
          return
        }
        setMessage(done)
        router.refresh()
      } catch {
        // Inside the transition: an error thrown out of it would replace the whole page, and the editor with what is typed in it.
        setError(NO_ANSWER)
      }
    })
  }

  return (
    <Box id="categories" title="Categories" count={selected.length} notes={error ? ['refused'] : []}>
    <div className="space-y-2">
      {readOnly
        ? <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of brands, categories, tags and attributes (group taxonomy).</p>
        : <p className="text-sm text-muted-foreground">The primary category is also the category of the IMS reports. A change is saved at once.</p>}
      {selected.length === 0 ? <p className="text-sm text-muted-foreground">No categories.</p> : (
        <ul className="space-y-1">
          {selected.map((id) => (
            <li key={id} className="flex flex-wrap items-center gap-2 text-sm">
              <span>{name(id)}</span>
              {id === primaryId ? <span className="text-muted-foreground">(primary)</span> : null}
              {readOnly ? null : (
                <>
                  {id === primaryId ? null : <Button type="button" size="sm" variant="ghost" focusableWhenDisabled disabled={pending} onClick={() => save({ ids: selected, primaryId: id }, `${name(id)} is now the primary category.`)}>Make primary</Button>}
                  <Button type="button" size="icon" variant="ghost" aria-label={`Remove the category ${name(id)}`} focusableWhenDisabled disabled={pending} onClick={() => save(withCategory(selected, primaryId, id, false), `${name(id)} removed.`)}><X className="h-4 w-4" /></Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {readOnly ? null : (
        <div className="space-y-1">
          <Label htmlFor="add-category">Add a category</Label>
          <select id="add-category" className="block h-9 max-w-full rounded-md border bg-background px-2 text-sm" value="" disabled={others.length === 0} onChange={(event) => {
            const chosen = event.target.value
            if (!chosen) return
            if (pending) return setIgnored(`${name(chosen)} was not added, because the last change was still being saved. It can be chosen again.`)
            save(withCategory(selected, primaryId, chosen, true), `${name(chosen)} added.`)
          }}>
            <option value="">Choose a category</option>
            {others.map((category) => <option key={category.id} value={category.id}>{category.path}</option>)}
          </select>
        </div>
      )}
      <p aria-live="polite" role="status" className="text-sm">{[message, ignored].filter(Boolean).join(' ')}</p>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
    </Box>
  )
}
