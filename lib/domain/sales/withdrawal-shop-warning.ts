import { logActivity } from '@/lib/activity-log'

/**
 * A shop order shipped in IMS after its EU withdrawal request was approved: no completion or hold release is queued for it,
 * so it can still read On Hold or Processing in WooCommerce. Said once, by whichever path shipped the order.
 */
export async function warnShopStatusAfterApprovedWithdrawal(orderId: string, orderRef: string): Promise<void> {
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'withdrawal_finished_check_shop_status',
    tag: 'sync',
    level: 'WARNING',
    description: `Order ${orderRef} was marked as shipped after its EU withdrawal request was approved. IMS did not ask WooCommerce to change the shop order. Check the status of the order in WooCommerce and correct it there if needed.`,
    metadata: { orderNumber: orderRef },
    resolveUser: false,
  })
}
