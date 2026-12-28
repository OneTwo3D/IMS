/**
 * THE STAGE OF A RETURN CASE. A stage is never set by hand: `deriveReturnCaseStage` works it out from the facts, and
 * `restageReturnCase` is the only code that writes `stage`, `outcome` and `closedAt` (tests/returns/boundaries.test.ts).
 * Every change to a case, its lines, amounts, receipts or refunds calls `restageReturnCase` in the same transaction.
 *
 * Five stages. When several apply, the first in this order wins: TO_DECIDE, STOPPING, REFUND_DUE, WAITING_GOODS, CLOSED.
 */
import type { Prisma, ReturnCaseOutcome, ReturnCaseSource, ReturnCaseStage, ReturnCaseRoute } from '@/app/generated/prisma/client'
import { SALES_INVOICE_SYNC_TYPES } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { MAY_HAVE_REACHED_LEDGER_WHERE } from '@/lib/domain/accounting/ledger-standing'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { NEVER_SHIPS_LINE } from '@/lib/domain/accounting/no-shipment-release'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { coverOf, orderRoom, ORDER_ROOM_SELECT } from '@/lib/domain/returns/case-cover'
import { owedRests, REST_EVENT_CODES } from '@/lib/domain/returns/owed-rest'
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
  /** Units of the order line that no refund has taken (case-cover.ts). Absent: not limited. */
  unitsLeft?: Decimal
  /** False: no money is left on the order line or the order. */
  moneyLeft?: boolean
}

export type StageFacts = {
  decided: boolean
  rejected: boolean
  withdrawn: boolean
  /** A question only a person can answer. Goods that arrive after "never arrived" or on a closed case ask one (goods-in.ts). */
  openQuestion: boolean
  /** The case is closed as "replaced": nothing more is payable. */
  replaced: boolean
  /** The order is cancelled, was never paid or invoiced, and this case is for everything on it that ships. */
  notCharged: boolean
  lines: readonly StageLineFacts[]
  /** Money without an item that no refund covers yet. */
  amountsOutstanding: boolean
  /** One entry per refund of the case that is not deleted. */
  refunds: ReadonlyArray<{ paid: boolean }>
  /** A second request for the rest of a payment is still to be made (owed-rest.ts). */
  restOwed?: boolean
}

export type DerivedStage = { stage: ReturnCaseStage; outcome: ReturnCaseOutcome | null }

const ZERO = toDecimal(0)
const atLeastZero = (value: Decimal): Decimal => (value.gt(0) ? value : ZERO)
/** Never more than the order line still has. */
const within = (line: StageLineFacts, value: Decimal): Decimal => (line.unitsLeft && line.unitsLeft.lt(value) ? line.unitsLeft : value)

/** CANCEL units that may still ship: approved, not confirmed stopped, and not refunded (a refund of them proves they did not ship). */
export function unstoppedQty(line: Pick<StageLineFacts, 'route' | 'approvedQty' | 'stoppedQty' | 'refundedQty' | 'unitsLeft'>): Decimal {
  if (line.route !== 'CANCEL') return ZERO
  const settled = line.stoppedQty.gt(line.refundedQty) ? line.stoppedQty : line.refundedQty
  const rest = atLeastZero(line.approvedQty.sub(settled))
  if (!line.unitsLeft) return rest
  // Units confirmed stopped and not refunded are still on the order: they take their part of what is left of the line.
  const room = atLeastZero(line.unitsLeft.sub(atLeastZero(line.stoppedQty.sub(line.refundedQty))))
  return room.lt(rest) ? room : rest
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
    return within(line, atLeastZero(stopped.sub(line.refundedQty)))
  }
  // A returned unit is paid with money only: with none left there is nothing to pay it with.
  if (line.route !== 'RETURN' || line.moneyLeft === false) return ZERO
  const arrived = line.receivedQty.add(line.scrappedQty)
  const earned = line.payBeforeGoods || arrived.gt(line.approvedQty) ? line.approvedQty : arrived
  return within(line, atLeastZero(earned.sub(line.refundedQty)))
}

export function deriveReturnCaseStage(facts: StageFacts): DerivedStage {
  const ended = facts.rejected || facts.withdrawn
  const open = (stage: ReturnCaseStage): DerivedStage => ({ stage, outcome: null })
  if (facts.openQuestion || (!facts.decided && !ended)) return open('TO_DECIDE')
  const lines = ended ? [] : facts.lines
  if (lines.some((line) => unstoppedQty(line).gt(0))) return open('STOPPING')
  const goodsOutstanding = lines.some((line) => outstandingGoodsQty(line).gt(0))
  const nothingMorePayable = ended || facts.replaced || facts.notCharged
  if (facts.restOwed || facts.refunds.some((refund) => !refund.paid)) return open('REFUND_DUE')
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

/**
 * NOTHING CAN BE REQUESTED YET only because a stop is unconfirmed: no unit is payable, even paid before the goods arrive,
 * and no amount is payable on its own (case-refund.ts).
 */
export function onlyAStopBlocksRefund(facts: StageFacts): boolean {
  return facts.lines.some((line) => unstoppedQty(line).gt(0))
    && !facts.lines.some((line) => payableQty({ ...line, payBeforeGoods: true }).gt(0))
    && !(facts.amountsOutstanding && !facts.lines.some((line) => outstandingGoodsQty(line).gt(0)))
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
  order: {
    select: {
      taxForeign: true, status: true, noRefundClosedAt: true, paidAt: true, invoiceNumber: true, accountingInvoiceId: true, storeCreditForeign: true,
      payments: { where: { refundId: null }, take: 1, select: { id: true } },
      ...ORDER_ROOM_SELECT,
    },
  },
  lines: {
    select: {
      id: true, salesOrderLineId: true, componentProductId: true, route: true, approvedQty: true, stoppedQty: true, receivedQty: true, scrappedQty: true,
      notArrivedQty: true, payBeforeGoods: true, agreedNet: true,
      salesOrderLine: { select: { totalForeign: true } },
      // Also lines of a refund made outside the case that gave back units it claims (outside-refunds.ts).
      refundLines: { where: { refund: { deletedAt: null } }, select: { qty: true, paidForQty: true } },
    },
  },
  amounts: { select: { id: true, refundId: true, kind: true, salesOrderLineId: true } },
  events: { where: { code: { in: [...REST_EVENT_CODES] } }, orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true, data: true } },
  refunds: {
    where: { deletedAt: null },
    select: {
      id: true, refundedAt: true, paymentState: true, settledAt: true, storeCreditRefund: true, totalForeign: true, totalsBasis: true,
      statedGrossForeign: true, storefrontAmountForeign: true, paidGrossForeign: true,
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

/** The order lines to ask `neverShippingLineIds` about for these rows: those of the cases and all others of their orders. */
export function factsLineIds(rows: ReadonlyArray<Pick<ReturnCaseFactsRow, 'lines' | 'order'>>): string[] {
  return [...new Set(rows.flatMap((row) => [...row.lines.map((line) => line.salesOrderLineId), ...row.order.lines.map((line) => line.id)]))]
}

/**
 * NEVER CHARGED. Nothing was taken and nothing billed (no payment, no store credit, no invoice, no refund), and every line of the order that
 * ships is wholly on this case's "do not send" lines. A case for part of an order is not.
 */
function neverChargedInFull(row: ReturnCaseFactsRow, neverShips: ReadonlySet<string>): boolean {
  const { order } = row
  if (order.paidAt !== null || order.payments.length > 0 || order.invoiceNumber || order.accountingInvoiceId || order.refunds.length > 0) return false
  // Store credit is a payment of part of the order (schema: storeCreditForeign).
  if (toDecimal(order.storeCreditForeign ?? 0).gt(0)) return false
  const notToSend = (lineId: string) => row.lines
    .filter((line) => line.route === 'CANCEL' && line.componentProductId === null && line.salesOrderLineId === lineId)
    .reduce((sum, line) => sum.add(toDecimal(line.approvedQty ?? 0)), ZERO)
  return row.lines.some((line) => line.route === 'CANCEL' && toDecimal(line.approvedQty ?? 0).gt(0))
    && order.lines.every((line) => neverShips.has(line.id) || notToSend(line.id).gte(toDecimal(line.qty)))
}

/**
 * The stored rows as stage facts. A CANCEL unit of goods is stopped once confirmed (`stoppedQty`); a line that never ships
 * needs no stopping, and nothing on a CANCELLED order can still ship. An amount without an item is covered once it names a
 * refund of the case that is not deleted. `neverShips` covers every line of the order (factsLineIds).
 */
export function stageFactsOf(row: ReturnCaseFactsRow, neverShips: ReadonlySet<string>, options: { ignoreRoom?: boolean } = {}): StageFacts {
  const cancelledOrder = row.order.status === 'CANCELLED'
  // Closed without a refund (unpaid, its invoice gone): what had not shipped never will, and nothing is owed for it.
  const closedUnpaid = row.order.noRefundClosedAt !== null
  const room = options.ignoreRoom ? null : orderRoom(row.order)
  const cover = coverOf(row.order.refunds)
  return {
    decided: row.decidedAt !== null,
    rejected: row.rejectedAt !== null,
    withdrawn: row.withdrawnAt !== null,
    openQuestion: row.openQuestion !== null,
    replaced: row.replacementOrderId !== null,
    notCharged: cancelledOrder && neverChargedInFull(row, neverShips),
    lines: row.lines.map((line) => {
      const approvedQty = toDecimal(line.approvedQty ?? 0)
      return {
        route: line.route,
        approvedQty,
        stoppedQty: cancelledOrder || neverShips.has(line.salesOrderLineId) || (closedUnpaid && line.route === 'CANCEL') ? approvedQty : toDecimal(line.stoppedQty),
        refundedQty: cover.filter((part) => part.caseLineId === line.id).reduce(
          (sum, part) => sum.add(toDecimal(part.qty)),
          line.refundLines.reduce((sum, refundLine) => sum.add(toDecimal((line.route === 'CANCEL' ? refundLine.qty : refundLine.paidForQty) ?? 0)), ZERO),
        ),
        // A kit component is counted by its kit, not by the order line.
        ...(room ? { ...(line.componentProductId === null ? { unitsLeft: room.units(line.salesOrderLineId) } : {}), moneyLeft: room.money(line.salesOrderLineId) } : {}),
        receivedQty: toDecimal(line.receivedQty),
        scrappedQty: toDecimal(line.scrappedQty),
        notArrivedQty: toDecimal(line.notArrivedQty),
        payBeforeGoods: line.payBeforeGoods,
        // Units not to be sent come off the order only by a refund of them, also one of 0.
        nothingToPay: (closedUnpaid && line.route === 'CANCEL') || (toDecimal(line.agreedNet ?? line.salesOrderLine.totalForeign).isZero()
          && !(line.route === 'CANCEL' && !cancelledOrder && !neverShips.has(line.salesOrderLineId))),
      }
    }),
    amountsOutstanding: row.amounts.some((amount) => !row.refunds.some((refund) => refund.id === amount.refundId)
      && (!room || (amount.kind === 'SHIPPING' ? room.shipping() : room.itemMoney(amount.salesOrderLineId)))),
    restOwed: owedRests(row.events).length > 0,
    refunds: row.refunds.map((refund) => ({ paid: readRefundPayment(refund, row.order).paid })),
  }
}

/**
 * The order of this case was never charged and cancelling it would close the case as "not charged": the next step is to
 * cancel it. Only an approved case that still waits for a stop or a refund.
 */
export function cancelWouldCloseIt(row: ReturnCaseFactsRow, neverShips: ReadonlySet<string>): boolean {
  return row.decidedAt !== null && row.rejectedAt === null && row.withdrawnAt === null && row.openQuestion === null && row.replacementOrderId === null
    && row.order.status !== 'CANCELLED' && neverChargedInFull(row, neverShips)
}

/** The cases among `caseIds` whose next step is to cancel their order (next-step.ts). */
export async function readCasesAwaitingCancel(client: Prisma.TransactionClient, caseIds: readonly string[]): Promise<Set<string>> {
  if (caseIds.length === 0) return new Set()
  const rows = await client.returnCase.findMany({
    where: {
      id: { in: [...caseIds] }, stage: { in: ['STOPPING', 'REFUND_DUE'] },
      order: { status: { not: 'CANCELLED' }, paidAt: null, accountingInvoiceId: null },
    },
    select: RETURN_CASE_FACTS_SELECT,
  })
  if (rows.length === 0) return new Set()
  const neverShips = await neverShippingLineIds(client, factsLineIds(rows))
  const closing = rows.filter((row) => cancelWouldCloseIt(row, neverShips))
  const invoiced = await readOrdersWithStandingSalesInvoice(client, closing.map((row) => row.orderId))
  return new Set(closing.filter((row) => !invoiced.has(row.orderId)).map((row) => row.id))
}

/**
 * The orders among `orderIds` for which a sales invoice may stand in the ledger. A parallel-run draft has no ledger effect,
 * and a document whose deletion IMS has completed is gone, although its sync row stays as it was.
 */
async function readOrdersWithStandingSalesInvoice(client: Prisma.TransactionClient, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set()
  const rows = await client.accountingSyncLog.findMany({
    where: { referenceType: 'SalesOrder', referenceId: { in: [...orderIds] }, type: { in: [...SALES_INVOICE_SYNC_TYPES] }, ...MAY_HAVE_REACHED_LEDGER_WHERE },
    select: { referenceId: true, externalTransactionId: true, payload: true },
  })
  const invoices = rows.filter((row) => !isParallelDraftSyncRow(row))
  if (invoices.length === 0) return new Set()
  const deleted = new Set((await client.accountingDocumentDeletion.findMany({
    where: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: { in: [...orderIds] }, state: 'COMPLETED' },
    select: { externalDocumentId: true },
  })).map((deletion) => deletion.externalDocumentId))
  return new Set(invoices.filter((row) => !row.externalTransactionId || !deleted.has(row.externalTransactionId)).map((row) => row.referenceId))
}

/**
 * The stored facts, plus the one thing the order row cannot say. A sales invoice may stand in the ledger although the order
 * holds neither its number nor its id (the write back of the id failed, or has not run yet): then the order was not "never
 * charged". Writing that id back later therefore changes no case.
 */
export async function readStageFacts(
  client: Prisma.TransactionClient,
  row: ReturnCaseFactsRow,
  neverShips: ReadonlySet<string>,
  options: { ignoreRoom?: boolean } = {},
): Promise<StageFacts> {
  const facts = stageFactsOf(row, neverShips, options)
  if (!facts.notCharged) return facts
  return (await readOrdersWithStandingSalesInvoice(client, [row.orderId])).size > 0 ? { ...facts, notCharged: false } : facts
}

/** Timeline code: the units or the money left on the order do not cover what the case asked, so it ends without them. */
export const NOTHING_LEFT_EVENT = 'nothing_left_to_refund'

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
  const stored = await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: RETURN_CASE_FACTS_SELECT })
  // The change being made is a fact too, and its timeline row is written below.
  const row = { ...stored, events: [...stored.events, { code: change.code, data: (change.data ?? null) as Prisma.JsonValue }] }
  const neverShips = await neverShippingLineIds(tx, factsLineIds([row]))
  // Every change to a case passes here, so its hold on the order can never be left behind.
  await syncReturnHold(tx, row, neverShips, change.now)
  const derived = deriveReturnCaseStage(await readStageFacts(tx, row, neverShips))
  if (options.onlyIfChanged && derived.stage === row.stage && derived.outcome === row.outcome) return derived
  // Closed although the case still asked for something: the history says why nothing more was paid.
  const ranOut = derived.stage === 'CLOSED' && row.stage !== 'CLOSED'
    && deriveReturnCaseStage(await readStageFacts(tx, row, neverShips, { ignoreRoom: true })).stage !== 'CLOSED'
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
  if (ranOut) {
    await tx.returnCaseEvent.create({
      data: { caseId, at: change.now, code: NOTHING_LEFT_EVENT, fromStage: derived.stage, toStage: derived.stage, actorId: null, source: null },
    })
  }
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
