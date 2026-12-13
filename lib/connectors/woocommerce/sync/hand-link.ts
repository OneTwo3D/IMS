import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { WC_HAND_LINKED_STATUS_ENTITY_TYPE, WC_HAND_LINKED_STATUS_RECORD_KIND, wcHandLinkedStatusWhere } from '@/lib/domain/sales/wc-sync-row-families'

/**
 * HAND-LINKED ORDERS ARE HANDLED OUTSIDE IMPORT.
 *
 * An order the strict store-credit check refused is made by hand in IMS and then linked to the WooCommerce order (Sync > Exceptions, "Link hand-made
 * order"). The link carries `handLinked = true` (a column: the import rewrites the link's `metadata` on every delivery). From then on the order is
 * entirely the operator's to manage in IMS, so EVERY WooCommerce ingress route asks this question first and does nothing when the answer is yes: no
 * update, no refund replay, no receipt, no store-credit review, no "edited in WooCommerce" exception, no address or note overwrite, no status change,
 * no withdrawal transition, and nothing pushed to the warehouse from the import.
 *
 * The link itself stays so a later delivery finds the order and never creates a second one.
 */
export async function isWcOrderHandLinked(externalOrderId: string | number): Promise<boolean> {
  const link = await db.shoppingOrderLink.findUnique({
    where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(externalOrderId) } },
    select: { handLinked: true },
  })
  return link?.handLinked === true
}

/** Same question from the IMS side (an outbound write to the storefront order). */
export async function isSalesOrderHandLinked(orderId: string): Promise<boolean> {
  const link = await db.shoppingOrderLink.findFirst({ where: { orderId, connector: 'woocommerce' }, select: { handLinked: true } })
  return link?.handLinked === true
}

/**
 * THE FENCE: the sales orders (of those given) with an OPEN hand-linked status-change row. The push sweep refuses to send such an order to the warehouse until an
 * operator marks the row handled ("held from the warehouse until handled"), whether the cancellation or withdrawal came before or after the link.
 */
export async function openHandLinkedStatusOrderIds(orderIds: string[]): Promise<Set<string>> {
  const unique = [...new Set(orderIds.filter(Boolean))]
  if (unique.length === 0) return new Set()
  const rows = await db.shoppingSyncLog.findMany({ where: { ...wcHandLinkedStatusWhere(), entityId: { in: unique } }, select: { entityId: true } })
  return new Set(rows.map((row) => row.entityId).filter((id): id is string => Boolean(id)))
}

/** The ONE log line a skipped delivery leaves (console only: a busy order must not fill the activity log). */
export function noteHandLinkedSkip(route: string, externalOrderId: string | number): void {
  console.info(`[wc-hand-link] ${route}: WooCommerce order ${externalOrderId} is linked by hand and handled outside import; delivery skipped`)
}

/**
 * A WooCommerce CANCELLATION OR WITHDRAWAL ON A HAND-LINKED ORDER IS NEVER APPLIED, AND NEVER SILENT.
 *
 * The order is the operator's to manage, so the import must not cancel it or put it on a withdrawal hold. But the customer's cancellation or withdrawal is still
 * a fact the operator has to act on (the goods may be about to ship), so it is surfaced as ONE open row per order under Sync > Exceptions (its own section, with a Mark handled
 * action: nothing else ever clears it, and the order is HELD from the warehouse push while the row is open) plus a WARNING in the order's activity. Idempotent: the same status on a redelivery only refreshes the row. Best effort:
 * a failure is logged and never fails the delivery. Returns true when the status is one that needs the operator.
 */
export async function surfaceHandLinkedWooStatusChange(wcOrder: { id: number | string; number?: string | null; status?: string | null }): Promise<boolean> {
  try {
    const status = String(wcOrder.status ?? '').trim().toLowerCase().replace(/^wc-/, '')
    if (!status) return false
    const { getWithdrawalStatuses } = await import('./withdrawal')
    const { submitted, approved } = await getWithdrawalStatuses()
    const normalise = (value: string) => value.trim().toLowerCase().replace(/^wc-/, '')
    let kind: 'cancelled' | 'withdrawal' | null = null
    if (status === 'cancelled') kind = 'cancelled'
    else if (status === normalise(submitted) || status === normalise(approved)) kind = 'withdrawal'
    if (!kind) return false
    const link = await db.shoppingOrderLink.findUnique({
      where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) } },
      select: { orderId: true, handLinked: true },
    })
    if (!link?.orderId || !link.handLinked) return false
    const orderId = link.orderId
    const label = wcOrder.number ? `WooCommerce order ${wcOrder.number}` : `WooCommerce order ${wcOrder.id}`
    const summary = kind === 'cancelled'
      ? `${label} was cancelled in WooCommerce, but this order is linked by hand and IMS did not cancel it. It is held from the warehouse until handled: check with the customer, cancel the order here if it must not ship, then mark this row handled.`
      : `${label} reports a right-of-withdrawal request ("${status}"), but this order is linked by hand and IMS did not cancel it. It is held from the warehouse until handled: decide here whether it must not ship, then mark this row handled.`
    const fingerprint = JSON.stringify([kind, status])
    const rowWhere = {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR' as const, entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
      recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, status: 'QUARANTINED' as const, entityId: orderId,
    }
    const created = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
      const existing = await tx.shoppingSyncLog.findFirst({ where: rowWhere, select: { id: true, payload: true } })
      if (existing && (existing.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) {
        await tx.shoppingSyncLog.update({ where: { id: existing.id }, data: { createdAt: new Date() } })
        return false
      }
      // The operator already marked THIS status handled: a redelivery with the same status is not a new event. Only a different status raises a new open row.
      const handled = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'SYNCED' as const }, select: { payload: true } })
      if (handled && (handled.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) return false
      await tx.shoppingSyncLog.deleteMany({ where: { ...rowWhere, status: { in: ['QUARANTINED' as const, 'SYNCED' as const] } } })
      await tx.shoppingSyncLog.create({
        data: {
          connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
          recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId, externalId: String(wcOrder.id), errorMessage: summary,
          payload: { fingerprint, differences: [summary], handLinkedStatus: status },
        },
      })
      return true
    }, { maxWait: 15_000, timeout: 20_000 })
    if (created) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_hand_linked_order_status_change', tag: 'sync', level: 'WARNING',
        description: `${summary} (listed under Sync > Exceptions)`,
        metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), status },
        resolveUser: false,
      }).catch(() => undefined)
    }
    return true
  } catch (e) {
    console.error('wc_hand_link: could not surface a cancellation or withdrawal on a hand-linked order', { externalOrderId: String(wcOrder.id), error: e instanceof Error ? e.constructor.name : typeof e })
    return false
  }
}
