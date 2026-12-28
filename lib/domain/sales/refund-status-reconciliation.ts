import { db } from '@/lib/db'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { refundLimits } from '@/lib/domain/sales/refund-limits'

export type RefundStatusReconciliationSeverity = 'info' | 'warning' | 'critical'

export type RefundStatusReconciliationFinding = {
  severity: RefundStatusReconciliationSeverity
  code: string
  orderId?: string
  refundId?: string
  message: string
  details: unknown
}

export type RefundStatusReconciliationReport = {
  checkedAt: string
  findings: RefundStatusReconciliationFinding[]
  summary: {
    total: number
    info: number
    warning: number
    critical: number
  }
}

export type RefundStatusOrderRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  refundStatus: string
  totalBase: DecimalInput
  taxBase?: DecimalInput
  storeCreditForeign: unknown
  storeCreditAssessment: unknown
  fxRateToBase: unknown
  refunds: Array<{
    id: string
    creditNoteNumber: string | null
    totalBase: DecimalInput
    refundedAt: Date | string
    totalsBasis?: string | null
  }>
}

export type RefundStatusReconciliationClient = {
  salesOrder: {
    findMany(args: unknown): Promise<RefundStatusOrderRow[]>
  }
}

export type RefundStatusReconciliationRows = {
  salesOrders: RefundStatusOrderRow[]
  sourceRowLimitReached: boolean
}

const DEFAULT_SOURCE_ROW_LIMIT = 5000

function orderLabel(order: Pick<RefundStatusOrderRow, 'id' | 'orderNumber' | 'externalOrderNumber'>): string {
  return order.orderNumber ?? order.externalOrderNumber ?? order.id
}

function buildSummary(findings: RefundStatusReconciliationFinding[]): RefundStatusReconciliationReport['summary'] {
  return findings.reduce<RefundStatusReconciliationReport['summary']>(
    (summary, finding) => {
      summary.total += 1
      summary[finding.severity] += 1
      return summary
    },
    { total: 0, info: 0, warning: 0, critical: 0 },
  )
}

// Refund disposition implied by the refund records (null = no refunds = NONE).
/** The writer's own ceiling (`refundLimits`), so the two cannot disagree. */
const limitsOf = (order: RefundStatusOrderRow) => refundLimits({ ...order, taxBase: order.taxBase }, order.refunds)

function expectedRefundDisposition(order: RefundStatusOrderRow): 'FULL' | 'PARTIAL' | 'UNKNOWN' | null {
  if (order.refunds.length === 0) return null
  // Refund totals are stored NET, so compare against the NET order total, store credit included — the same definition
  // createSalesOrderRefund classifies on. But mirror its fail-safe: the net total is only sound when EVERY refund is NET-basis.
  // If any refund is legacy/unknown (NULL basis), its stored total may be GROSS and can't be summed with NET totals safely — return
  // 'UNKNOWN' so this order is NOT flagged as a false mismatch, rather than asserting FULL/PARTIAL against a mixed-unit sum.
  const limits = limitsOf(order)
  if (!limits.allNet) return 'UNKNOWN'
  if (limits.netOrderTotal <= 0) return limits.refunded >= 0 ? 'FULL' : 'PARTIAL'
  return limits.wouldBeFull() ? 'FULL' : 'PARTIAL'
}

export function evaluateRefundStatusReconciliationRows(
  rows: RefundStatusReconciliationRows,
): RefundStatusReconciliationFinding[] {
  const findings: RefundStatusReconciliationFinding[] = []

  if (rows.sourceRowLimitReached) {
    findings.push({
      severity: 'warning',
      code: 'refund_status_reconciliation_row_cap_reached',
      message: 'Refund status reconciliation reached the source row cap; rows are scanned by stable id order, but add pagination or narrow the daily check before trusting a clean result',
      details: {
        sourceRowLimitReached: true,
        coverage: 'bounded_to_first_sourceRowLimit_rows_by_id_asc',
      },
    })
  }

  for (const order of rows.salesOrders) {
    const expectedDisposition = expectedRefundDisposition(order)
    const label = orderLabel(order)
    const refundTotalBase = order.refunds.reduce((sum, refund) => sum.add(toDecimal(refund.totalBase)), toDecimal(0))
    const refundIds = order.refunds.map((refund) => refund.id)

    // o3d-n8p: a legacy/unknown amount-basis refund can't be classified FULL vs PARTIAL (the sum mixes
    // units). But don't SUPPRESS everything: a positive refund with refundStatus=NONE is invalid
    // regardless of basis, so still flag that as critical; otherwise surface an explicit UNKNOWN finding
    // for manual review rather than guessing or going silent.
    if (expectedDisposition === 'UNKNOWN') {
      // Test the basis-INDEPENDENT invariant without summing incomparable amounts: any single positive
      // refund row means the order can't legitimately be NONE. Summing the aggregate would let a +50
      // legacy refund and a -50 correction net to 0 and downgrade a real NONE corruption to a warning.
      if (order.refundStatus === 'NONE' && order.refunds.some((refund) => toDecimal(refund.totalBase).gt(0))) {
        findings.push({
          severity: 'critical',
          code: 'sales_order_refund_status_mismatch',
          orderId: order.id,
          refundId: refundIds[0],
          message: `Sales order ${label} has ${refundIds.length} refund row(s) but refundStatus is NONE`,
          details: {
            status: order.status,
            refundStatus: order.refundStatus,
            expectedDisposition: 'UNKNOWN',
            totalBase: toDecimal(order.totalBase).toString(),
            refundedTotalBase: refundTotalBase.toString(),
            refundIds,
            creditNoteNumbers: order.refunds.map((refund) => refund.creditNoteNumber).filter(Boolean),
          },
        })
      } else {
        findings.push({
          severity: 'warning',
          code: 'sales_order_refund_status_unknown_basis',
          orderId: order.id,
          refundId: refundIds[0],
          message: `Sales order ${label} has refunds on a legacy/unknown amount basis; FULL vs PARTIAL cannot be auto-verified`,
          details: {
            status: order.status,
            refundStatus: order.refundStatus,
            totalBase: toDecimal(order.totalBase).toString(),
            refundedTotalBase: refundTotalBase.toString(),
            refundIds,
          },
        })
      }
      continue
    }

    if (!expectedDisposition && order.refundStatus !== 'NONE') {
      findings.push({
        severity: 'critical',
        code: 'sales_order_refund_status_without_refunds',
        orderId: order.id,
        message: `Sales order ${label} has refundStatus ${order.refundStatus} but no refund rows`,
        details: {
          status: order.status,
          refundStatus: order.refundStatus,
          totalBase: toDecimal(order.totalBase).toString(),
        },
      })
      continue
    }

    if (!expectedDisposition) continue

    if (order.refundStatus !== expectedDisposition) {
      // Marked fully refunded with money left: said as the amount still owed. Nothing is changed by itself.
      const stillToRefund = order.refundStatus === 'FULL' && expectedDisposition === 'PARTIAL'
        ? toDecimal(limitsOf(order).netOrderTotal).sub(refundTotalBase).toFixed(2)
        : null
      findings.push({
        severity: 'critical',
        code: 'sales_order_refund_status_mismatch',
        orderId: order.id,
        refundId: refundIds[0],
        message: stillToRefund === null
          ? `Sales order ${label} refund total implies ${expectedDisposition} but refundStatus is ${order.refundStatus}`
          : `Sales order ${label} is marked fully refunded, but ${stillToRefund} (without VAT, in the base currency) is still to refund`,
        details: {
          status: order.status,
          refundStatus: order.refundStatus,
          expectedDisposition,
          totalBase: toDecimal(order.totalBase).toString(),
          refundedTotalBase: refundTotalBase.toString(),
          ...(stillToRefund === null ? {} : { stillToRefundBase: stillToRefund }),
          refundIds,
          creditNoteNumbers: order.refunds.map((refund) => refund.creditNoteNumber).filter(Boolean),
        },
      })
    }
  }

  return findings
}

export async function collectRefundStatusReconciliationRows(
  client: RefundStatusReconciliationClient = db as unknown as RefundStatusReconciliationClient,
  options: { sourceRowLimit?: number } = {},
): Promise<RefundStatusReconciliationRows> {
  const sourceRowLimit = Math.max(1, Math.floor(options.sourceRowLimit ?? DEFAULT_SOURCE_ROW_LIMIT))
  const rows = await client.salesOrder.findMany({
    where: {
      OR: [
        { refundStatus: { not: 'NONE' } },
        { refunds: { some: { deletedAt: null } } },
      ],
    },
    orderBy: { id: 'asc' },
    take: sourceRowLimit + 1,
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      status: true,
      refundStatus: true,
      totalBase: true,
      taxBase: true,
      storeCreditForeign: true,
      storeCreditAssessment: true,
      fxRateToBase: true,
      refunds: {
        where: { deletedAt: null },
        orderBy: { refundedAt: 'asc' },
        select: {
          id: true,
          creditNoteNumber: true,
          totalBase: true,
          refundedAt: true,
          totalsBasis: true,
        },
      },
    },
  })

  return {
    salesOrders: rows.slice(0, sourceRowLimit),
    sourceRowLimitReached: rows.length > sourceRowLimit,
  }
}

export async function runRefundStatusReconciliationReport(options: {
  client?: RefundStatusReconciliationClient
  sourceRowLimit?: number
} = {}): Promise<RefundStatusReconciliationReport> {
  const rows = await collectRefundStatusReconciliationRows(
    options.client ?? (db as unknown as RefundStatusReconciliationClient),
    { sourceRowLimit: options.sourceRowLimit },
  )
  const findings = evaluateRefundStatusReconciliationRows(rows)

  return {
    checkedAt: new Date().toISOString(),
    findings,
    summary: buildSummary(findings),
  }
}
