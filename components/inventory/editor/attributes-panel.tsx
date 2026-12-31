'use client'

import { useState } from 'react'

import { ProductIdentity } from '@/components/inventory/product-identity'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { AttributeAssignmentInput } from '@/lib/domain/product-master/taxonomy/attributes'
import type { ProductTaxonomy } from '@/lib/domain/product-master/taxonomy/of-product'

import { attributeDraftChanged, heldOf, sameEntries, type AttributeDraft } from './attribute-drafts'
import { LANGUAGE_NAMES } from './editor-model'
import { TAXONOMY_READ_ONLY } from './instant-save'

/**
 * WHAT THE PRODUCT HOLDS OF THE ATTRIBUTES, a row per attribute with the input of its type and a save of its own. What is typed and not saved is kept by the shell, as the texts are, and
 * counts as unsaved. A list's values are named in English; a text attribute is typed in the open language.
 */

type Attribute = ProductTaxonomy['attributes'][number]
type Entry = AttributeAssignmentInput

export function AttributesPanel({ taxonomy, locale, drafts, onDraft, pending, readOnly, error, onSave }: {
  taxonomy: ProductTaxonomy
  locale: ShopLocale
  drafts: Partial<Record<string, AttributeDraft>>
  onDraft: (attributeId: string, draft: AttributeDraft | undefined) => void
  pending: boolean
  /** WooCommerce masters the taxonomy group. */
  readOnly: boolean
  error: string | null
  onSave: (attributeId: string, entries: Entry[], loaded: Entry[]) => void
}) {
  const [removing, setRemoving] = useState<Attribute | null>(null)
  const linkedName = (id: string, draft: AttributeDraft | undefined) => {
    const product = taxonomy.linked.find((each) => each.id === id)
    return product ? `${product.name} (${product.sku})` : (draft?.names?.[id] ?? id)
  }
  const shown = taxonomy.attributes.filter((attribute) => heldOf(taxonomy.held, attribute.id).length > 0 || drafts[attribute.id])
  /** A variant takes, of an attribute used for variations, only what its parent has. */
  const allowed = (attribute: Attribute) => {
    if (!taxonomy.variant || !attribute.usedForVariations) return attribute.values
    const parents = new Set(taxonomy.parentHeld.filter((row) => row.attributeId === attribute.id).map((row) => row.valueId))
    const own = new Set(heldOf(taxonomy.held, attribute.id).map((entry) => entry.valueId))
    return attribute.values.filter((value) => parents.has(value.id) || own.has(value.id))
  }
  const addable = taxonomy.attributes.filter((attribute) => !shown.includes(attribute) && (attribute.type !== 'list' || allowed(attribute).length > 0))

  const written = (attribute: Attribute, entries: Entry[], draft: AttributeDraft | undefined): string => {
    const [first] = entries
    if (!first) return 'No value'
    if (attribute.type === 'list') return entries.map((entry) => attribute.values.find((value) => value.id === entry.valueId)?.label ?? entry.valueId).join(', ')
    if (attribute.type === 'number') return `${first.number}${attribute.unit ? ` ${attribute.unit}` : ''}`
    if (attribute.type === 'yes_no') return first.yesNo === undefined ? 'No value' : first.yesNo ? 'Yes' : 'No'
    if (attribute.type === 'product') return first.linkedProductId ? linkedName(first.linkedProductId, draft) : 'No value'
    return first.text?.[locale] ?? 'No value'
  }

  if (readOnly) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{TAXONOMY_READ_ONLY}</p>
        {shown.length === 0 ? <p className="text-sm text-muted-foreground">No attributes.</p> : (
          <dl className="space-y-1 text-sm">
            {shown.map((attribute) => (
              <div key={attribute.id} className="flex flex-wrap gap-x-2">
                <dt className="font-medium">{attribute.label}</dt>
                <dd className="min-w-0 break-words">{written(attribute, heldOf(taxonomy.held, attribute.id), undefined)}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">Each attribute has its own save. Saved values go out at the next publication.</p>
      {shown.length === 0 ? <p className="text-sm text-muted-foreground">No attributes.</p> : null}
      {shown.map((attribute) => {
        const held = heldOf(taxonomy.held, attribute.id)
        const draft = drafts[attribute.id]
        const changed = attributeDraftChanged(draft)
        const entries = changed ? draft!.entries : held
        /** The stored value moved under what is typed: both are said, and the person chooses. */
        const moved = changed && !sameEntries(draft!.base, held) && !sameEntries(draft!.entries, held)
        const id = attribute.id
        const type = (next: Entry[], names?: Record<string, string>) => onDraft(id, { base: changed ? draft!.base : held, entries: next, names: { ...draft?.names, ...names } })
        const one = (value: Omit<Entry, 'attributeId'> | null) => type(value ? [{ attributeId: id, ...value }] : [])
        const variation = taxonomy.variant && attribute.usedForVariations
        const inputId = `attribute-${id}`
        const label = attribute.unit ? `${attribute.label} (${attribute.unit})` : attribute.label
        return (
          <fieldset key={id} className="space-y-1 rounded-md border p-2">
            <legend className="px-1 text-sm font-medium">{label}</legend>
            {attribute.usedForVariations ? <p className="text-xs text-muted-foreground">{variation ? 'This attribute is used for variations: the values are the parent’s.' : 'This attribute is used for variations.'}</p> : null}
            {attribute.type === 'list' ? (
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {allowed(attribute).map((value) => (
                  <label key={value.id} className="flex min-h-8 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={entries.some((entry) => entry.valueId === value.id)}
                      onChange={(event) => type(event.target.checked ? [...entries, { attributeId: id, valueId: value.id }] : entries.filter((entry) => entry.valueId !== value.id))}
                    />{value.label}
                  </label>
                ))}
              </div>
            ) : attribute.type === 'number' ? (
              <Input id={inputId} aria-label={label} inputMode="decimal" className="max-w-48" value={String(entries[0]?.number ?? '')} onChange={(event) => one(event.target.value ? { number: event.target.value } : null)} />
            ) : attribute.type === 'text' ? (
              <div className="space-y-1">
                <Label htmlFor={inputId} className="text-xs">{LANGUAGE_NAMES[locale]}</Label>
                <Input
                  id={inputId}
                  aria-label={`${label}, ${LANGUAGE_NAMES[locale]}`}
                  value={entries[0]?.text?.[locale] ?? ''}
                  onChange={(event) => {
                    const text = { ...entries[0]?.text, [locale]: event.target.value }
                    if (!event.target.value) delete text[locale]
                    one(Object.keys(text).length > 0 ? { text } : null)
                  }}
                />
              </div>
            ) : attribute.type === 'yes_no' ? (
              <select id={inputId} aria-label={label} className="h-9 rounded-md border bg-background px-2 text-sm" value={entries[0]?.yesNo === undefined ? '' : String(entries[0].yesNo)} onChange={(event) => one(event.target.value ? { yesNo: event.target.value === 'true' } : null)}>
                <option value="">Not set</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            ) : (
              <LinkedProduct
                label={label}
                chosen={entries[0]?.linkedProductId ? linkedName(entries[0].linkedProductId, draft) : null}
                onPick={(product) => type([{ attributeId: id, linkedProductId: product.id }], { [product.id]: `${product.name} (${product.sku})` })}
              />
            )}
            {moved ? (
              <div role="alert" className="space-y-1 text-sm text-destructive">
                <p>Changed by somebody else since this was typed. Stored now: {written(attribute, held, undefined)}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => onDraft(id, { ...draft!, base: held })}>Keep what is typed</Button>{' '}
                <Button type="button" size="sm" variant="outline" onClick={() => onDraft(id, held.length > 0 ? undefined : { base: [], entries: [] })}>Take the stored value</Button>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" aria-label={`Save ${attribute.label}`} focusableWhenDisabled className="aria-disabled:pointer-events-none aria-disabled:opacity-50" disabled={pending || !changed || moved || entries.length === 0} onClick={() => onSave(id, entries, draft!.base)}>Save</Button>
              {variation ? null : (
                <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${attribute.label}`} focusableWhenDisabled disabled={pending} onClick={() => (held.length > 0 ? setRemoving(attribute) : onDraft(id, undefined))}>Remove</Button>
              )}
              {changed ? <span className="text-xs text-warning-ink">Not saved</span> : null}
              {changed && entries.length === 0 ? <span className="text-xs text-muted-foreground">{variation ? 'A value is needed: choose one of the parent’s.' : 'To empty it, use Remove.'}</span> : null}
            </div>
          </fieldset>
        )
      })}
      {addable.length > 0 ? (
        <div className="space-y-1">
          <Label htmlFor="add-attribute">Add an attribute</Label>
          <select id="add-attribute" className="block h-9 max-w-full rounded-md border bg-background px-2 text-sm" value="" onChange={(event) => event.target.value && onDraft(event.target.value, { base: [], entries: [] })}>
            <option value="">Choose an attribute</option>
            {addable.map((attribute) => <option key={attribute.id} value={attribute.id}>{attribute.label}</option>)}
          </select>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null) }}
        title={`Remove ${removing?.label ?? ''}?`}
        description="The product holds no value of this attribute afterwards, in any language. The page follows at the next publication."
        confirmLabel="Remove attribute"
        destructive
        onConfirm={() => {
          const attribute = removing!
          setRemoving(null)
          onSave(attribute.id, [{ attributeId: attribute.id }], heldOf(taxonomy.held, attribute.id))
        }}
      />
    </div>
  )
}

function LinkedProduct({ label, chosen, onPick }: { label: string; chosen: string | null; onPick: (product: { id: string; sku: string; name: string }) => void }) {
  const [query, setQuery] = useState('')
  const { results, searching } = useProductPickerSearch('webshop-successor', query, { limit: 8 })
  return (
    <div className="space-y-1">
      <p className="break-words text-sm">{chosen ?? 'No product chosen'}</p>
      <Input aria-label={`${label}: find a product by SKU or name`} placeholder="Find a product by SKU or name" value={query} onChange={(event) => setQuery(event.target.value)} />
      <p aria-live="polite" className="sr-only">{query.trim() && !searching ? `${results.length} products found` : ''}</p>
      {query.trim() && !searching && results.length === 0 ? <p className="text-sm text-muted-foreground">No product found.</p> : null}
      {results.length > 0 ? (
        <ul className="rounded-md border">
          {results.map((product) => (
            <li key={product.id}>
              <button type="button" className="w-full px-2 py-1 text-left text-sm hover:bg-muted" onClick={() => { onPick({ id: product.id, sku: product.sku, name: product.name }); setQuery('') }}>
                <ProductIdentity name={product.name} sku={product.sku} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
