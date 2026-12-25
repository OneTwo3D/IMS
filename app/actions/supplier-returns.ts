'use server'

import { revalidatePath } from 'next/cache'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { loadSupplierReturnList, type SupplierReturnList } from '@/lib/domain/purchasing/supplier-return-list'
import {
  changeSupplierReturnShipping,
  SupplierReturnShippingRefusal,
  type ChangedSupplierReturn,
  type ShippingDetails,
} from '@/lib/domain/purchasing/supplier-return-shipping'

/**
 * PURCHASES > SUPPLIER RETURNS. The permission is the one booking a supplier return needs (returnPurchaseOrder).
 * The changes record that a parcel was sent; they move no stock and post nothing.
 */

export async function getSupplierReturnList(): Promise<SupplierReturnList> {
  await requirePermission('purchasing.receive')
  return loadSupplierReturnList()
}

type Result = { success: boolean; error?: string }

async function change(
  run: (userId: string) => Promise<ChangedSupplierReturn[]>,
  action: 'return_shipped' | 'return_unshipped' | 'return_tracking_changed',
  describe: (row: ChangedSupplierReturn) => string,
): Promise<Result> {
  try {
    const session = await requirePermission('purchasing.receive')
    const changed = await run(session.user.id)
    for (const row of changed) {
      await logActivity({
        userId: session.user.id,
        entityType: 'PURCHASE_ORDER',
        entityId: row.poId,
        action,
        tag: 'purchase',
        description: describe(row),
        metadata: { returnId: row.id, reference: row.reference, previousCarrier: row.previous.carrier, previousTrackingNumber: row.previous.trackingNumber },
      })
      revalidatePath(`/purchase-orders/${row.poId}`)
    }
    revalidatePath('/purchase-orders/supplier-returns')
    return { success: true }
  } catch (error) {
    if (error instanceof SupplierReturnShippingRefusal) return { success: false, error: error.message }
    console.error(error)
    return { success: false, error: error instanceof Error && error.name === 'AuthorizationError' ? error.message : 'The supplier return could not be updated.' }
  }
}

const named = (row: ChangedSupplierReturn) => `supplier return ${row.reference ?? row.id} of PO ${row.poReference}`

export async function markSupplierReturnsShipped(ids: string[], details: ShippingDetails = {}): Promise<Result> {
  return change(
    (userId) => changeSupplierReturnShipping(ids, { kind: 'ship', userId, details }),
    'return_shipped',
    (row) => `Marked ${named(row)} as shipped`,
  )
}

export async function markSupplierReturnsNotShipped(ids: string[]): Promise<Result> {
  return change(
    () => changeSupplierReturnShipping(ids, { kind: 'unship' }),
    'return_unshipped',
    (row) => `Marked ${named(row)} as not shipped yet`,
  )
}

export async function updateSupplierReturnTracking(ids: string[], details: ShippingDetails): Promise<Result> {
  return change(
    () => changeSupplierReturnShipping(ids, { kind: 'tracking', details }),
    'return_tracking_changed',
    (row) => `Changed the tracking of ${named(row)}`,
  )
}
