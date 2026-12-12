import { db } from '@/lib/db'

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

/** The ONE log line a skipped delivery leaves (console only: a busy order must not fill the activity log). */
export function noteHandLinkedSkip(route: string, externalOrderId: string | number): void {
  console.info(`[wc-hand-link] ${route}: WooCommerce order ${externalOrderId} is linked by hand and handled outside import; delivery skipped`)
}
