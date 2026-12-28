/**
 * THE RETURN CASE LIST: the rows of the RMA section, its counts, and the cases shown on an order, a customer and the
 * dashboard. The counts and the rows are built from the SAME where-clause, so they cannot disagree, and the number of
 * queries does not grow with the number of rows. Writes nothing.
 *
 * LATE is filtered and ordered in the database: every rule is a condition on stored columns against an instant worked out
 * before the query (next-step.ts). A page is read as up to three consecutive ranges, late open cases, then the other open
 * ones, then closed ones, each oldest first.
 */
import type { Prisma, ReturnCaseKind, ReturnCaseStage, ReturnCaseOutcome } from '@/app/generated/prisma/client'
import { readOpenShopQuestions } from '@/lib/domain/sales/shop-refund-question'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { lineDiscountShares } from '@/lib/domain/returns/case-refund-money'
import { caseAmountShown, lineUnitsThatCount, returnCaseMoney, type CaseAmountShown } from '@/lib/domain/returns/amounts'
import { readCasesAwaitingCancel } from '@/lib/domain/returns/stage'
import { dayStart, nextDayStart, todayStart } from '@/lib/domain/returns/dates'
import { readReturnCaseLateLimits } from '@/lib/domain/returns/late-limits'
import { readRefundGrossFromLines } from '@/lib/domain/returns/refund-gross'
import { readRefundPayment } from '@/lib/domain/returns/refund-payment'
import {
  OPEN_STAGES, STAGES_OF_WHO, lateCutoffs, returnCaseLateReasons, returnCaseNextStep,
  type CaseWorkFacts, type LateCutoffs, type LateLimits, type NextStep,
} from '@/lib/domain/returns/next-step'
import { shopRefundOf } from '@/lib/domain/returns/shop-steps'
import type { ReturnCaseListFilters } from '@/lib/domain/returns/list-query'

export * from '@/lib/domain/returns/list-query'

export const RETURN_CASE_PAGE_SIZE = 25
const DAY_MS = 24 * 60 * 60 * 1000

/** The four late rules of next-step.ts, as a condition. */
export function lateReturnCaseWhere(cutoffs: LateCutoffs): Prisma.ReturnCaseWhereInput {
  return {
    stage: { in: [...OPEN_STAGES] },
    OR: [
      { refundDueAt: { not: null, lt: cutoffs.refundDueBefore }, NOT: { stage: 'WAITING_GOODS', refunds: { some: { deletedAt: null } } } },
      { stage: 'WAITING_GOODS', decidedAt: { not: null, lt: cutoffs.goodsBefore } },
      { stage: 'TO_DECIDE', receivedAt: { lt: cutoffs.unansweredBefore } },
      // Requested and not paid: a refund that waits for its payment, as readRefundPayment reads it.
      { refunds: { some: { deletedAt: null, paymentState: { not: null }, settledAt: null, createdAt: { lt: cutoffs.unpaidBefore } } } },
    ],
  }
}

export type ReturnCaseContext = { now: Date; timeZone: string; limits: LateLimits; cutoffs: LateCutoffs }

export async function returnCaseContext(client: Prisma.TransactionClient, now: Date, timeZone: string): Promise<ReturnCaseContext> {
  const limits = await readReturnCaseLateLimits(client)
  return { now, timeZone, limits, cutoffs: lateCutoffs(limits, now, todayStart(now, timeZone)) }
}

/** Everything but the tab, the stage buttons and the page. */
async function baseWhere(client: Prisma.TransactionClient, filters: ReturnCaseListFilters, context: ReturnCaseContext): Promise<Prisma.ReturnCaseWhereInput> {
  const and: Prisma.ReturnCaseWhereInput[] = []
  if (filters.kind) and.push({ kind: filters.kind })
  if (filters.source) and.push({ source: filters.source })
  if (filters.reasonId) and.push({ lines: { some: { reasonId: filters.reasonId } } })
  if (filters.who) and.push({ stage: { in: [...STAGES_OF_WHO[filters.who]] } })
  if (filters.from) and.push({ receivedAt: { gte: dayStart(filters.from, context.timeZone) } })
  if (filters.to) and.push({ receivedAt: { lt: nextDayStart(filters.to, context.timeZone) } })
  if (filters.q) {
    const contains = { contains: filters.q, mode: 'insensitive' as const }
    // A single part of a kit is named on the case by its product id.
    const parts = await client.product.findMany({ where: { sku: contains }, select: { id: true }, take: 200 })
    and.push({
      OR: [
        { number: contains },
        { order: { orderNumber: contains } },
        { order: { externalOrderNumber: contains } },
        { order: { customerName: contains } },
        { order: { customerEmail: contains } },
        { lines: { some: { salesOrderLine: { sku: contains } } } },
        ...(parts.length > 0 ? [{ lines: { some: { componentProductId: { in: parts.map((part) => part.id) } } } }] : []),
      ],
    })
  }
  return and.length > 0 ? { AND: and } : {}
}

const ROW_SELECT = {
  id: true, number: true, kind: true, source: true, stage: true, outcome: true, receivedAt: true, decidedAt: true, rejectedAt: true, refundDueAt: true, openQuestion: true,
  order: {
    select: {
      id: true, status: true, paidAt: true, storeCreditForeign: true, storeCreditAssessment: true, payments: { where: { refundId: null }, take: 1, select: { id: true } },
      orderNumber: true, externalOrderNumber: true, customerId: true, customerName: true, currency: true,
      totalForeign: true, taxForeign: true, shippingForeign: true, discountAmount: true, taxRatePercent: true, discountTaxSplit: true, pricesIncludeVat: true,
    },
  },
  lines: {
    orderBy: [{ salesOrderLineId: 'asc' }, { id: 'asc' }],
    select: {
      salesOrderLineId: true, componentProductId: true, route: true, requestedQty: true, approvedQty: true, receivedQty: true, scrappedQty: true, agreedNet: true,
      salesOrderLine: { select: { sku: true, description: true, qty: true, totalForeign: true, taxForeign: true } },
    },
  },
  amounts: { select: { kind: true, agreedNet: true, salesOrderLine: { select: { totalForeign: true, taxForeign: true } } } },
  refunds: {
    where: { deletedAt: null },
    select: { id: true, createdAt: true, refundedAt: true, paymentState: true, settledAt: true, storeCreditRefund: true, totalForeign: true, totalsBasis: true, statedGrossForeign: true, storefrontAmountForeign: true, paidGrossForeign: true },
  },
} satisfies Prisma.ReturnCaseSelect

type Row = Prisma.ReturnCaseGetPayload<{ select: typeof ROW_SELECT }>

export type ReturnCaseListRow = {
  id: string
  number: string
  kind: ReturnCaseKind
  stage: ReturnCaseStage
  outcome: ReturnCaseOutcome | null
  orderId: string
  orderNumber: string
  customerId: string | null
  customerName: string | null
  /** "2 x ABC-1, 1 x KIT-7 +1 more (1 back)"; empty for a case of amounts only. */
  items: string
  nextStep: NextStep
  /** VAT included, in the order currency (caseAmountShown): due while open, what was refunded once closed. */
  amount: string | null
  amountKind: CaseAmountShown['kind']
  currency: string
  receivedAt: Date
  ageDays: number
  refundDueAt: Date | null
  lateReasons: string[]
}

export function caseWorkFacts(row: {
  stage: ReturnCaseStage; kind: ReturnCaseKind; outcome: ReturnCaseOutcome | null; receivedAt: Date; decidedAt: Date | null; refundDueAt: Date | null; openQuestion: string | null
  lines: ReadonlyArray<{ route: string | null; approvedQty: unknown; receivedQty: unknown; scrappedQty: unknown }>
  refunds: ReadonlyArray<{ paymentState: string | null; settledAt: Date | null; createdAt: Date }>
  order?: { status: string; paidAt?: Date | null; storeCreditForeign?: unknown; payments?: readonly unknown[] }
}): CaseWorkFacts {
  const back = row.lines.filter((line) => line.route === 'RETURN')
  const sum = (pick: (line: (typeof back)[number]) => unknown) => back.reduce((total, line) => total + Number(pick(line) ?? 0), 0)
  return {
    stage: row.stage,
    kind: row.kind,
    outcome: row.outcome,
    receivedAt: row.receivedAt,
    decidedAt: row.decidedAt,
    refundDueAt: row.refundDueAt,
    // A refund without a payment state is paid (readRefundPayment).
    unpaidRefundSince: row.refunds.filter((refund) => refund.paymentState && !refund.settledAt)
      .reduce<Date | null>((oldest, refund) => (!oldest || refund.createdAt < oldest ? refund.createdAt : oldest), null),
    hasRefund: row.refunds.length > 0,
    expectedUnits: sum((line) => line.approvedQty),
    arrivedUnits: sum((line) => Number(line.receivedQty) + Number(line.scrappedQty)),
    openQuestion: row.openQuestion !== null,
    orderCancelled: row.order?.status === 'CANCELLED',
    // Nothing on the order says money was taken: no payment date, no payment, no store credit.
    nothingRecordedAsPaid: row.order?.paidAt === null && row.order.payments?.length === 0 && !(Number(row.order.storeCreditForeign ?? 0) > 0),
  }
}

async function toListRows(client: Prisma.TransactionClient, rows: readonly Row[], context: ReturnCaseContext): Promise<ReturnCaseListRow[]> {
  if (rows.length === 0) return []
  // All the lines of these orders: their VAT, and each line's share of the order discount.
  const linesOfOrder = new Map<string, Array<{ id: string; totalForeign: Prisma.Decimal; taxForeign: Prisma.Decimal; taxRateId: string | null }>>()
  for (const line of await client.salesOrderLine.findMany({ where: { orderId: { in: rows.map((row) => row.order.id) } }, select: { id: true, orderId: true, totalForeign: true, taxForeign: true, taxRateId: true } })) {
    const of = linesOfOrder.get(line.orderId)
    if (of) of.push(line)
    else linesOfOrder.set(line.orderId, [line])
  }
  const partIds = [...new Set(rows.flatMap((row) => row.lines.flatMap((line) => (line.componentProductId ? [line.componentProductId] : []))))]
  const parts = new Map((partIds.length === 0 ? [] : await client.product.findMany({ where: { id: { in: partIds } }, select: { id: true, sku: true } })).map((part) => [part.id, part.sku]))

  // The question shows on the cases that asked for a refund (case-shop-payment-view.ts); only those say "answer it".
  const asked = new Set((await readOpenShopQuestions(client, rows.map((row) => row.order.id), { includeRetrying: true })).filter((question) => !question.storeCredit).map((question) => question.orderId))
  const everAsked = new Set(asked.size === 0 ? [] : (await client.salesOrderRefund.findMany({
    // soft-delete exception: a withdrawn request still keeps the question on its case.
    where: { returnCaseId: { in: rows.filter((row) => asked.has(row.order.id)).map((row) => row.id) } }, select: { returnCaseId: true },
  })).map((refund) => refund.returnCaseId))

  const awaitingCancel = await readCasesAwaitingCancel(client, rows.map((row) => row.id))
  const shopEvents = await client.returnCaseEvent.findMany({
    where: { caseId: { in: rows.map((row) => row.id) }, code: { in: ['cancel_with_refund', 'refund_requested', 'refund_withdrawn'] } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { caseId: true, code: true, data: true },
  })

  const grossOfRefund = await readRefundGrossFromLines(client, rows.flatMap((row) => row.refunds.map((refund) => refund.id)))

  return rows.map((row) => {
    const facts = caseWorkFacts(row)
    const decided = row.decidedAt !== null
    const items = new Map<string, number>()
    const units = row.lines.map((line) => lineUnitsThatCount(line, line.salesOrderLine.qty, decided))
    row.lines.forEach((line, index) => {
      // A rejected case shows what was asked for.
      const shown = row.rejectedAt ? toDecimal(line.requestedQty) : units[index]!
      const name = (line.componentProductId ? parts.get(line.componentProductId) : null) ?? line.salesOrderLine.sku ?? line.salesOrderLine.description
      if (!shown.isZero()) items.set(name, (items.get(name) ?? 0) + shown.toNumber())
    })
    const named = [...items].map(([name, qty]) => `${qty} x ${name}`)
    const back = facts.arrivedUnits > 0 ? ` (${facts.arrivedUnits} back)` : ''
    const orderLines = linesOfOrder.get(row.order.id) ?? []
    const { shares } = lineDiscountShares({ ...row.order, lines: orderLines }, currencyMinorUnits(row.order.currency))
    const money = returnCaseMoney(
      row.lines.map((line, index) => ({ units: units[index]!, agreedNet: line.agreedNet, isPart: line.componentProductId !== null, orderLine: line.salesOrderLine, discountShare: shares.get(line.salesOrderLineId) })),
      row.rejectedAt ? [] : row.amounts.map((amount) => ({ kind: amount.kind, agreedNet: amount.agreedNet, feeLine: amount.salesOrderLine })),
      { ...row.order, linesTaxForeign: orderLines.reduce((sum, line) => sum.add(toDecimal(line.taxForeign)), toDecimal(0)) },
    )
    const shown = caseAmountShown(row.stage === 'CLOSED', money.total, row.refunds.map((refund) => readRefundPayment(refund, row.order, grossOfRefund.get(refund.id)).paidGrossForeign))
    return {
      id: row.id,
      number: row.number,
      kind: row.kind,
      stage: row.stage,
      outcome: row.outcome,
      orderId: row.order.id,
      orderNumber: row.order.externalOrderNumber ?? row.order.orderNumber ?? row.order.id,
      customerId: row.order.customerId,
      customerName: row.order.customerName,
      items: named.length === 0 ? '' : `${named.slice(0, 2).join(', ')}${named.length > 2 ? ` +${named.length - 2} more` : ''}${back}`,
      nextStep: returnCaseNextStep({ ...facts, shopQuestion: everAsked.has(row.id), cancelCloses: awaitingCancel.has(row.id), shopRefund: shopRefundOf(shopEvents.filter((event) => event.caseId === row.id)) }),
      amount: shown.amount?.toFixed(2) ?? null,
      amountKind: shown.kind,
      currency: row.order.currency,
      receivedAt: row.receivedAt,
      ageDays: Math.max(0, Math.floor((context.now.getTime() - row.receivedAt.getTime()) / DAY_MS)),
      refundDueAt: row.stage === 'CLOSED' ? null : row.refundDueAt,
      lateReasons: returnCaseLateReasons(facts, context.cutoffs, context.limits),
    }
  })
}

const OLDEST_FIRST: Prisma.ReturnCaseOrderByWithRelationInput[] = [{ receivedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }]

export type ReturnCaseList = {
  rows: ReturnCaseListRow[]
  /** Rows matching every filter, over all pages. */
  total: number
  page: number
  totalPages: number
  /** What each tab and button would show with the other filters as they are. */
  counts: { open: number; closed: number; all: number; late: number; stages: Record<ReturnCaseStage, number> }
}

export async function listReturnCases(
  client: Prisma.TransactionClient,
  filters: ReturnCaseListFilters,
  context: ReturnCaseContext,
  pageSize: number = RETURN_CASE_PAGE_SIZE,
): Promise<ReturnCaseList> {
  const base = await baseWhere(client, filters, context)
  const late = lateReturnCaseWhere(context.cutoffs)
  const both = (...parts: Prisma.ReturnCaseWhereInput[]): Prisma.ReturnCaseWhereInput => ({ AND: [base, ...parts] })

  const grouped = await client.returnCase.groupBy({ by: ['stage'], where: base, _count: { _all: true } })
  const stages: Record<ReturnCaseStage, number> = { TO_DECIDE: 0, STOPPING: 0, WAITING_GOODS: 0, REFUND_DUE: 0, CLOSED: 0 }
  for (const group of grouped) stages[group.stage] = group._count._all
  const open = OPEN_STAGES.reduce((sum, stage) => sum + stages[stage], 0)
  const lateCount = await client.returnCase.count({ where: both(late) })
  const counts = { open, closed: stages.CLOSED, all: open + stages.CLOSED, late: lateCount, stages }

  // The ranges of the list, in the order they are shown.
  const ranges: Array<{ where: Prisma.ReturnCaseWhereInput; count: number }> = []
  const openRanges = async (within: Prisma.ReturnCaseWhereInput, count: number, lateWithin: number) => {
    ranges.push({ where: both(within, late), count: lateWithin }, { where: both(within, { NOT: late }), count: count - lateWithin })
  }
  if (filters.late) ranges.push({ where: both(late), count: lateCount })
  else if (filters.stage) {
    const within = { stage: filters.stage }
    await openRanges(within, stages[filters.stage], await client.returnCase.count({ where: both(within, late) }))
  } else {
    if (filters.tab !== 'closed') await openRanges({ stage: { in: [...OPEN_STAGES] } }, open, lateCount)
    if (filters.tab !== 'open') ranges.push({ where: both({ stage: 'CLOSED' }), count: stages.CLOSED })
  }

  const total = ranges.reduce((sum, range) => sum + range.count, 0)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(filters.page, totalPages)
  let skip = (page - 1) * pageSize
  const rows: Row[] = []
  for (const range of ranges) {
    if (rows.length >= pageSize) break
    if (skip >= range.count) {
      skip -= range.count
      continue
    }
    rows.push(...await client.returnCase.findMany({ where: range.where, select: ROW_SELECT, orderBy: OLDEST_FIRST, skip, take: pageSize - rows.length }))
    skip = 0
  }
  return { rows: await toListRows(client, rows, context), total, page, totalPages, counts }
}

export const RETURN_CASE_CARD_LIMIT = 200

/** The cases of one order or one customer: open ones first, newest first in each group, and how many there are in all. */
export async function listReturnCasesOf(
  client: Prisma.TransactionClient,
  of: { orderId: string } | { customerId: string },
  context: ReturnCaseContext,
  limit: number = RETURN_CASE_CARD_LIMIT,
): Promise<{ rows: ReturnCaseListRow[]; total: number }> {
  const where: Prisma.ReturnCaseWhereInput = 'orderId' in of ? { orderId: of.orderId } : { order: { customerId: of.customerId } }
  const newestFirst: Prisma.ReturnCaseOrderByWithRelationInput[] = [{ receivedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }]
  // Two reads, so that no number of old closed cases can push an open one off the card.
  const open = await client.returnCase.findMany({ where: { AND: [where, { stage: { in: [...OPEN_STAGES] } }] }, select: ROW_SELECT, orderBy: newestFirst, take: limit })
  const closed = open.length >= limit ? [] : await client.returnCase.findMany({ where: { AND: [where, { stage: 'CLOSED' }] }, select: ROW_SELECT, orderBy: newestFirst, take: limit - open.length })
  return { rows: await toListRows(client, [...open, ...closed], context), total: await client.returnCase.count({ where }) }
}

export type ReturnCaseSummary = { toDecide: number; toPay: number; late: number }

export async function readReturnCaseSummary(client: Prisma.TransactionClient, context: ReturnCaseContext): Promise<ReturnCaseSummary> {
  const grouped = await client.returnCase.groupBy({ by: ['stage'], where: { stage: { in: ['TO_DECIDE', 'REFUND_DUE'] } }, _count: { _all: true } })
  const of = (stage: ReturnCaseStage) => grouped.find((group) => group.stage === stage)?._count._all ?? 0
  return { toDecide: of('TO_DECIDE'), toPay: of('REFUND_DUE'), late: await client.returnCase.count({ where: lateReturnCaseWhere(context.cutoffs) }) }
}
