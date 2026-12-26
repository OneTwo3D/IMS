import {
  PURCHASE_ORDER_STATUSES,
  REFUND_STATUSES,
  SALES_ORDER_STATUSES,
  SHIPMENT_STATUSES,
  STOCK_TRANSFER_STATUSES,
  type PurchaseOrderStatus,
  type RefundStatus,
  type SalesOrderStatus,
  type ShipmentStatus,
  type StockTransferStatus,
} from './status-types'
import { canTransitionPurchaseOrder } from './purchase-order-state'
import { canTransitionRefund } from './refund-state'
import { canTransitionSalesOrder } from './sales-order-state'
import { canTransitionShipment } from './shipment-state'
import { canTransitionStockTransfer } from './stock-transfer-state'

export type WorkflowTransitionGuardResult =
  | { success: true }
  | { success: false; error: string }

const LINKED_FREIGHT_RECEIPT_STATUSES = new Set<PurchaseOrderStatus>([
  'PO_SENT',
  'SHIPPED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
])

function isKnownStatus<Status extends string>(
  statuses: readonly Status[],
  status: string,
): status is Status {
  return statuses.includes(status as Status)
}

function validateWorkflowTransition<Status extends string>(
  workflow: string,
  statuses: readonly Status[],
  from: string,
  to: string,
  canTransitionWorkflow: (from: Status, to: Status) => boolean,
): WorkflowTransitionGuardResult {
  if (!isKnownStatus(statuses, from)) {
    return { success: false, error: `Unknown current ${workflow} status: ${from}` }
  }
  if (!isKnownStatus(statuses, to)) {
    return { success: false, error: `Unknown target ${workflow} status: ${to}` }
  }
  if (!canTransitionWorkflow(from, to)) {
    return { success: false, error: `Cannot transition ${workflow} from ${from} to ${to}` }
  }
  return { success: true }
}

export function validateSalesOrderStatusTransition(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  return validateWorkflowTransition<SalesOrderStatus>(
    'sales order',
    SALES_ORDER_STATUSES,
    from,
    to,
    canTransitionSalesOrder,
  )
}

export function validateManualSalesOrderStatusTransition(
  from: string,
  to: string,
  options: { bypass?: boolean } = {},
): WorkflowTransitionGuardResult {
  if (options.bypass) return { success: true }

  if (to === 'PARTIALLY_REFUNDED' || to === 'REFUNDED') {
    return {
      success: false,
      error: 'Use the refund workflow to update refund status.',
    }
  }

  return validateSalesOrderStatusTransition(from, to)
}

export function validateRefundSalesOrderStatusUpdate(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  if (from === to) return { success: true }
  return validateSalesOrderStatusTransition(from, to)
}

export function validateLinkedFreightReceiptStatus(
  status: string,
): WorkflowTransitionGuardResult {
  if (!isKnownStatus(PURCHASE_ORDER_STATUSES, status)) {
    return { success: false, error: `Unknown current purchase order status: ${status}` }
  }
  // Only states committed to receiving can be auto-received from linked freight.
  // Pre-commitment and post-completion states are intentionally rejected.
  if (LINKED_FREIGHT_RECEIPT_STATUSES.has(status)) {
    return { success: true }
  }
  return {
    success: false,
    error: `Cannot mark linked freight purchase order as received from ${status}`,
  }
}

export function validatePurchaseReceiptStatusUpdate(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  if (from === 'PARTIALLY_RECEIVED' && to === 'PARTIALLY_RECEIVED') return { success: true }
  return validatePurchaseOrderStatusTransition(from, to)
}

/** The order statuses a supplier replacement may reopen for receiving although the transition table gives them no way back. */
const REPLACEMENT_REOPENABLE_PO_STATUSES: ReadonlySet<string> = new Set(['RECEIVED', 'INVOICED'])

/**
 * A SUPPLIER REPLACEMENT RETURN ONLY: a fully received order expects goods again. Deliberately not in the transition table, which the WMS
 * book-in and the alignment write through: nothing else may take a RECEIVED or INVOICED order back to PARTIALLY_RECEIVED.
 */
export function validateReplacementReopen(from: string): WorkflowTransitionGuardResult {
  if (REPLACEMENT_REOPENABLE_PO_STATUSES.has(from)) return { success: true }
  return { success: false, error: `Cannot reopen a purchase order for a supplier replacement from ${from}` }
}

/** The order statuses from which closed units may be reopened. A CLOSED or CANCELLED order expects nothing more. */
const SHORT_CLOSING_REOPENABLE_PO_STATUSES: ReadonlySet<string> = new Set(['PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED'])

/** UNDOING A CLOSING OF MISSING UNITS ONLY, like the replacement reopen above and for the same reason not in the transition table. */
export function validateShortClosingUndoReopen(from: string): WorkflowTransitionGuardResult {
  if (SHORT_CLOSING_REOPENABLE_PO_STATUSES.has(from)) return { success: true }
  return { success: false, error: `Closed units cannot be reopened on a ${from} order.` }
}

export function validateShipmentStatusTransition(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  return validateWorkflowTransition<ShipmentStatus>(
    'shipment',
    SHIPMENT_STATUSES,
    from,
    to,
    canTransitionShipment,
  )
}

export function validatePurchaseOrderStatusTransition(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  return validateWorkflowTransition<PurchaseOrderStatus>(
    'purchase order',
    PURCHASE_ORDER_STATUSES,
    from,
    to,
    canTransitionPurchaseOrder,
  )
}

export function validateRefundStatusTransition(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  return validateWorkflowTransition<RefundStatus>(
    'refund',
    REFUND_STATUSES,
    from,
    to,
    canTransitionRefund,
  )
}

export function validateStockTransferStatusTransition(
  from: string,
  to: string,
): WorkflowTransitionGuardResult {
  return validateWorkflowTransition<StockTransferStatus>(
    'stock transfer',
    STOCK_TRANSFER_STATUSES,
    from,
    to,
    canTransitionStockTransfer,
  )
}
