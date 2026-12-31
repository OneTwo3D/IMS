'use client'

import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import type { DiscontinuedRule } from '@/lib/domain/product-master/copy/visibility'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { discontinuedChanged, discontinuedProblem, type RulePick } from './editor-model'

export const RULE_LABELS: Record<DiscontinuedRule | 'none', string> = {
  none: 'No rule', keep: 'Keep the page', redirect: 'Redirect to the successor', gone: 'Answer that the page is gone',
}

/** What the product's page does once the product is discontinued, and what took its place. */
export function DiscontinuedRuleForm({ editor, pick, onPick, pending, onSave }: {
  editor: ProductEditor
  /** What is chosen and not saved; null: what is stored. Kept by the shell, so that changing language loses nothing and leaving asks. */
  pick: RulePick | null
  onPick: (pick: RulePick) => void
  pending: boolean
  onSave: (rule: DiscontinuedRule | null, successorProductId: string | null) => void
}) {
  const stored = editor.discontinued
  const readOnly = editor.masters.content !== 'ims'
  const { rule, successor } = pick ?? { rule: stored.rule ?? 'none', successor: editor.successor }
  const setRule = (next: DiscontinuedRule | 'none') => onPick({ rule: next, successor })
  const setSuccessor = (next: ProductEditor['successor']) => onPick({ rule, successor: next })
  const [query, setQuery] = useState('')
  const { results, searching } = useProductPickerSearch('webshop-successor', query, { excludeIds: [editor.product.id], limit: 8 })
  const successorId = rule === 'none' ? null : (successor?.id ?? null)
  const changed = discontinuedChanged(pick, stored)
  const problem = discontinuedProblem(stored)

  return (
    <section aria-label="When discontinued" className="space-y-2">
      {readOnly ? <p className="text-sm text-muted-foreground">Read only: WooCommerce is the master of the discontinued rule and the successor (group content).</p> : null}
      {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
      <div className="space-y-1">
        <Label htmlFor="discontinued-rule">Rule</Label>
        <select id="discontinued-rule" className="h-9 rounded-md border bg-background px-2 text-sm" value={rule} disabled={readOnly} onChange={(event) => setRule(event.target.value as DiscontinuedRule | 'none')}>
          {Object.entries(RULE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {rule === 'none' ? null : (
        <div className="space-y-2">
          <p className="text-sm">
            Successor: {successor ? <a className="inline-block align-top underline" href={`/inventory/${successor.id}/editor`}><ProductIdentity name={successor.name} sku={successor.sku} /></a> : 'none'}
            {successor && !readOnly ? <Button type="button" size="sm" variant="ghost" onClick={() => setSuccessor(null)}>Remove the successor</Button> : null}
          </p>
          {readOnly ? null : (
            <div className="space-y-1">
              <Label htmlFor="successor-search">Find a successor by SKU or name</Label>
              <Input id="successor-search" value={query} onChange={(event) => setQuery(event.target.value)} />
              <p aria-live="polite" className="sr-only">{query.trim() && !searching ? `${results.length} products found` : ''}</p>
              {query.trim() && !searching && results.length === 0 ? <p className="text-sm text-muted-foreground">No product found.</p> : null}
              {results.length > 0 ? (
                <ul className="rounded-md border">
                  {results.map((product) => (
                    <li key={product.id}>
                      <button type="button" className="w-full px-2 py-1 text-left text-sm hover:bg-muted" onClick={() => { setSuccessor({ id: product.id, sku: product.sku, name: product.name }); setQuery('') }}>
                        <ProductIdentity name={product.name} sku={product.sku} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
        </div>
      )}
      {readOnly ? null : <Button type="button" variant="outline" focusableWhenDisabled className="aria-disabled:pointer-events-none aria-disabled:opacity-50" disabled={pending || !changed || (rule === 'redirect' && !successor)} onClick={() => onSave(rule === 'none' ? null : rule, successorId)}>Save the rule</Button>}
    </section>
  )
}
