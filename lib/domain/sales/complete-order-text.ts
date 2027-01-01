/** The wording around Complete on the sales order page. Import-free. Says what updateSalesOrderStatus does for COMPLETED, no more. */

export const COMPLETED_ORDERS_HREF = '/sales?status=COMPLETED'

export function completeHint(deliveryTrackingEnabled: boolean): string {
  return 'Complete closes the order: it leaves the default Sales Orders list. No invoice, payment or shipment changes, and nothing is sent to the customer or the shop.'
    + (deliveryTrackingEnabled ? ' Automatic delivery checks cover Shipped orders only, so a completed order is not marked Delivered by itself.' : '')
}

export const COMPLETED_NOTICE = 'Order completed. It is no longer in the default Sales Orders list; find it under the Completed status.'
