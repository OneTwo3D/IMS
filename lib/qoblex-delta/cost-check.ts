import { customLinesNet } from '../first-load/qoblex-api/custom-lines'
import { QOBLEX_REFERENCE_PREFIX } from '../first-load/qoblex-api/reference-prefix'
import { isSalesIntegrationName } from './classify'
import type { DeltaRecord, QxPurchaseOrder } from './types'

/**
 * PURE comparison of the cost lines of purchase orders IMS ALREADY HOLDS (loaded by the first load, copied by an earlier run or entered by hand) with Qoblex
 * as it reads now. A difference is one report-only line; nothing here or elsewhere changes an existing order's costs.
 *
 * Only the NET AMOUNT is compared (never the description), against the order's additional costs as IMS holds them now, not against any stored plan.
 */
export interface ImsOrderCost { directFreightForeign: number }

/** A first-loaded order is referenced `QBX-<number>` in IMS, an order the delta sync copied by the Qoblex number itself. */
export const imsReferencesOf = (number: string): string[] => [number, `${QOBLEX_REFERENCE_PREFIX}${number}`]

/** The regular (goods) purchase orders whose cost lines are comparable. */
export function comparableOrders(orders: QxPurchaseOrder[]): Array<QxPurchaseOrder & { number: string }> {
  return orders.filter((po): po is QxPurchaseOrder & { number: string } => !!po.number?.trim() && po.type === 'RegularPO' && po.drop_ship_order == null
    && (po.status === 'Open' || po.status === 'Closed') && !isSalesIntegrationName(po.sync_summary?.integration_name))
}

export function costDifferenceRecords(orders: QxPurchaseOrder[], ims: ReadonlyMap<string, ImsOrderCost>): DeltaRecord[] {
  const out: DeltaRecord[] = []
  for (const po of comparableOrders(orders)) {
    for (const reference of imsReferencesOf(po.number.trim())) {
      const stored = ims.get(reference)
      if (!stored) continue
      const net = customLinesNet(po)
      if (net !== null && Math.abs(net - stored.directFreightForeign) <= 0.01) continue
      const currency = po.currency ?? ''
      out.push({
        class: 'report-only', kind: 'purchase-order', sourceId: String(po.id), number: po.number, revision: po.last_updated_at ?? null, poNumber: po.number, currency: po.currency ?? null, lines: [],
        reason: `cost lines differ on ${reference}: Qoblex ${net === null ? 'has a cost line with no readable amount' : `nets ${net.toFixed(2)} ${currency}`}, IMS carries ${stored.directFreightForeign.toFixed(2)} ${currency}; not changed, correct it in IMS by hand`,
        evidence: { imsReference: reference, qoblexCostNet: net, imsCost: stored.directFreightForeign },
      })
    }
  }
  return out
}
