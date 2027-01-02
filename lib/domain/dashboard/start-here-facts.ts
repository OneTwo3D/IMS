import { db } from '@/lib/db'
import { startHereChecklist, type StartHereItem } from '@/lib/domain/dashboard/start-here'

/** Reads only whether a row exists. The caller has already authorised the dashboard. */
export async function getStartHereChecklist(role: string): Promise<StartHereItem[] | null> {
  const [purchaseOrder, salesOrder] = await Promise.all([
    db.purchaseOrder.findFirst({ select: { id: true } }),
    db.salesOrder.findFirst({ select: { id: true } }),
  ])
  // The common case (a trading installation) stops here.
  if (purchaseOrder || salesOrder) return null
  const [supplier, product, openingStock] = await Promise.all([
    db.supplier.findFirst({ select: { id: true } }),
    db.product.findFirst({ select: { id: true } }),
    // Any other movement (an adjustment, a transfer) does not show that opening stock was recorded.
    db.stockMovement.findFirst({ where: { type: 'OPENING_STOCK' }, select: { id: true } }),
  ])
  return startHereChecklist(
    { hasSupplier: !!supplier, hasProduct: !!product, hasOpeningStock: !!openingStock, hasPurchaseOrder: false, hasSalesOrder: false },
    role,
  )
}
