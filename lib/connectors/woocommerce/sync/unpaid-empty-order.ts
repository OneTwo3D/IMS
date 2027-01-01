/**
 * AN UNPAID ORDER WITH NO LINES IS NOT CREATED IN IMS. An order built by hand in the shop admin exists for a while as an unpaid order with no
 * lines; an imported order's lines are not rewritten from later deliveries, so importing it then would leave the IMS order empty for good.
 * Left out, it arrives whole with a later delivery (WooCommerce moves its modified time on every save).
 *
 * Only the CREATE is concerned: an order IMS holds takes the update path as before.
 */
import type { SalesOrderStatus } from '@/app/generated/prisma/client'
import type { WcFullOrder } from './types'

const UNPAID_IMS_STATUSES: ReadonlySet<SalesOrderStatus> = new Set<SalesOrderStatus>(['PENDING_PAYMENT', 'CANCELLED'])

/**
 * True only when the payload STATES an empty `line_items` array (an absent one says nothing about the lines, see wc-seen-lines.ts), carries no
 * fee line, no paid date, and its status reads (`readWcOrderStatus`) as waiting for payment or cancelled. Pure.
 */
export function isUnpaidWcOrderWithoutLines(
  wcOrder: Pick<WcFullOrder, 'line_items' | 'fee_lines' | 'date_paid_gmt'>,
  imsStatus: SalesOrderStatus,
): boolean {
  return Array.isArray(wcOrder.line_items) && wcOrder.line_items.length === 0
    && !wcOrder.fee_lines?.length
    && !String(wcOrder.date_paid_gmt ?? '').trim()
    && UNPAID_IMS_STATUSES.has(imsStatus)
}
