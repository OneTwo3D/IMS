'use client'

import { ProductIdentity } from '@/components/inventory/product-identity'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import type { PublicationPlan } from '@/lib/domain/product-master/copy/publish'

import { planLines } from './editor-model'

/** What one product's publication puts out, for the dialog. */
export function PlanList({ plans }: { plans: readonly PublicationPlan[] }) {
  return (
    <div className="max-h-[50vh] space-y-3 overflow-y-auto">
      {plans.map((plan) => (
        <div key={plan.productId}>
          <div className="flex flex-wrap items-baseline gap-2"><ProductIdentity name={plan.name} sku={plan.sku} />{plan.first ? <span className="text-sm">(first publication)</span> : null}</div>
          <ul className="list-disc pl-5">{planLines(plan).map((line) => <li key={line}>{line}</li>)}</ul>
        </div>
      ))}
    </div>
  )
}

/** Asked before every publication (R295). `again`: why the list was read a second time. */
export function PublishDialog({ plans, again, pending, onPublish, onCancel }: {
  plans: readonly PublicationPlan[] | null
  again: string | null
  pending: boolean
  onPublish: () => void
  onCancel: () => void
}) {
  return (
    <ConfirmDialog
      open={plans !== null}
      onOpenChange={(open) => { if (!open) onCancel() }}
      title={plans && plans.length > 1 ? `Publish ${plans.length} products?` : 'Publish this product?'}
      description={
        <>
          {again ? <p role="alert" className="text-destructive">{again} This is what would be published now.</p> : null}
          <PlanList plans={plans ?? []} />
        </>
      }
      confirmLabel="Publish now"
      pending={pending}
      onConfirm={onPublish}
    />
  )
}
