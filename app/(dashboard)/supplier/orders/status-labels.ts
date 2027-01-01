/** Purchase order statuses in the supplier's words. Colour and icon stay the central status map's. */
export const SUPPLIER_STATUS_LABELS: Record<string, string> = {
  RFQ_SENT: 'Awaiting your quote',
  QUOTE_RECEIVED: 'Quote submitted',
  PO_SENT: 'Ordered',
  SHIPPED: 'Shipped',
  PARTIALLY_RECEIVED: 'Partly delivered',
  RECEIVED: 'Delivered',
  INVOICED: 'Delivered',
  CLOSED: 'Closed',
  PARTIALLY_RETURNED: 'Partly returned',
  RETURNED: 'Returned',
  CANCELLED: 'Cancelled',
}
