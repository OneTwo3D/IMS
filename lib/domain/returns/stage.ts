/**
 * THE STAGE OF A RETURN CASE. A stage is never set by hand: `deriveReturnCaseStage` works it out from the facts, and
 * `restageReturnCase` is the only code that writes `stage`, `outcome` and `closedAt` (tests/returns/boundaries.test.ts).
 * Every change to a case, its lines, amounts, receipts or refunds calls `restageReturnCase` in the same transaction.
 *
 * Five stages. When several apply, the first in this order wins: TO_DECIDE, STOPPING, REFUND_DUE, WAITING_GOODS, CLOSED.
 */
import type { Prisma, ReturnCaseOutcome, ReturnCaseSource, ReturnCaseStage, ReturnCaseRoute } from '@/app/generated/prisma/client'
import { NEVER_SHIPS_LINE } from '@/lib/domain/accounting/no-shipment-release'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { readRefundPayment } from '@/lib/domain/returns/refund-payment'
import { syncReturnHold } from '@/lib/domain/returns/return-hold'

export type StageLineFacts = {
  route: ReturnCaseRoute | null
  approvedQty: Decimal
  /** CANCEL units confirmed stopped: they will not ship. */
  stoppedQty: Decimal
  /** Units a refund of this case already covers: cancelled units on CANCEL lines, `paidForQty` on RETURN lines. */
  refundedQty: Decimal
  receivedQty: Decimal
  scrappedQty: Decimal
  notArrivedQty: Decimal
  payBeforeGoods: boolean
  /** Agreed at 0, or a line that cost nothing: no money is ever owed for it. */
  nothingToPay: boolean
}

export type StageFacts = {
  decided: boolean
  rejected: boolean
  withdrawn: boolean
  /** A question only a person can answer. Goods that arrive after "never arrived" or on a closed case ask one (goods-in.ts). */
  openQuestion: boolean
  /** The case is closed as "replaced": nothing more is payable. */
  replaced: boolean
  /** The payment was never taken and the order is cancelled. Nothing records this yet. */
  notCharged: boolean
  lines: readonly StageLineFacts[]
  /** Money without an item that no refund covers yet. */
  amountsOutstanding: boolean
  /** One entry per refund of the case that is not deleted. */
  refunds: ReadonlyArray<{ paid: boolean }>
}

export type DerivedStage = { stage: ReturnCaseStage; outcome: ReturnCaseOutcome | null }

const ZERO = toDecimal(0)
const atLeastZero = (value: Decimal): Decimal => (value.gt(0) ? value : ZERO)

/** CANCEL units that may still ship: approved, not confirmed stopped, and not refunded (a refund of them proves they did not ship). */
export function unstoppedQty(line: StageLineFacts): Decimal {
  if (line.route !== 'CANCEL') return ZERO
  const settled = line.stoppedQty.gt(line.refundedQty) ? line.stoppedQty : line.refundedQty
  return atLeastZero(line.approvedQty.sub(settled))
}

/** RETURN units neither arrived (booked in or scrapped) nor written off as never arrived. */
export function outstandingGoodsQty(line: StageLineFacts): Decimal {
  if (line.route !== 'RETURN') return ZERO
  return atLeastZero(line.approvedQty.sub(line.receivedQty).sub(line.scrappedQty).sub(line.notArrivedQty))
}

/** Units that can be paid back now and that no refund covers yet. */
export function payableQty(line: StageLineFacts): Decimal {
  if (line.nothingToPay) return ZERO
  if (line.route === 'CANCEL') {
    const stopped = line.stoppedQty.lt(line.approvedQty) ? line.stoppedQty : line.approvedQty
    return atLeastZero(stopped.sub(line.refundedQty))
  }
  if (line.route !== 'RETURN') return ZERO
  const arrived = line.receivedQty.add(line.scrappedQty)
  const earned = line.payBeforeGoods || arrived.gt(line.approvedQty) ? line.approvedQty : arrived
  return atLeastZero(earned.sub(line.refundedQty))
}

export function deriveReturnCaseStage(facts: StageFacts): DerivedStage {
  const ended = facts.rejected || facts.withdrawn
  const open = (stage: ReturnCaseStage): DerivedStage => ({ stage, outcome: null })
  if (facts.openQuestion || (!facts.decided && !ended)) return open('TO_DECIDE')
  const lines = ended ? [] : facts.lines
  if (lines.some((line) => unstoppedQty(line).gt(0))) return open('STOPPING')
  const goodsOutstanding = lines.some((line) => outstandingGoodsQty(line).gt(0))
  const nothingMorePayable = ended || facts.replaced || facts.notCharged
  if (facts.refunds.some((refund) => !refund.paid)) return open('REFUND_DUE')
  if (!nothingMorePayable) {
    if (lines.some((line) => payableQty(line).gt(0))) return open('REFUND_DUE')
    // Money without an item is paid with the items; on its own it is payable once no goods are awaited.
    if (facts.amountsOutstanding && !goodsOutstanding) return open('REFUND_DUE')
  }
  if (goodsOutstanding) return open('WAITING_GOODS')
  const outcome: ReturnCaseOutcome = facts.withdrawn ? 'WITHDRAWN_BY_CUSTOMER'
    : facts.rejected ? 'REJECTED'
      : facts.replaced ? 'REPLACED'
        : facts.notCharged ? 'NOT_CHARGED'
          : facts.refunds.length > 0 ? 'REFUNDED'
            : 'NO_REFUND'
  return { stage: 'CLOSED', outcome }
}

export const RETURN_CASE_FACTS_SELECT = {
  id: true,
  orderId: true,
  stage: true,
  outcome: true,
  decidedAt: true,
  rejectedAt: true,
  withdrawnAt: true,
  replacementOrderId: true,
  openQuestion: true,
  closedAt: true,
  order: { select: { taxForeign: true, status: true } },
  lines: {
    select: {
      id: true, salesOrderLineId: true, route: true, approvedQty: true, stoppedQty: true, receivedQty: true, scrappedQty: true,
      notArrivedQty: true, payBeforeGoods: true, agreedNet: true,
      salesOrderLine: { select: { totalForeign: true } },
    },
  },
  amounts: { select: { id: true, refundId: true } },
  refunds: {
    where: { deletedAt: null },
    select: {
      id: true, refundedAt: true, paymentState: true, settledAt: true, storeCreditRefund: true, totalForeign: true, totalsBasis: true,
      statedGrossForeign: true, storefrontAmountForeign: true,
      lines: { select: { returnCaseLineId: true, qty: true, paidForQty: true } },
    },
  },
} satisfies Prisma.ReturnCaseSelect

export type ReturnCaseFactsRow = Prisma.ReturnCaseGetPayload<{ select: typeof RETURN_CASE_FACTS_SELECT }>

/** The order lines among `orderLineIds` that never ship (services, gift cards typed NON_INVENTORY, fee lines). */
export async function neverShippingLineIds(client: Prisma.TransactionClient, orderLineIds: readonly string[]): Promise<Set<string>> {
  if (orderLineIds.length === 0) return new Set()
  const rows = await client.salesOrderLine.findMany({
    where: { AND: [{ id: { in: [...orderLineIds] } }, NEVER_SHIPS_LINE] },
    select: { id: true },
  })
  return new Set(rows.map((row) => row.id))
}

/**
 * The stored rows as stage facts. A CANCEL unit of goods is stopped once confirmed (`stoppedQty`); a line that never ships
 * needs no stopping, and nothing on a CANCELLED order can still ship. An amount without an item is covered once it names a
 * refund of the case that is not deleted. UNTIL A LATER STEP RECORDS IT there is no "never charged".
 */
export function stageFactsOf(row: ReturnCaseFactsRow, neverShips: ReadonlySet<string>): StageFacts {
  const cancelledOrder = row.order.status === 'CANCELLED'
  const refundLines = row.refunds.flatMap((refund) => refund.lines)
  return {
    decided: row.decidedAt !== null,
    rejected: row.rejectedAt !== null,
    withdrawn: row.withdrawnAt !== null,
    openQuestion: row.openQuestion !== null,
    replaced: row.replacementOrderId !== null,
    notCharged: false,
    lines: row.lines.map((line) => {
      const approvedQty = toDecimal(line.approvedQty ?? 0)
      const covered = refundLines.filter((refundLine) => refundLine.returnCaseLineId === line.id)
      return {
        route: line.route,
        approvedQty,
        stoppedQty: cancelledOrder || neverShips.has(line.salesOrderLineId) ? approvedQty : toDecimal(line.stoppedQty),
        refundedQty: covered.reduce((sum, refundLine) => sum.add(toDecimal((line.route === 'CANCEL' ? refundLine.qty : refundLine.paidForQty) ?? 0)), ZERO),
        receivedQty: toDecimal(line.receivedQty),
        scrappedQty: toDecimal(line.scrappedQty),
        notArrivedQty: toDecimal(line.notArrivedQty),
        payBeforeGoods: line.payBeforeGoods,
        // Units not to be sent come off the order only by a refund of them, also one of 0.
        nothingToPay: toDecimal(line.agreedNet ?? line.salesOrderLine.totalForeign).isZero()
          && !(line.route === 'CANCEL' && !cancelledOrder && !neverShips.has(line.salesOrderLineId)),
      }
    }),
    amountsOutstanding: row.amounts.some((amount) => !row.refunds.some((refund) => refund.id === amount.refundId)),
    refunds: row.refunds.map((refund) => ({ paid: readRefundPayment(refund, row.order).paid })),
  }
}

export type ReturnCaseChange = {
  /** What happened, for the timeline: `opened`, `approved`, ... */
  code: string
  now: Date
  actorId?: string | null
  source?: ReturnCaseSource | null
  /** Ids and quantities only. Never text a person typed: events are kept when the customer is erased. */
  data?: Prisma.InputJsonValue
}

/**
 * Re-derive the stage of a case after a change, store it, and write the timeline row. The caller holds the order lock and
 * has already made its change in `tx`. `opening` is true for the event that creates the case (no stage before it). With
 * `onlyIfChanged` nothing is written, not even a timeline row, when the stage and outcome stay as they were.
 */
export async function restageReturnCase(
  tx: Prisma.TransactionClient,
  caseId: string,
  change: ReturnCaseChange,
  options: { opening?: boolean; onlyIfChanged?: boolean } = {},
): Promise<DerivedStage> {
  const row = await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: RETURN_CASE_FACTS_SELECT })
  const neverShips = await neverShippingLineIds(tx, row.lines.map((line) => line.salesOrderLineId))
  // Every change to a case passes here, so its hold on the order can never be left behind.
  await syncReturnHold(tx, row, neverShips, change.now)
  const derived = deriveReturnCaseStage(stageFactsOf(row, neverShips))
  if (options.onlyIfChanged && derived.stage === row.stage && derived.outcome === row.outcome) return derived
  await tx.returnCase.update({
    where: { id: caseId },
    data: { stage: derived.stage, outcome: derived.outcome, closedAt: derived.stage === 'CLOSED' ? row.closedAt ?? change.now : null },
  })
  await tx.returnCaseEvent.create({
    data: {
      caseId,
      at: change.now,
      code: change.code,
      fromStage: options.opening ? null : row.stage,
      toStage: derived.stage,
      actorId: change.actorId ?? null,
      source: change.source ?? null,
      ...(change.data === undefined ? {} : { data: change.data }),
    },
  })
  return derived
}

/**
 * The order itself changed (cancelled, reopened, edited): re-derive every case on it, in the SAME transaction. The caller
 * holds the order lock. An order without a case is one read and no write.
 */
export async function restageReturnCasesOfOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  change: ReturnCaseChange,
  options: { onlyIfChanged?: boolean } = {},
): Promise<void> {
  const cases = await tx.returnCase.findMany({ where: { orderId }, select: { id: true }, orderBy: { id: 'asc' } })
  for (const { id } of cases) await restageReturnCase(tx, id, change, options)
}
