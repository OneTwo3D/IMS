/**
 * A REFUND OF A CANCELLED ORDER. Nothing is recorded automatically: IMS cannot know whether the posted invoice was already credited by hand
 * (the CANCELLED_POSTED_INVOICE task asks for exactly that). A shop refund is parked for a person; the one way to record it is "Record manually",
 * which the writer accepts only for an order with a posted invoice (`recordOnCancelledOrder`).
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { findPostedSalesInvoiceSync, SALES_INVOICE_SYNC_TYPES } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { VERIFIED_REVERSAL_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'
import { isRefundParityHold, SETTLED_OUTSIDE_IMS_NOTE_PREFIX } from '@/lib/domain/sales/refund-cn-parity'
import { activeRefundParkWhere } from '@/lib/domain/sales/refund-park-recovery'
import { countedStoreCredit, orderRefundTotals, recordedRefundGross } from '@/lib/domain/sales/refund-remaining'

export const CANCELLED_ORDER_REFUND_REFUSAL = withLedgerCheck(
  'This order is cancelled, so IMS cannot refund it. Nothing was saved. If its invoice is in the accounting system, credit there by hand whatever is not credited yet; if the order has a task for that under Sync > Exceptions, the task says how. If the customer paid and has not had all of it back, return the rest the way it was paid (in the shop, for an order from a shop).',
)

export const CANCELLED_ORDER_NO_INVOICE_REFUSAL =
  'This order is cancelled and IMS holds no posted invoice for it, so it cannot credit one. Nothing was saved. Mark the refund as "Settled outside IMS" instead: if the accounting system holds the invoice after all, credit it there first and name that credit note.'

export const CANCELLED_ORDER_CREDIT_NOTES_OFF_REFUSAL = withLedgerCheck(
  'This order is cancelled and credit note posting is switched off, so IMS cannot credit its invoice. Nothing was saved. Credit it in the accounting system by hand, then mark the refund as "Settled outside IMS".',
)

export const CANCELLED_ORDER_CHARGEBACK_MESSAGE = withLedgerCheck(
  'The payment was taken back on a cancelled order. IMS recorded nothing; credit the invoice by hand.',
)

/** How the sync exceptions page recognises the two holds below. */
export const CANCELLED_ORDER_PARK_MARK = 'this order is cancelled in IMS'
export const UNFINISHED_REFUND_PARK_MARK = 'IMS holds an unfinished record of this refund'

export function cancelledOrderParkMessage(refundId: number | string, amount: string, currency: string): string {
  return withLedgerCheck(
    `WooCommerce refund ${refundId} of ${amount} ${currency} was NOT recorded: ${CANCELLED_ORDER_PARK_MARK}, so nothing was saved. ` +
    'If its invoice was posted to the accounting system and nobody has credited it, use "Record manually"; otherwise mark it as "Settled outside IMS". ' +
    `The money has ALREADY been returned in the storefront (refund ${refundId}) - do NOT issue another storefront refund.`,
  )
}

export function unfinishedCancelledRefundMessage(creditNoteNumber: string | null): string {
  return withLedgerCheck(
    `${UNFINISHED_REFUND_PARK_MARK}${creditNoteNumber ? ` (number ${creditNoteNumber})` : ''}, saved although ${CANCELLED_ORDER_PARK_MARK}: nothing was posted to the accounting system for it, so it is not recorded. ` +
    'If its invoice was posted and nobody has credited it, credit it there by hand, then mark this refund as "Settled outside IMS".',
  )
}

export const CANCELLED_ORDER_PARK_GONE_REFUSAL =
  'This refund is no longer held: it was retried, resolved or settled outside IMS in the meantime. Nothing was saved. Reload the page.'

export const CANCELLED_ORDER_PARK_NO_AMOUNT_REFUSAL =
  'This held refund carries no amount, so IMS cannot check what it would credit. Nothing was saved. Use Retry on this row first.'

export function unfinishedRefundBlocksRecordingMessage(refund: { externalRefundId: number | null; creditNoteNumber: string | null }): string {
  const which = refund.externalRefundId != null ? `WooCommerce refund ${refund.externalRefundId}` : 'a refund'
  return withLedgerCheck(
    `This order holds an unfinished record of ${which}${refund.creditNoteNumber ? ` (number ${refund.creditNoteNumber})` : ''}, which counts against what can still be refunded and was never credited, so IMS cannot record another one. Nothing was saved. ` +
    'Credit this refund in the accounting system by hand, then mark it as "Settled outside IMS".',
  )
}

/**
 * A refund row on a cancelled order that was saved WITHOUT its books: an earlier fault refused the refund after writing it. Its mark is that the
 * order's refund status was never written (a refund recorded properly writes it in its own transaction) and no credit note was ever queued for it.
 */
export async function findUnfinishedCancelledRefund(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'accountingSyncLog'>,
  refundId: string,
  order: { status: string; refundStatus: string },
): Promise<{ creditNoteNumber: string | null } | null> {
  if (order.status !== 'CANCELLED' || order.refundStatus !== 'NONE') return null
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { creditNoteNumber: true, accountingCreditNoteId: true } })
  if (!refund || refund.accountingCreditNoteId) return null
  const creditNote = await tx.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, select: { id: true } })
  return creditNote ? null : { creditNoteNumber: refund.creditNoteNumber }
}

/** The first unfinished record the order holds, if any. It counts in the refund ceilings, so nothing further is recorded beside it. */
export async function findOrderUnfinishedCancelledRefund(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'accountingSyncLog'>,
  orderId: string,
  order: { status: string; refundStatus: string },
): Promise<{ externalRefundId: number | null; creditNoteNumber: string | null } | null> {
  const refunds = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, select: { id: true, externalRefundId: true }, orderBy: { createdAt: 'asc' } })
  for (const refund of refunds) {
    const unfinished = await findUnfinishedCancelledRefund(tx, refund.id, order)
    if (unfinished) return { externalRefundId: refund.externalRefundId, creditNoteNumber: unfinished.creditNoteNumber }
  }
  return null
}

/**
 * o3d-w00 (Codex r1 #3 / r2 #2): the gross amount of the parked WooCommerce refund, read out of the
 * stored payload. This is the figure the hand-recorded allocation is RECONCILED to — the operator's
 * amounts are gross and must add up to it — not merely a hint displayed alongside. Returns null for a
 * park with no payload rather than guessing a number; the action then refuses and points at Retry,
 * which re-reads the refund from WooCommerce and re-parks it with the payload.
 */
export function readParkedRefundGross(payload: unknown): string | null {
  if (payload == null || typeof payload !== 'object') return null
  const amount = (payload as { amount?: unknown }).amount
  if (typeof amount === 'string' && amount.trim()) return amount.trim()
  if (typeof amount === 'number' && Number.isFinite(amount)) return String(amount)
  return null
}

/** Where the park's payload keeps the number a settlement was verified against: a field, never read back out of the note, which holds a person's text. */
const SETTLEMENT_PAYLOAD_KEY = '_imsSettledOutside'

/** The park's payload with what the settlement was verified against: the credit note as Xero stated it, and whether the hold was a parity one. */
export function parkPayloadWithSettlement(
  payload: unknown,
  settlement: { creditNoteNumber: string; creditNoteTotal: number | null; status: string | null; currency: string | null; parityHold: boolean },
): Prisma.InputJsonObject {
  const kept = payload != null && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Prisma.InputJsonObject) : {}
  return { ...kept, [SETTLEMENT_PAYLOAD_KEY]: settlement }
}

/**
 * The order's held refunds that a person closed as settled outside IMS against a credit note. `creditNoteNumber` null: a settlement made before the
 * number was stored, known only from its note. `gross` null: IMS does not know the amount. `total`: the named credit note's, null where not stored.
 * `posted`: false where the note named was not a posted credit note in the order's currency (only an order not yet cancelled lets one through), so it
 * may not be a credit at all. `dead`: it was VOIDED or DELETED, so it can never become one. `total` is null for a total in another currency.
 * `parityHold`: the refund's own amount need not be what the note credited (a fee repayment credits nothing).
 */
async function readSettledRefunds(tx: Pick<Prisma.TransactionClient, 'shoppingSyncLog'>, orderId: string, orderCurrency: string) {
  const rows = await tx.shoppingSyncLog.findMany({
    where: { ...activeRefundParkWhere(), status: 'SYNCED', entityId: orderId, errorMessage: { startsWith: SETTLED_OUTSIDE_IMS_NOTE_PREFIX } },
    select: { id: true, externalId: true, errorMessage: true, payload: true },
    orderBy: { syncedAt: 'asc' },
  })
  return rows.flatMap((row) => {
    const stored = (row.payload as { [SETTLEMENT_PAYLOAD_KEY]?: { creditNoteNumber?: unknown; creditNoteTotal?: unknown; status?: unknown; currency?: unknown; parityHold?: unknown } } | null)?.[SETTLEMENT_PAYLOAD_KEY]
    const creditNoteNumber = typeof stored?.creditNoteNumber === 'string' ? stored.creditNoteNumber : null
    const total = typeof stored?.creditNoteTotal === 'number' && Number.isFinite(stored.creditNoteTotal) ? Math.abs(stored.creditNoteTotal) : null
    const note = row.errorMessage ?? ''
    // A settlement that named no credit note credited nothing.
    if (creditNoteNumber === null && !note.includes('(settled with Xero credit note ')) return []
    const amount = readParkedRefundGross(row.payload)
    const gross = amount === null || !Number.isFinite(Number(amount)) ? null : Math.abs(Number(amount))
    const sameCurrency = stored === undefined || stored.currency === orderCurrency.toUpperCase()
    const posted = stored === undefined || ((stored.status === 'AUTHORISED' || stored.status === 'PAID') && sameCurrency)
    const dead = stored?.status === 'VOIDED' || stored?.status === 'DELETED'
    // The hold's own text follows this marker in the note, after anything a person typed.
    const parityHold = typeof stored?.parityHold === 'boolean' ? stored.parityHold : isRefundParityHold(note.slice(note.lastIndexOf('The hold it closed: ')))
    return [{ parkId: row.id, externalRefundId: row.externalId, creditNoteNumber, gross, total: sameCurrency ? total : null, posted, dead, parityHold, note }]
  })
}

const MONEY_EPSILON = 0.005

/** What of a cancelled order's invoice is already credited: by IMS's own refunds, and by refunds settled outside IMS. All figures include VAT. */
export async function readCancelledInvoiceCredit(tx: Prisma.TransactionClient, orderId: string) {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      orderNumber: true, externalOrderNumber: true, currency: true, totalForeign: true, storeCreditForeign: true, storeCreditAssessment: true, taxForeign: true, status: true, refundStatus: true,
      refunds: {
        where: { deletedAt: null }, orderBy: { createdAt: 'asc' },
        select: { id: true, creditNoteNumber: true, totalForeign: true, statedGrossForeign: true, paidGrossForeign: true, storefrontAmountForeign: true, easFeeGapForeign: true, lines: { select: { totalForeign: true, reverseCharge: true, postedTaxRate: true } } },
      },
    },
  })
  // What the invoice states: the total and the counted store credit.
  const total = orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).gross.toNumber()
  const tax = Number(order.taxForeign)
  const grossOf = (refund: (typeof order.refunds)[number]): number => {
    // With store credit the recorded payment is only the money part of the credit note, so it does not say what was credited.
    const stated = recordedRefundGross(order, refund)
    if (stated != null) return Number(stated)
    if (tax === 0) return Number(refund.totalForeign)
    if (refund.lines.length > 0 && refund.lines.every((line) => line.reverseCharge === true || line.postedTaxRate != null)) {
      return refund.lines.reduce((sum, line) => sum + Number(line.totalForeign) * (line.reverseCharge === true ? 1 : 1 + Number(line.postedTaxRate)), 0)
    }
    return Number(refund.totalForeign) * (total / (total - tax))
  }
  const recorded: Array<{ creditNoteNumber: string; gross: number }> = []
  for (const refund of order.refunds) {
    if (!refund.creditNoteNumber || (await findUnfinishedCancelledRefund(tx, refund.id, order))) continue
    recorded.push({ creditNoteNumber: refund.creditNoteNumber, gross: grossOf(refund) })
  }
  const settled = await readSettledRefunds(tx, orderId, order.currency)
  // EACH CREDIT NOTE COUNTS ONCE, however many refunds name it: at the total Xero stated, else at IMS's own figure for a note IMS raised, else (not
  // stored) at the refunds settled with it. A settlement known only from its note cannot be grouped and counts by its refund. A parity hold's own
  // amount is never counted (it need not have been credited).
  const key = (number: string) => number.trim().toLowerCase()
  const numbers = new Set([...recorded, ...settled].flatMap((credit) => (credit.creditNoteNumber === null ? [] : [key(credit.creditNoteNumber)])))
  const count = (counts: (refund: (typeof settled)[number]) => boolean) => {
    const creditedBy = (refund: (typeof settled)[number]) => (refund.parityHold || !counts(refund) ? 0 : refund.gross ?? 0)
    let unknown = settled.some((refund) => refund.creditNoteNumber === null)
    let credited = settled.reduce((sum, refund) => sum + (refund.creditNoteNumber === null ? creditedBy(refund) : 0), 0)
    const amounts = new Map<string, number>()
    for (const number of numbers) {
      const own = recorded.filter((refund) => key(refund.creditNoteNumber) === number)
      const named = settled.filter((refund) => refund.creditNoteNumber !== null && key(refund.creditNoteNumber) === number)
      const stated = named.flatMap((refund) => (refund.total === null || !counts(refund) ? [] : [refund.total]))
      const amount = stated.length > 0 ? Math.max(...stated)
        : own.length > 0 ? own.reduce((sum, refund) => sum + refund.gross, 0)
          : named.reduce((sum, refund) => sum + creditedBy(refund), 0)
      if (stated.length === 0 && own.length === 0) unknown = true
      amounts.set(number, amount)
      credited += amount
    }
    return { credited, amounts, unknown }
  }
  // Two cautious readings of a note that was not posted when it was named. To ask for the invoice to be credited it counts for nothing, so `left` is
  // never less than what is really left. To refuse a second credit it counts as if posted since, unless it was voided or deleted.
  const { credited, amounts, unknown } = count((refund) => refund.posted)
  const leftIfPosted = total - count((refund) => !refund.dead).credited
  const left = total - credited
  return {
    label: order.orderNumber ?? order.externalOrderNumber ?? orderId,
    currency: order.currency,
    left: left < MONEY_EPSILON ? 0 : left,
    leftIfPosted: leftIfPosted < MONEY_EPSILON ? 0 : leftIfPosted,
    recorded,
    settled,
    /** What the named credit note counts for, by its number. */
    amountOf: (number: string) => amounts.get(key(number)) ?? 0,
    /** A settlement whose credit note's figure IMS does not hold: `left` is then not certain. */
    unknown,
  }
}

/** Why a refund cannot be recorded by hand: it would credit more than the credit notes already raised or named leave of the invoice. Null: it fits, or IMS cannot say. */
export async function overCreditRefusal(tx: Prisma.TransactionClient, orderId: string, wouldCredit: number): Promise<string | null> {
  const credit = await readCancelledInvoiceCredit(tx, orderId)
  // Only where a refund was settled outside IMS: IMS's own refunds are held to the order by the refund ceilings. The margin is for rounding.
  // Where a figure is unknown, `left` is the most that can be left: more than it is still refused, and what fits it is let through though not certain.
  if (credit.settled.length === 0 || wouldCredit <= credit.leftIfPosted + 0.015) return null
  const unposted = [...new Set(credit.settled.flatMap((refund) => (refund.posted || refund.dead || refund.creditNoteNumber === null ? [] : [refund.creditNoteNumber])))]
  return withLedgerCheck(
    `Only ${credit.leftIfPosted.toFixed(2)} ${credit.currency} of this order's invoice is left to credit after the credit notes already raised or named, less than the ${wouldCredit.toFixed(2)} this refund would credit. Nothing was saved. ` +
    (unposted.length === 0
      ? 'If one of those credit notes already covers this refund, mark it as "Settled outside IMS" and name it.'
      : `This counts credit note ${unposted.join(', ')}, which was not a posted one in this order's currency when it was named: check it in Xero. If a credit note already covers this refund, mark it as "Settled outside IMS" and name it; otherwise credit this refund in Xero by hand and settle it with that credit note.`),
  )
}

export function partlyCreditedTaskText(credit: Awaited<ReturnType<typeof readCancelledInvoiceCredit>>): string {
  const already = [
    ...[...new Set(credit.recorded.map((refund) => refund.creditNoteNumber))].map((number) => `credit note ${number} of ${credit.amountOf(number).toFixed(2)}`),
    ...credit.settled.map((refund) => {
      const number = refund.creditNoteNumber
      const amount = refund.gross === null ? 'an amount IMS does not know' : refund.gross.toFixed(2)
      // The note's own total where it is not the refund's amount, unless it is already listed above as IMS's note.
      const own = number !== null && credit.recorded.some((recorded) => recorded.creditNoteNumber === number)
      const whole = number === null || own ? ''
        : !refund.posted ? ' (not a posted credit note in this order\'s currency when it was named, so it is not counted: check it)'
          : credit.amountOf(number).toFixed(2) !== amount ? ` (a credit note of ${credit.amountOf(number).toFixed(2)}, counted once)` : ''
      return `WooCommerce refund ${refund.externalRefundId} of ${amount} was settled with ${number ?? 'the credit note named on its held row'}${whole}`
    }),
  ].join('; ')
  return withLedgerCheck(
    `Order ${credit.label} is cancelled and its invoice is only partly credited. Already credited: ${already}. ` +
    `Still to credit: ${credit.unknown ? 'at most ' : ''}${credit.left.toFixed(2)} ${credit.currency} including VAT${credit.unknown ? ' (check in the accounting system what the settled credit notes cover first)' : ''}. ` +
    'Credit only that rest in the accounting system by hand, not the whole invoice; a further WooCommerce refund held under Sync > Exceptions can be recorded with "Record manually" instead. ' +
    'The order\'s revenue deferral and inventory allocation journals may still stand in the ledger. A part refund of a cancelled order does not reverse its inventory allocation journal (if one was posted): that stays until further refunds complete the order, or reverse it by hand.',
  )
}

/**
 * After part of a cancelled order's invoice is credited (a refund recorded by hand, or one settled outside IMS), in that transaction: close the
 * "credit this invoice" task when nothing is left, else re-word it with what is, so nobody credits the whole invoice on top.
 */
export async function settleCancelledInvoiceTask(tx: Prisma.TransactionClient, input: { orderId: string; full?: boolean }): Promise<void> {
  const where = { orderId: input.orderId, reason: 'CANCELLED_POSTED_INVOICE' as const, status: 'OPEN' as const }
  const credit = input.full ? null : await readCancelledInvoiceCredit(tx, input.orderId)
  if (!credit || credit.left === 0) {
    await tx.wmsOperatorTask.updateMany({ where, data: { status: 'DONE', doneAt: new Date() } })
    return
  }
  await tx.wmsOperatorTask.updateMany({ where, data: { queryText: partlyCreditedTaskText(credit) } })
}

/**
 * Whether a cancelled order's refund may be closed with NO credit note: only where no invoice of it can stand in the ledger. An invoice id on the
 * order with no row proving it posted (and none proving it voided) does not show that: the ledger may hold it, so a credit note must be named.
 */
export async function cancelledOrderNeedsNoCreditNote(tx: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrder'>, orderId: string): Promise<boolean> {
  if (await findPostedSalesInvoiceSync(tx, orderId)) return false
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { accountingInvoiceId: true } })
  if (!order?.accountingInvoiceId) return true
  const voided = await tx.accountingSyncLog.findFirst({ where: { referenceId: orderId, type: { in: [...SALES_INVOICE_SYNC_TYPES] }, settlementBasis: VERIFIED_REVERSAL_SETTLEMENT_BASIS }, select: { id: true } })
  return voided != null
}

/** Why the named credit note cannot close this held refund of a cancelled order, or null. Read under the order lock, so two cannot both use it. */
export async function settledCreditNoteRefusal(
  tx: Prisma.TransactionClient,
  /** `parityHold`: the hold itself says which credit note settles it (a fee repayment names the first refund's), so amount and reuse are not checked. */
  input: { orderId: string; parkId: string; creditNoteNumber: string; creditNote: { status: string; currency: string | null; total: number | null } | null; parkedGross: string | null; parityHold: boolean },
): Promise<string | null> {
  const gross = Math.abs(Number(input.parkedGross ?? Number.NaN))
  if (!input.parityHold && !Number.isFinite(gross)) return 'This held refund carries no amount to check the credit note against, so nothing was changed. Use Retry on this row first.'
  const number = input.creditNoteNumber
  const { status, currency, total } = input.creditNote ?? { status: 'UNKNOWN', currency: null, total: null }
  if (status !== 'AUTHORISED' && status !== 'PAID') {
    return withLedgerCheck(`Credit note ${number} is not posted in Xero (its status is ${status}), so it credits nothing yet and nothing was changed. Approve it there, or name the posted one.`)
  }
  const credit = await readCancelledInvoiceCredit(tx, input.orderId)
  if (currency !== credit.currency.toUpperCase()) {
    return withLedgerCheck(`Credit note ${number} ${currency === null ? 'states no currency' : `is in ${currency}, not ${credit.currency}`}, so it cannot be checked against this refund and nothing was changed.`)
  }
  if (input.parityHold) return null
  if (total == null || total + MONEY_EPSILON < gross) {
    return withLedgerCheck(`Credit note ${number} ${total == null ? 'has no total Xero would state' : `is for ${total.toFixed(2)}`}, less than the ${gross.toFixed(2)} refunded, so nothing was changed. Name a credit note that covers this refund.`)
  }
  const same = (other: string) => other.trim().toLowerCase() === number.trim().toLowerCase()
  const own = credit.recorded.filter((refund) => same(refund.creditNoteNumber))
  const used: Array<number | null> = [
    ...own.map((refund) => refund.gross),
    // A parity hold settled with IMS's own note (a fee repayment names it) took nothing more of it.
    ...credit.settled.filter((refund) => refund.parkId !== input.parkId && !(own.length > 0 && refund.parityHold)).flatMap((refund) => {
      if (refund.creditNoteNumber !== null) return same(refund.creditNoteNumber) ? [refund.gross] : []
      // Known only from the note: that it names this number is enough to say IMS does not know what is left of it.
      return refund.note.toLowerCase().includes(`credit note ${number.trim().toLowerCase()})`) ? [null] : []
    }),
  ]
  if (used.includes(null)) {
    return withLedgerCheck(`Credit note ${number} already settles another refund of this order for an amount IMS does not know, so it cannot also cover these ${gross.toFixed(2)}. Nothing was changed. Name the credit note this refund was settled with.`)
  }
  const taken = used.reduce<number>((sum, amount) => sum + (amount ?? 0), 0)
  if (used.length > 0 && total + MONEY_EPSILON < taken + gross) {
    return withLedgerCheck(`Credit note ${number} (${total.toFixed(2)}) already covers ${taken.toFixed(2)} of another refund of this order, so it cannot also cover these ${gross.toFixed(2)}. Nothing was changed. Name the credit note this refund was settled with.`)
  }
  return null
}
