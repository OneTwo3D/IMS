/**
 * CLOSING SOME MISSING UNITS OF ONE PURCHASE ORDER LINE, AND UNDOING IT.
 *
 * The order stays open for its other units. Units the supplier had not billed just stop being expected. Units it had billed are settled
 * either by a supplier credit (one DRAFT credit note per bill) or by a write-off (GR/IR, and a journal out of Stock in Transit for what
 * IMS posted). The unbilled units go first; billed units are taken from the last bill first. VAT on written-off units stays reclaimed: a
 * write-off takes the net goods value only.
 *
 * THE CALLER MUST CHECK THE PERMISSION: nothing here does.
 *
 * ONE TRANSACTION, LOCKS IN THIS ORDER (the order every writer of a purchase order's receipts, bills and returns takes):
 *   1. the request id (advisory lock, `claimRequestId`)
 *   2. written off: the adjustment reason row, FOR SHARE
 *   3. `lockLandedCostRevaluationScope`: the linked freight orders and this order, then the revaluation's own scope. A freight order
 *      linked while this waited for the order is not held: the links are read again under the lock, and the whole transaction is run
 *      again if there is a new one (a new link needs this order's lock, so the second reading is final)
 *   4. closing: the order's bills that carry the line, FOR UPDATE by id; undo: the linked credit notes, FOR UPDATE by id
 *   5. written off: the accounting mapping selection (inside the journal writer)
 * Every refusal is THROWN: a returned refusal would commit whatever had been written.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { Prisma as PrismaRuntime } from '@/app/generated/prisma/client'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { businessDateYmd } from '@/lib/business-date'
import { assertNoPendingDeletion, PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { loadGrirPoValuation, recordGrirShortWriteOff } from '@/lib/domain/accounting/grir-subledger-movement'
import { readStockReceiptAccountsTx } from '@/lib/accounting'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import {
  derivePurchaseOrderReceiptStatus,
  loadPurchaseOrderLineLandedQty,
  PO_LANDED_QTY_EPSILON,
  purchaseOrderLineBillableOrderedQty,
  purchaseOrderLineRemainder,
  purchaseOrderOrderedGoodsIn,
  requirePoLineLandedQty,
  resolvePoLineShortClosingBilledQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import {
  CONTRIBUTING_LANDED_COST_LINK_WHERE,
  chartOrThrow,
  recalculateDirectLandedCosts,
  type LandedCostChartRead,
  type LandedCostRecalcResult,
} from '@/lib/domain/purchasing/landed-cost-service'
import { lockLandedCostRevaluationScope } from '@/lib/domain/wms/transfer-asn-lock-order'
import { linkedFreightOrderIds, receiveCompletedFreightForGoodsOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import { assertNoLiveAsnForRetirement, PoLiveAsnRefusedError, settleCloseShortRevaluation } from '@/lib/domain/purchasing/po-close-short'
import { postPoShortWriteOffJournalTx, postPoShortWriteOffUndoJournalTx } from '@/lib/domain/purchasing/po-short-write-off-journal'
import { DISCARDED_NOTE_REPEAT, PoShortClosingRefusal } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { linkExistingCreditNote, postedNoteTransitWarning, readLinkablePieces } from '@/lib/domain/purchasing/po-short-credit-link'
import { readPoShortWriteOffReason } from '@/lib/domain/purchasing/po-short-write-off-setup'
import { isShortClosingCredit, noRoomKind, SHORT_CLOSING_CREDIT_SELECT, shortCreditAmount, shortCreditGross } from '@/lib/domain/purchasing/short-closing-credit'
import { billCreditRate, billIsFxManaged } from '@/lib/domain/purchasing/purchase-bill-fx'
import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'
import { validatePurchaseOrderStatusTransition, validateShortClosingUndoReopen } from '@/lib/domain/workflows/action-guards'

const TX_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const

export const POSTED_SHORT_CREDIT_REFUSAL =
  "The supplier's credit note is already posted, so these units cannot be reopened. If the goods arrive after all, order them on a new purchase order."
export const LATER_SHORT_CLOSING_REFUSAL = 'Undo the later closing of this line first.'

/** A freight order was linked to the order while its locks were being taken: run the transaction again. */
export class LinkedFreightChangedError extends Error {
  constructor() {
    super('A freight order was linked to this purchase order at the same moment. Try again.')
    this.name = 'LinkedFreightChangedError'
  }
}

/** Step 3. See the header. */
async function lockOrderAndLinkedFreight(tx: Prisma.TransactionClient, poId: string): Promise<void> {
  const before = await linkedFreightOrderIds(tx, [poId])
  await lockLandedCostRevaluationScope(tx, { primaryPoIds: [poId, ...before] })
  if ((await linkedFreightOrderIds(tx, [poId])).some((id) => !before.includes(id))) throw new LinkedFreightChangedError()
}

async function inFreshTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.$transaction(work, TX_OPTIONS)
    } catch (error) {
      if (!(error instanceof LinkedFreightChangedError) || attempt >= 3) throw error
    }
  }
}

export { PoShortClosingRefusal }

export type PoShortResolutionValue = 'SUPPLIER_REFUND' | 'WRITTEN_OFF'

/** What a person was shown the closing would do. The page sends it back; a close that would now do something else is refused. */
export type ShortClosingShown = {
  billedQty: number
  /** The billed units taken from each bill. */
  bills: Array<{ purchaseInvoiceId: string; qty: number }>
  /** Supplier refund: the credit notes that would be drafted. */
  drafts: Array<{ purchaseInvoiceId: string; amountForeign: number }>
  /** Written off: the reason, its account, the value in transit and whether a journal would be queued for it. */
  writeOff: { reasonId: string; accountCode: string; amountBase: number; posts: boolean } | null
  /** Closing these makes the order Received. */
  receivesOrder: boolean
}

export const SHORT_CLOSING_SHOWN_STALE = 'What this would do has changed since it was shown, so nothing was saved. Close this and look again.'

function sameAsShown(shown: ShortClosingShown, actual: ShortClosingShown): boolean {
  const key = (value: ShortClosingShown) => JSON.stringify([
    toDecimal(value.billedQty).toFixed(4),
    value.bills.map((b) => `${b.purchaseInvoiceId}:${toDecimal(b.qty).toFixed(4)}`).sort(),
    value.drafts.map((d) => `${d.purchaseInvoiceId}:${toDecimal(d.amountForeign).toFixed(4)}`).sort(),
    value.writeOff && [value.writeOff.reasonId, value.writeOff.accountCode, toDecimal(value.writeOff.amountBase).toFixed(2), value.writeOff.posts],
    value.receivesOrder,
  ])
  return key(shown) === key(actual)
}

export type ClosePoLineShortInput = {
  requestId: string
  poLineId: string
  qty: number
  resolution: PoShortResolutionValue
  note?: string | null
  source: 'PAGE' | 'SCANNER'
  userId: string
  /** The chart, read BEFORE the transaction (`tryReadLandedCostChartBeforeTx`): it names the connector the write-off posts to. */
  chart: LandedCostChartRead
  /** Supplier refund: credit notes already on the order that are for these units, at most one per bill. Each is linked instead of drafting. */
  linkCreditNoteIds?: string[]
  /** What the person was shown as missing when they chose the quantity; a different number now refuses. Not part of what a repeat must match. */
  expectedMissing?: number
  /** What the preview said; the page sends it. Not part of what a repeat must match. */
  shown?: ShortClosingShown
  /** The caller's own refusals about the order, asked under its lock before anything is written. It throws. */
  extraChecks?: (tx: Prisma.TransactionClient, poId: string) => Promise<void>
}

export type ShortClosingCreditDraft = { id: string; reference: string | null; amountForeign: number; currency: string; purchaseInvoiceId: string }

export type ClosePoLineShortResult = {
  closingId: string
  poId: string
  poReference: string
  sku: string
  qty: number
  billedQty: number
  resolution: PoShortResolutionValue
  /** The same request had already been saved: nothing was written by this call. */
  replayed: boolean
  /** The closing has been undone since. */
  undone: boolean
  poStatus: string
  creditNotes: ShortClosingCreditDraft[]
  /** Base value of the write-off journal that was queued, or null. */
  journalledBase: number | null
  warnings: string[]
  landedCostRecalc: LandedCostRecalcResult | null
}

const PO_SELECT = {
  id: true, reference: true, type: true, status: true, currency: true, supplierId: true, receivedAt: true,
  lines: {
    select: {
      id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true,
      product: { select: { sku: true } },
    },
  },
  freightCostLines: { select: { amountBase: true } },
  landedCostLinks: {
    where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
    select: { freightPO: { select: { freightCostLines: { select: { amountBase: true } } } } },
  },
} satisfies Prisma.PurchaseOrderSelect

type LockedPo = Prisma.PurchaseOrderGetPayload<{ select: typeof PO_SELECT }>

async function readPo(tx: Prisma.TransactionClient, poId: string): Promise<LockedPo> {
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: PO_SELECT })
  if (!po) throw new PoShortClosingRefusal('Purchase order not found.', 404)
  return po
}

const unitWord = (qty: number) => (qty === 1 ? 'unit' : 'units')
const num = (value: Decimal) => roundQuantity(value, 4).toNumber()

/** Spreads the freight over what the order now stands for. The line columns must already say so. */
async function revalueFreight(
  tx: Prisma.TransactionClient,
  po: LockedPo,
  input: { userId: string; chart: LandedCostChartRead; reason: 'purchase_order_line_closed_short' | 'purchase_order_line_closed_short_undone' },
): Promise<LandedCostRecalcResult | null> {
  const contributing = po.freightCostLines.some((c) => !toDecimal(c.amountBase).isZero())
    || po.landedCostLinks.some((link) => link.freightPO.freightCostLines.some((c) => !toDecimal(c.amountBase).isZero()))
  if (!contributing) return null
  const landed = await loadPurchaseOrderLineLandedQty(tx, po.lines)
  if (!po.lines.some((line) => requirePoLineLandedQty(landed, line.id).qty.gt(PO_LANDED_QTY_EPSILON))) return null
  const recalc = await recalculateDirectLandedCosts(tx, po.id, undefined, {
    triggeredById: input.userId,
    reason: input.reason,
    scheduleAdjustmentJournals: true,
    accountingSettings: chartOrThrow(input.chart),
  })
  await tx.landedCostLink.updateMany({ where: { primaryPoId: po.id, ...CONTRIBUTING_LANDED_COST_LINK_WHERE }, data: { allocated: true } })
  return recalc
}

/**
 * A line with billed units closed is billed up to its cap, which is what undoing takes for granted. Read under the order's lock: if the
 * bills and the ordered quantity no longer agree (the quantity was changed since), nothing is undone.
 */
async function assertBilledToCap(tx: Prisma.TransactionClient, po: LockedPo, poLineId: string): Promise<void> {
  const line = po.lines.find((l) => l.id === poLineId)!
  if (!toDecimal(line.qtyClosedBilled).gt(0)) return
  const sum = await tx.purchaseInvoiceLine.aggregate({ where: { poLineId }, _sum: { qtyBilled: true } })
  const billed = toDecimal(sum._sum.qtyBilled ?? 0)
  const cap = purchaseOrderLineBillableOrderedQty(line)
  if (billed.sub(cap).abs().gt(PO_LANDED_QTY_EPSILON)) {
    throw new PoShortClosingRefusal(`${line.product.sku} is billed for ${num(billed)} but the order now allows ${num(cap)}, so this closing cannot be undone safely. Correct the ordered quantity or the bills first.`, 409)
  }
}

/** The order's receipt status after a line's expected quantity changed. */
async function setStatusAfterClosing(tx: Prisma.TransactionClient, po: LockedPo): Promise<string> {
  const landed = await loadPurchaseOrderLineLandedQty(tx, po.lines)
  const lines = po.lines.map((line) => ({ ...line, landed: requirePoLineLandedQty(landed, line.id) }))
  const derived = derivePurchaseOrderReceiptStatus(lines)
  const data: Prisma.PurchaseOrderUpdateInput = {}
  if (derived === 'RECEIVED') {
    const transition = validatePurchaseOrderStatusTransition(po.status, 'RECEIVED')
    if (!transition.success) throw new PoShortClosingRefusal(transition.error ?? 'The order status does not allow this.')
    data.status = 'RECEIVED'
  }
  if (po.receivedAt === null && (derived === 'RECEIVED' || purchaseOrderOrderedGoodsIn(lines))) {
    // When the goods arrived, which is not when the last missing units were closed.
    const last = await tx.purchaseReceipt.aggregate({ where: { poId: po.id }, _max: { receivedAt: true } })
    data.receivedAt = last._max.receivedAt ?? new Date()
  }
  if (Object.keys(data).length > 0) await tx.purchaseOrder.update({ where: { id: po.id }, data })
  await receiveCompletedFreightForGoodsOrders(tx, [po.id])
  return derived === 'RECEIVED' ? 'RECEIVED' : po.status
}

type BillForClosing = Prisma.PurchaseInvoiceGetPayload<{ include: { lines: true } }>

/** The order's bills that carry the line, locked, oldest first. */
async function lockLineBills(tx: Prisma.TransactionClient, poId: string, poLineId: string): Promise<BillForClosing[]> {
  const ids = (await tx.purchaseInvoice.findMany({ where: { poId, lines: { some: { poLineId } } }, select: { id: true } })).map((b) => b.id).sort()
  if (ids.length === 0) return []
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${PrismaRuntime.join(ids)}) ORDER BY id FOR UPDATE`
  for (const id of ids) {
    try {
      await assertNoPendingDeletion(id, tx)
    } catch (error) {
      if (error instanceof PendingDocumentDeletionError) throw new PoShortClosingRefusal(error.message)
      throw error
    }
  }
  return readLineBills(tx, ids)
}

/** These bills, oldest first: pieces are taken from the end. */
export function readLineBills(tx: Prisma.TransactionClient, ids: string[]): Promise<BillForClosing[]> {
  return tx.purchaseInvoice.findMany({ where: { id: { in: ids } }, include: { lines: true }, orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] })
}

type Piece = {
  bill: BillForClosing
  qty: Decimal
  netForeign: Decimal
  transitBase: Decimal
  grirBase: Decimal
  inTransit: boolean
}

/** `billedQty` units of the line, taken from the last bill first, less what live closings already hold on each. */
export async function takePieces(tx: Prisma.TransactionClient, params: { po: LockedPo; poLineId: string; bills: BillForClosing[]; billedQty: Decimal }): Promise<Piece[]> {
  const { po, poLineId, bills } = params
  if (!params.billedQty.gt(0)) return []
  const taken = await tx.purchaseOrderLineShortClosingBill.groupBy({
    by: ['purchaseInvoiceId'],
    where: { closing: { poLineId, undoneAt: null } },
    _sum: { qty: true },
  })
  const takenByBill = new Map(taken.map((row) => [row.purchaseInvoiceId!, toDecimal(row._sum.qty ?? 0)]))
  const valuation = await loadGrirPoValuation(tx, po.id)
  const goodsUnit = valuation.goodsUnitCostByLine.get(poLineId)
  if (!goodsUnit) throw new Error(`Purchase order line ${poLineId} has no goods cost`)

  const pieces: Piece[] = []
  let left = params.billedQty
  for (const bill of [...bills].reverse()) {
    if (!left.gt(0)) break
    const lines = bill.lines.filter((line) => line.poLineId === poLineId)
    const billed = lines.reduce((sum, line) => sum.add(toDecimal(line.qtyBilled)), toDecimal(0))
    const room = billed.sub(takenByBill.get(bill.id) ?? 0)
    if (!room.gt(0)) continue
    const qty = room.lt(left) ? room : left
    left = left.sub(qty)
    const share = (value: (line: (typeof lines)[number]) => Decimal) => roundQuantity(lines.reduce((sum, line) => sum.add(value(line)), toDecimal(0)).mul(qty).div(billed), 6)
    const fx = billIsFxManaged(bill) && lines.every((line) => line.stockUnitForeign !== null)
    // A per-event bill put its STOCK part on transit at the bill's rate (its price difference went elsewhere).
    const transitBase = fx
      ? roundQuantity(share((line) => toDecimal(line.qtyBilled).mul(toDecimal(line.stockUnitForeign!))).div(toDecimal(bill.fxEventRateToBase!)), 6)
      : share((line) => toDecimal(line.totalBase))
    const posted = await tx.transitSubledgerMovement.findFirst({
      where: { sourceType: 'PURCHASE_BILL', sourceRef: po.id, idempotencyKey: { startsWith: `purchase-invoice:${bill.id}:` } },
      select: { id: true },
    })
    pieces.push({
      bill,
      qty,
      netForeign: share((line) => toDecimal(line.totalForeign)),
      transitBase,
      grirBase: fx ? transitBase : roundQuantity(goodsUnit.mul(qty), 6),
      inTransit: posted !== null,
    })
  }
  if (left.gt(PO_LANDED_QTY_EPSILON)) throw new Error(`The bills of line ${poLineId} do not hold the ${num(params.billedQty)} billed units to be closed`)
  return pieces
}

const NO_ROOM_PHRASE = 'has no room left for a supplier credit of'

export function noRoomWarning(label: string, credit: { gross: Decimal; room: Decimal }, currency: string, before = false): string {
  const why = noRoomKind(credit.room) === 'covered' ? 'its credit notes already cover it' : `its credit notes leave only ${credit.room.toFixed(2)} of it`
  return `Bill ${label} ${NO_ROOM_PHRASE} ${credit.gross.toFixed(2)} ${currency} (${why}), so no credit note ${before ? 'will be' : 'was'} drafted for it.`
}

const NO_DRAFT_WITHOUT_A_PERSON = 'so no credit note was drafted from the scanner'

/**
 * The scanner cannot ask whether a supplier credit note already on the order is the one for these units, as the page does. Such a note
 * (entered by hand, linked to no closed units, and on a bill of the closed line or on no bill) stops a refund from drafting a second one,
 * and stops a write-off of billed units. Every bill of the line counts, not only those the units are taken from: which bill the missing
 * units are on is IMS's own choice, and the supplier may have credited another of them.
 */
async function unlinkedCreditNoteLabels(tx: Prisma.TransactionClient, poId: string, lineBillIds: string[]): Promise<string[]> {
  const notes = await tx.supplierCreditNote.findMany({
    where: {
      poId, isReturnGenerated: false, shortClosingBills: { none: { closing: { undoneAt: null } } },
      OR: [{ purchaseInvoiceId: null }, { purchaseInvoiceId: { in: lineBillIds } }],
    },
    select: { id: true, reference: true, creditNoteNumber: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  return notes.map((note) => note.creditNoteNumber ?? note.reference ?? note.id)
}

/**
 * Whether closing drafted a supplier credit note. Worked out from what the closing keeps, so it says the same after an undo (which
 * deletes the draft) and after a later draft or link on the page. Right for a closing that linked no note, as the scanner's never do.
 */
export function closingDraftedCredit(closing: {
  resolution: PoShortResolutionValue
  currency: string
  poLineId: string
  bills: ReadonlyArray<{ netForeign: DecimalInput; purchaseInvoice: Parameters<typeof shortCreditGross>[0] | null }>
  warnings: readonly string[]
}): boolean {
  if (closing.resolution !== 'SUPPLIER_REFUND' || closing.warnings.some((warning) => warning.includes(NO_DRAFT_WITHOUT_A_PERSON))) return false
  // As draftShortCredits decides: a value that rounds to nothing is not drafted, and says nothing.
  const withValue = closing.bills.filter((piece) => piece.purchaseInvoice && shortCreditGross(piece.purchaseInvoice, closing.poLineId, piece.netForeign, closing.currency).gt(0)).length
  return withValue > closing.warnings.filter((warning) => warning.includes(NO_ROOM_PHRASE)).length
}

export function unpostedBillWarning(label: string, amount: Decimal, currency: string, before = false): string {
  return `The bill ${label} was not posted by IMS, so IMS ${before ? 'writes' : 'wrote'} no journal. If it is in Xero, move ${roundQuantity(amount, 2).toFixed(2)} ${currency} from Stock in Transit by hand.`
}

export function postingOffWarning(amount: Decimal, currency: string, before = false, held = false): string {
  const value = `${roundQuantity(amount, 2).toFixed(2)} ${currency}`
  if (held) {
    return before
      ? `Writes to the accounting system are on hold, so no journal will be sent and ${value} will stay in Stock in Transit. To have it moved, close the units once the hold is lifted.`
      : `Writes to the accounting system are on hold, so no journal was sent and ${value} stays in Stock in Transit. To move it once the hold is lifted: undo this closing, then close the units once more.`
  }
  return before
    ? `Accounting posting is off or no accounting system is connected, so no journal will be written and ${value} will stay in Stock in Transit. To have it moved, turn posting on before closing.`
    : `Accounting posting is off or no accounting system is connected, so no journal was written and ${value} stays in Stock in Transit. To move it: turn posting on, undo this closing, then close the units once more.`
}

/** One DRAFT supplier credit note per bill with a piece, linked from the piece. Returns what it could not draft as warnings. */
async function draftShortCredits(
  tx: Prisma.TransactionClient,
  input: { po: LockedPo; closingId: string; sku: string; userId: string; pieceIds?: readonly string[] },
): Promise<{ drafts: ShortClosingCreditDraft[]; warnings: string[] }> {
  const drafts: ShortClosingCreditDraft[] = []
  const warnings: string[] = []
  const pieces = await tx.purchaseOrderLineShortClosingBill.findMany({
    where: { closingId: input.closingId, creditNoteId: null, ...(input.pieceIds ? { id: { in: [...input.pieceIds] } } : {}) },
    include: {
      closing: { select: { poLineId: true } },
      purchaseInvoice: { include: { lines: true, supplierCreditNotes: { select: { amountForeign: true } } } },
    },
    orderBy: { purchaseInvoiceId: 'asc' },
  })
  for (const piece of pieces) {
    // The bills are locked and were just written on the piece.
    const bill = piece.purchaseInvoice!
    const label = bill.invoiceNumber ?? bill.id
    const credit = shortCreditAmount(bill, piece.closing.poLineId, piece.netForeign, input.po.currency)
    const { gross, amount } = credit
    if (!gross.gt(0)) continue
    if (amount === null) {
      warnings.push(noRoomWarning(label, credit, input.po.currency))
      continue
    }
    const rate = billCreditRate(bill)
    const reference = `SHORT-${input.po.reference}-${piece.id.slice(-6)}`
    const note = await tx.supplierCreditNote.create({
      data: {
        poId: input.po.id,
        purchaseInvoiceId: bill.id,
        supplierId: input.po.supplierId,
        reference,
        amountForeign: amount,
        amountBase: supplierCreditNoteAmountBase(amount.toString(), rate.rateToBase),
        currency: input.po.currency,
        fxRateToBase: rate.rateToBase.toDecimalPlaces(8, PrismaRuntime.Decimal.ROUND_HALF_UP),
        ...rate.columns,
        reason: `Not delivered: ${num(toDecimal(piece.qty))} x ${input.sku} on ${input.po.reference}`,
        status: 'DRAFT',
        createdBy: input.userId,
      },
      select: { id: true },
    })
    await tx.purchaseOrderLineShortClosingBill.update({ where: { id: piece.id }, data: { creditNoteId: note.id, creditNoteByHand: false } })
    drafts.push({ id: note.id, reference, amountForeign: amount.toNumber(), currency: input.po.currency, purchaseInvoiceId: bill.id })
  }
  return { drafts, warnings }
}

/** Each chosen note takes the closing's piece on its own bill. */
async function linkChosenNotes(tx: Prisma.TransactionClient, input: { poId: string; closingId: string; noteIds: readonly string[] }): Promise<string[]> {
  const warnings: string[] = []
  const used = new Set<string>()
  for (const noteId of [...input.noteIds].sort()) {
    const note = await tx.supplierCreditNote.findFirst({ where: { id: noteId, poId: input.poId }, select: { purchaseInvoiceId: true } })
    const piece = note?.purchaseInvoiceId
      ? await tx.purchaseOrderLineShortClosingBill.findFirst({ where: { closingId: input.closingId, purchaseInvoiceId: note.purchaseInvoiceId }, select: { id: true } })
      : null
    if (!note?.purchaseInvoiceId || !piece) throw new PoShortClosingRefusal('That credit note is against another bill than these units.')
    if (used.has(piece.id)) throw new PoShortClosingRefusal('Choose one credit note for each bill.')
    used.add(piece.id)
    const pieces = await readLinkablePieces(tx, { poId: input.poId, billId: note.purchaseInvoiceId, pieceIds: [piece.id] })
    const warning = await linkExistingCreditNote(tx, { poId: input.poId, creditNoteId: noteId, pieces, whileClosing: true })
    if (warning) warnings.push(warning)
  }
  return warnings
}

/** A supplier credit entered by hand may already pay for the missing units; nothing links it to them, so the operator is asked. */
export async function handEnteredCreditWarnings(
  tx: Prisma.TransactionClient,
  po: LockedPo,
  before = false,
  /** Notes the preview offers to link, and whether each is of these units' value: said to be chosen, not to be a reason against a refund. */
  offered: ReadonlyMap<string, boolean> = new Map(),
): Promise<string[]> {
  const notes = await tx.supplierCreditNote.findMany({
    where: { poId: po.id, isReturnGenerated: false },
    select: { id: true, reference: true, creditNoteNumber: true, amountForeign: true, currency: true, status: true, shortClosingBills: SHORT_CLOSING_CREDIT_SELECT },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const byHand = notes.filter((note) => !isShortClosingCredit(note))
  const sentence = (list: typeof byHand, advice: string) => (list.length === 0 ? [] : [`${po.reference} already has a supplier credit note: ${list
    .map((note) => `${note.creditNoteNumber ?? note.reference} (${toDecimal(note.amountForeign).toFixed(2)} ${note.currency}, ${note.status.toLowerCase()})`)
    .join(', ')}. ${advice}`])
  return [
    ...sentence(byHand.filter((note) => offered.get(note.id) === true), 'If it is for these units, choose it below.'),
    // Of another amount it cannot be linked to all of them, and it may pay for them among other things.
    ...sentence(byHand.filter((note) => offered.get(note.id) === false), 'If it is for these units, choose it below. If it pays for them and something else, do not close them as a supplier refund.'),
    ...sentence(byHand.filter((note) => !offered.has(note.id)), `Check first that it does not already pay for these units; if it does, ${before ? 'do not close them as a supplier refund' : 'undo this closing'}.`),
  ]
}

const closingLinkFingerprint = (ids: readonly string[] | undefined) => (ids?.length ? JSON.stringify([...ids].sort()) : '')

async function readSavedClosing(
  tx: Prisma.TransactionClient,
  input: ClosePoLineShortInput,
): Promise<ClosePoLineShortResult | null> {
  const saved = await tx.purchaseOrderLineShortClosing.findUnique({
    where: { requestId: input.requestId },
    include: {
      poLine: { select: { product: { select: { sku: true } }, po: { select: { id: true, reference: true, status: true } } } },
      bills: { include: { creditNote: { select: { id: true, reference: true, amountForeign: true, currency: true } } }, orderBy: { purchaseInvoiceId: 'asc' } },
    },
  })
  if (!saved) return null
  const same = saved.poLineId === input.poLineId && saved.resolution === input.resolution
    && toDecimal(saved.qty).eq(toDecimal(input.qty)) && (saved.note ?? '') === (input.note?.trim() ?? '')
  const asked = await tx.poShortCreditRequest.findUnique({ where: { requestId: input.requestId }, select: { fingerprint: true } })
  if (!same || (asked?.fingerprint ?? '') !== closingLinkFingerprint(input.linkCreditNoteIds)) {
    throw new PoShortClosingRefusal(new RequestIdClaimedError().message, 409)
  }
  return {
    closingId: saved.id,
    poId: saved.poLine.po.id,
    poReference: saved.poLine.po.reference,
    sku: saved.poLine.product.sku,
    qty: num(toDecimal(saved.qty)),
    billedQty: num(toDecimal(saved.billedQty)),
    resolution: saved.resolution,
    replayed: true,
    undone: saved.undoneAt !== null,
    poStatus: saved.poLine.po.status,
    creditNotes: saved.bills.flatMap((piece) => (piece.creditNote
      ? [{ id: piece.creditNote.id, reference: piece.creditNote.reference, amountForeign: Number(piece.creditNote.amountForeign), currency: piece.creditNote.currency, purchaseInvoiceId: piece.purchaseInvoiceId! }]
      : [])),
    journalledBase: saved.journalBase === null ? null : Number(saved.journalBase),
    warnings: saved.warnings,
    landedCostRecalc: null,
  }
}

/** The line as it may be closed now, or the refusal. Reads only: the preview asks the same question as the close. */
export async function readClosableLine(
  tx: Prisma.TransactionClient,
  input: { poId: string; poLineId: string; qty: Decimal | null; expectedMissing?: number },
) {
  const po = await readPo(tx, input.poId)
  const line = po.lines.find((l) => l.id === input.poLineId)
  if (!line) throw new PoShortClosingRefusal('Purchase order line not found.', 404)
  if (po.type !== 'GOODS') throw new PoShortClosingRefusal(`${po.reference} is not a goods order.`)
  if (po.status !== 'PARTIALLY_RECEIVED') throw new PoShortClosingRefusal(`Missing units can only be closed while an order is part received. ${po.reference} is ${po.status}.`)

  const landed = await loadPurchaseOrderLineLandedQty(tx, po.lines)
  const lineLanded = requirePoLineLandedQty(landed, line.id)
  // Ordered units only: a replacement the supplier owes is not one of them.
  const offered = toDecimal(Math.max(0, num(purchaseOrderLineRemainder(line, lineLanded.qty).ordinarySigned)))
  const qty = input.qty ?? offered
  if (input.expectedMissing !== undefined && offered.sub(input.expectedMissing).abs().gt(PO_LANDED_QTY_EPSILON)) {
    throw new PoShortClosingRefusal(`The number of missing units changed while this was open: ${num(offered)} ${num(offered) === 1 ? 'is' : 'are'} missing now, not ${input.expectedMissing}. Close this and start again.`, 409)
  }
  if (!offered.gt(0) || qty.gt(offered.add(PO_LANDED_QTY_EPSILON))) {
    throw new PoShortClosingRefusal(`Only ${num(offered)} ${num(offered) === 1 ? 'is' : 'are'} still missing.`, 409)
  }
  try {
    await assertNoLiveAsnForRetirement(tx, po.reference, 'close', po.lines.map((l) => l.id))
  } catch (error) {
    if (error instanceof PoLiveAsnRefusedError) throw new PoShortClosingRefusal(error.message)
    throw error
  }
  if (po.lines.some((l) => requirePoLineLandedQty(landed, l.id).fromUnabsorbedWmsSnapshot.gt(PO_LANDED_QTY_EPSILON))) {
    throw new PoShortClosingRefusal(`${po.reference} has warehouse stock that is not yet booked into this order. Reconcile it on the order first.`)
  }
  return { po, line, offered, qty }
}

export async function closePoLineShortInTx(tx: Prisma.TransactionClient, input: ClosePoLineShortInput): Promise<ClosePoLineShortResult> {
  const qty = toDecimal(input.qty)
  if (!input.requestId) throw new PoShortClosingRefusal('A request id is required.')
  if (!qty.gt(0) || !qty.eq(roundQuantity(qty, 4))) throw new PoShortClosingRefusal('Enter a quantity above zero, with at most 4 decimal places.')
  const note = input.note?.trim() || null

  const links = input.linkCreditNoteIds ?? []
  if (links.length > 0 && input.resolution !== 'SUPPLIER_REFUND') throw new PoShortClosingRefusal('A credit note can only be linked to units closed as a supplier refund.')

  await claimRequestId(tx, input.requestId, 'short_closing')
  const saved = await readSavedClosing(tx, input)
  if (saved) return saved

  const probe = await tx.purchaseOrderLine.findUnique({ where: { id: input.poLineId }, select: { poId: true } })
  if (!probe) throw new PoShortClosingRefusal('Purchase order line not found.', 404)

  const baseCurrency = await resolveBaseCurrencyCode(tx)
  let writeOff: { reasonId: string; accountCode: string } | null = null
  if (input.resolution === 'WRITTEN_OFF') {
    const connector = chartOrThrow(input.chart).connector
    const transit = connector ? (await readStockReceiptAccountsTx(tx, connector)).transitAccount : null
    const first = await readPoShortWriteOffReason(tx, transit)
    if (!first.ok) throw new PoShortClosingRefusal(first.message)
    // Held to the end, so it cannot be changed under the journal. Read again: it may have changed before the lock.
    await tx.$queryRaw`SELECT id FROM adjustment_reasons WHERE id = ${first.reasonId} FOR SHARE`
    const locked = await readPoShortWriteOffReason(tx, transit)
    if (!locked.ok) throw new PoShortClosingRefusal(locked.message)
    writeOff = { reasonId: locked.reasonId, accountCode: locked.accountCode }
  }

  await lockOrderAndLinkedFreight(tx, probe.poId)
  await input.extraChecks?.(tx, probe.poId)
  const { po, line } = await readClosableLine(tx, { poId: probe.poId, poLineId: input.poLineId, qty, expectedMissing: input.expectedMissing })

  const bills = await lockLineBills(tx, po.id, line.id)
  const billed = bills.flatMap((b) => b.lines).filter((l) => l.poLineId === line.id).reduce((sum, l) => sum.add(toDecimal(l.qtyBilled)), toDecimal(0))
  const billedQty = roundQuantity(resolvePoLineShortClosingBilledQty({
    billed, qty: line.qty, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, closingQty: qty,
  }), 4)
  const pieces = await takePieces(tx, { po, poLineId: line.id, bills, billedQty })
  const unasked = input.source === 'SCANNER' && billedQty.gt(0) ? await unlinkedCreditNoteLabels(tx, po.id, bills.map((bill) => bill.id)) : []
  if (unasked.length > 0 && input.resolution === 'WRITTEN_OFF') {
    throw new PoShortClosingRefusal(`${po.reference} has a supplier credit note that may already pay for these units (${unasked.join(', ')}). Close them on the purchase order page instead.`)
  }

  const closing = await tx.purchaseOrderLineShortClosing.create({
    data: {
      requestId: input.requestId,
      poLineId: line.id,
      resolution: input.resolution,
      qty,
      billedQty,
      note,
      source: input.source,
      reasonId: writeOff?.reasonId ?? null,
      accountCode: writeOff?.accountCode ?? null,
      createdById: input.userId,
      bills: {
        create: pieces.map((piece) => ({
          purchaseInvoiceId: piece.bill.id, qty: piece.qty, netForeign: piece.netForeign, transitBase: piece.transitBase,
          grirBase: piece.grirBase, inTransit: piece.inTransit,
        })),
      },
    },
    include: { bills: true },
  })
  await tx.purchaseOrderLine.update({ where: { id: line.id }, data: { qtyClosedShort: { increment: qty }, qtyClosedBilled: { increment: billedQty } } })

  const sku = line.product.sku
  const warnings: string[] = []
  let creditNotes: ShortClosingCreditDraft[] = []
  let journalledBase: number | null = null
  let shownWriteOff: ShortClosingShown['writeOff'] = writeOff ? { ...writeOff, amountBase: 0, posts: false } : null
  if (writeOff && closing.bills.length > 0) {
    await recordGrirShortWriteOff(tx, {
      closingId: closing.id, poId: po.id, supplierId: po.supplierId, journalDate: businessDateYmd(new Date()), at: new Date(),
      pieces: closing.bills.map((piece) => ({ pieceId: piece.id, poLineId: line.id, qty: piece.qty, grirBase: piece.grirBase, transitBase: piece.transitBase })),
    })
    const transitBase = closing.bills.filter((p) => p.inTransit).reduce((sum, p) => sum.add(toDecimal(p.transitBase)), toDecimal(0))
    for (const piece of pieces.filter((p) => !p.inTransit)) {
      warnings.push(unpostedBillWarning(piece.bill.invoiceNumber ?? piece.bill.id, piece.transitBase, baseCurrency))
    }
    if (transitBase.gt(0)) {
      const narration = `${po.reference}: ${num(qty)} x ${sku} billed and never delivered, written off`
      const posted = await postPoShortWriteOffJournalTx(tx, {
        closingId: closing.id, poId: po.id, connector: chartOrThrow(input.chart).connector, accountCode: writeOff.accountCode,
        transitBase, reference: `Not delivered: ${po.reference}`, narration,
      })
      if ((!posted || posted === 'held') && roundQuantity(transitBase, 2).gt(0)) {
        warnings.push(postingOffWarning(transitBase, baseCurrency, false, posted === 'held'))
      }
      shownWriteOff = { ...writeOff, amountBase: roundQuantity(transitBase, 2).toNumber(), posts: Boolean(posted) && posted !== 'held' }
      if (posted && posted !== 'held') {
        journalledBase = posted.amount.toNumber()
        await tx.purchaseOrderLineShortClosing.update({
          where: { id: closing.id },
          data: { journalKey: posted.key, journalConnector: posted.connector, journalTransitAccount: posted.transitAccount, journalBase: posted.amount },
        })
      }
    }
  } else if (input.resolution === 'SUPPLIER_REFUND') {
    warnings.push(...await linkChosenNotes(tx, { poId: po.id, closingId: closing.id, noteIds: input.linkCreditNoteIds ?? [] }))
    if (unasked.length > 0) {
      warnings.push(`${po.reference} already has a supplier credit note (${unasked.join(', ')}), ${NO_DRAFT_WITHOUT_A_PERSON}. On the order page, use "Link or draft credit note" on the closed units.`)
    } else {
      const drafted = await draftShortCredits(tx, { po, closingId: closing.id, sku, userId: input.userId })
      creditNotes = drafted.drafts
      warnings.push(...drafted.warnings)
    }
  }

  if (links.length > 0) {
    await tx.poShortCreditRequest.create({
      data: { requestId: input.requestId, kind: 'short_closing', fingerprint: closingLinkFingerprint(links), createdById: input.userId },
    })
  }

  if (billedQty.gt(0) && unasked.length === 0) warnings.push(...await handEnteredCreditWarnings(tx, po))

  const after = await readPo(tx, po.id)
  const landedCostRecalc = await revalueFreight(tx, after, { userId: input.userId, chart: input.chart, reason: 'purchase_order_line_closed_short' })
  const poStatus = await setStatusAfterClosing(tx, after)

  // Compared with what was done, under the locks, before anything is committed: a throw takes all of it back.
  // A bill whose units were linked to a note a person entered gets no draft, whatever the preview said it would draft.
  const linkedBills = links.length === 0 ? new Set<string>() : new Set((await tx.purchaseOrderLineShortClosingBill.findMany({
    where: { closingId: closing.id, creditNoteByHand: true }, select: { purchaseInvoiceId: true },
  })).map((piece) => piece.purchaseInvoiceId))
  if (input.shown && !sameAsShown({ ...input.shown, drafts: input.shown.drafts.filter((d) => !linkedBills.has(d.purchaseInvoiceId)) }, {
    billedQty: num(billedQty),
    bills: pieces.map((piece) => ({ purchaseInvoiceId: piece.bill.id, qty: num(piece.qty) })),
    drafts: creditNotes.map((note) => ({ purchaseInvoiceId: note.purchaseInvoiceId, amountForeign: note.amountForeign })),
    writeOff: shownWriteOff,
    receivesOrder: poStatus === 'RECEIVED',
  })) throw new PoShortClosingRefusal(SHORT_CLOSING_SHOWN_STALE, 409)

  await tx.purchaseOrderLineShortClosing.update({ where: { id: closing.id }, data: { warnings } })

  return {
    closingId: closing.id, poId: po.id, poReference: po.reference, sku, qty: num(qty), billedQty: num(billedQty), resolution: input.resolution,
    replayed: false, undone: false, poStatus, creditNotes, journalledBase, warnings, landedCostRecalc,
  }
}

export type UndoPoLineShortClosingInput = {
  requestId: string
  closingId: string
  note?: string | null
  userId: string
  chart: LandedCostChartRead
}

export type UndoPoLineShortClosingResult = {
  closingId: string
  poId: string
  poReference: string
  sku: string
  qty: number
  replayed: boolean
  poStatus: string
  /** What followed the commit and needs a look (the freight revaluation). */
  warnings: string[]
  landedCostRecalc: LandedCostRecalcResult | null
}

export async function undoPoLineShortClosingInTx(tx: Prisma.TransactionClient, input: UndoPoLineShortClosingInput): Promise<UndoPoLineShortClosingResult> {
  if (!input.requestId) throw new PoShortClosingRefusal('A request id is required.')
  await claimRequestId(tx, input.requestId, 'short_undo')
  const note = input.note?.trim() || null

  const include = {
    poLine: { select: { poId: true, product: { select: { sku: true } }, po: { select: { reference: true, status: true } } } },
    bills: true,
  } as const
  const saved = await tx.purchaseOrderLineShortClosing.findUnique({ where: { undoRequestId: input.requestId }, include })
  if (saved) {
    if (saved.id !== input.closingId || (saved.undoNote ?? null) !== note) throw new PoShortClosingRefusal(new RequestIdClaimedError().message, 409)
    return {
      closingId: saved.id, poId: saved.poLine.poId, poReference: saved.poLine.po.reference, sku: saved.poLine.product.sku,
      qty: num(toDecimal(saved.qty)), replayed: true, poStatus: saved.poLine.po.status, warnings: [], landedCostRecalc: null,
    }
  }

  const probe = await tx.purchaseOrderLineShortClosing.findUnique({ where: { id: input.closingId }, select: { poLine: { select: { poId: true } } } })
  if (!probe) throw new PoShortClosingRefusal('That closing was not found.', 404)
  const poId = probe.poLine.poId
  await lockOrderAndLinkedFreight(tx, poId)

  const closing = await tx.purchaseOrderLineShortClosing.findUnique({ where: { id: input.closingId }, include })
  if (!closing) throw new PoShortClosingRefusal('That closing was not found.', 404)
  const po = await readPo(tx, poId)
  if (po.type !== 'GOODS') throw new PoShortClosingRefusal(`${po.reference} is not a goods order.`)
  const reopen = validateShortClosingUndoReopen(po.status)
  if (!reopen.success) throw new PoShortClosingRefusal(reopen.error ?? 'The order status does not allow this.')
  if (closing.undoneAt !== null) throw new PoShortClosingRefusal('This closing has already been undone.', 409)
  const later = await tx.purchaseOrderLineShortClosing.findFirst({
    where: { poLineId: closing.poLineId, undoneAt: null, seq: { gt: closing.seq } },
    select: { id: true },
  })
  if (later) throw new PoShortClosingRefusal(LATER_SHORT_CLOSING_REFUSAL, 409)
  await assertBilledToCap(tx, po, closing.poLineId)

  const noteIds = closing.bills.flatMap((piece) => (piece.creditNoteId ? [piece.creditNoteId] : [])).sort()
  if (noteIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM supplier_credit_notes WHERE id IN (${PrismaRuntime.join(noteIds)}) ORDER BY id FOR UPDATE`
    const posted = await tx.supplierCreditNote.findFirst({ where: { id: { in: noteIds }, status: 'POSTED' }, select: { id: true } })
    if (posted) throw new PoShortClosingRefusal(POSTED_SHORT_CREDIT_REFUSAL)
    const byHand = [...new Set(closing.bills.flatMap((piece) => (piece.creditNoteId && piece.creditNoteByHand ? [piece.creditNoteId] : [])))]
    // A note a person entered is kept and unlinked from EVERY piece it covers: its amount is their sum, so none of them can keep it.
    if (byHand.length > 0) {
      await tx.purchaseOrderLineShortClosingBill.updateMany({ where: { creditNoteId: { in: byHand } }, data: { creditNoteId: null, creditNoteByHand: false } })
    }
    // Drafted by IMS for the closing, so it goes with it (the piece's link clears itself).
    await tx.supplierCreditNote.deleteMany({ where: { id: { in: noteIds.filter((id) => !byHand.includes(id)) }, status: 'DRAFT' } })
  }

  const qty = toDecimal(closing.qty)
  const sku = closing.poLine.product.sku
  if (closing.resolution === 'WRITTEN_OFF' && closing.bills.length > 0) {
    await recordGrirShortWriteOff(tx, {
      closingId: closing.id, poId, supplierId: po.supplierId, journalDate: businessDateYmd(new Date()), at: new Date(), undo: true,
      pieces: closing.bills.map((piece) => ({ pieceId: piece.id, poLineId: closing.poLineId, qty: piece.qty, grirBase: piece.grirBase, transitBase: piece.transitBase })),
    })
  }
  if (closing.journalKey) {
    await postPoShortWriteOffUndoJournalTx(tx, {
      closingId: closing.id, poId, journalKey: closing.journalKey, connector: closing.journalConnector!, transitAccount: closing.journalTransitAccount!,
      accountCode: closing.accountCode!, transitBase: closing.journalBase!, reference: `Not delivered, undone: ${po.reference}`,
      narration: `${po.reference}: write-off of ${num(qty)} x ${sku} undone`,
    })
  }

  await tx.purchaseOrderLineShortClosing.update({
    where: { id: closing.id },
    data: { undoneAt: new Date(), undoneById: input.userId, undoRequestId: input.requestId, undoNote: note },
  })
  await tx.purchaseOrderLine.update({ where: { id: closing.poLineId }, data: { qtyClosedShort: { decrement: qty }, qtyClosedBilled: { decrement: closing.billedQty } } })

  const after = await readPo(tx, poId)
  const landedCostRecalc = await revalueFreight(tx, after, { userId: input.userId, chart: input.chart, reason: 'purchase_order_line_closed_short_undone' })
  const landed = await loadPurchaseOrderLineLandedQty(tx, after.lines)
  const reopened = derivePurchaseOrderReceiptStatus(after.lines.map((line) => ({ ...line, landed: requirePoLineLandedQty(landed, line.id) }))) === 'PARTIALLY_RECEIVED'
  if (reopened) await tx.purchaseOrder.update({ where: { id: poId }, data: { status: 'PARTIALLY_RECEIVED', receivedAt: null } })

  return {
    closingId: closing.id, poId, poReference: po.reference, sku, qty: num(qty), replayed: false,
    poStatus: reopened ? 'PARTIALLY_RECEIVED' : after.status, warnings: [], landedCostRecalc,
  }
}

/** The closing in its own transaction, then what follows the commit: the freight journals and the activity log. */
export async function closePoLineShort(input: ClosePoLineShortInput): Promise<ClosePoLineShortResult> {
  const result = await inFreshTransaction((tx) => closePoLineShortInTx(tx, input))
  if (result.replayed) return result
  const afterCommit = await settleCloseShortRevaluation(result.landedCostRecalc, { reference: result.poReference }, result.poId)
  if (afterCommit.length > 0) {
    result.warnings.push(...afterCommit)
    // Kept with the closing for a repeat of this request; the closing itself is already committed.
    await db.purchaseOrderLineShortClosing.update({ where: { id: result.closingId }, data: { warnings: result.warnings } })
      .catch((error) => console.error('Failed to store the warnings of a closing:', error))
  }
  await logActivity({
    entityType: 'PURCHASE_ORDER',
    entityId: result.poId,
    action: 'po_line_closed_short',
    tag: 'purchase',
    level: result.warnings.length > 0 ? 'WARNING' : 'INFO',
    description: `Closed ${result.qty} missing ${unitWord(result.qty)} of ${result.sku} on ${result.poReference} `
      + `(${result.resolution === 'SUPPLIER_REFUND' ? 'supplier refund' : result.billedQty > 0 ? 'written off' : 'nothing billed'}; ${result.billedQty} of them billed)`
      + (result.warnings.length > 0 ? `. ${result.warnings.join(' ')}` : ''),
    metadata: {
      reference: result.poReference, closingId: result.closingId, sku: result.sku, qty: result.qty, billedQty: result.billedQty, resolution: result.resolution,
      source: input.source, note: input.note?.trim() || null, personId: input.userId,
      creditNoteIds: result.creditNotes.map((n) => n.id), journalledBase: result.journalledBase, warnings: result.warnings,
    },
  })
  return result
}

export async function undoPoLineShortClosing(input: UndoPoLineShortClosingInput): Promise<UndoPoLineShortClosingResult> {
  const result = await inFreshTransaction((tx) => undoPoLineShortClosingInTx(tx, input))
  if (result.replayed) return result
  const warnings = await settleCloseShortRevaluation(result.landedCostRecalc, { reference: result.poReference, undone: true }, result.poId)
  result.warnings.push(...warnings)
  await logActivity({
    entityType: 'PURCHASE_ORDER',
    entityId: result.poId,
    action: 'po_line_closed_short_undone',
    tag: 'purchase',
    level: warnings.length > 0 ? 'WARNING' : 'INFO',
    description: `Reopened ${result.qty} closed ${unitWord(result.qty)} of ${result.sku} on ${result.poReference}` + (warnings.length > 0 ? `. ${warnings.join(' ')}` : ''),
    metadata: { reference: result.poReference, closingId: result.closingId, qty: result.qty, warnings },
  })
  return result
}

export type LinkOrDraftShortCreditInput = {
  requestId: string
  poId: string
  billId: string
  pieceIds: string[]
  /** A note on the order to link; null drafts one per piece. */
  creditNoteId: string | null
  userId: string
}

export type LinkOrDraftShortCreditResult = { replayed: boolean; drafts: ShortClosingCreditDraft[]; warnings: string[] }

/** For closed units waiting with no note (or with only IMS's draft): link a note a person entered, or draft them now. */
export async function linkOrDraftShortCredit(input: LinkOrDraftShortCreditInput): Promise<LinkOrDraftShortCreditResult> {
  if (!input.requestId) throw new PoShortClosingRefusal('A request id is required.')
  if (input.pieceIds.length === 0) throw new PoShortClosingRefusal('Tick the closed units the credit note is for.')
  const fingerprint = JSON.stringify([input.poId, input.billId, [...input.pieceIds].sort(), input.creditNoteId])
  const result = await inFreshTransaction(async (tx) => {
    await claimRequestId(tx, input.requestId, 'short_credit')
    const saved = await tx.poShortCreditRequest.findUnique({ where: { requestId: input.requestId } })
    if (saved) {
      if (saved.fingerprint !== fingerprint) throw new PoShortClosingRefusal(new RequestIdClaimedError().message, 409)
      if (saved.creditNoteId && await tx.supplierCreditNote.count({ where: { id: saved.creditNoteId } }) === 0) {
        throw new PoShortClosingRefusal(DISCARDED_NOTE_REPEAT, 409)
      }
      // "Draft now" stores no note id: its drafts are those its pieces still name (an undo deletes them, a hand note replaces them).
      if (!input.creditNoteId) {
        const ids = [...new Set(input.pieceIds)]
        const drafted = await tx.purchaseOrderLineShortClosingBill.count({
          where: { id: { in: ids }, creditNoteId: { not: null }, creditNoteByHand: false, closing: { undoneAt: null } },
        })
        if (drafted < ids.length) throw new PoShortClosingRefusal(DISCARDED_NOTE_REPEAT, 409)
      }
      const again = saved.creditNoteId ? await postedNoteTransitWarning(tx, saved.creditNoteId, saved.createdAt) : null
      return { replayed: true, drafts: [], warnings: again ? [again] : [], po: null }
    }
    await lockOrderAndLinkedFreight(tx, input.poId)
    await lockBillForCredit(tx, input.billId)
    const po = await readPo(tx, input.poId)
    const pieces = await readLinkablePieces(tx, { poId: input.poId, billId: input.billId, pieceIds: input.pieceIds })
    const drafts: ShortClosingCreditDraft[] = []
    const warnings: string[] = []
    if (input.creditNoteId) {
      const warning = await linkExistingCreditNote(tx, { poId: input.poId, creditNoteId: input.creditNoteId, pieces })
      if (warning) warnings.push(warning)
    } else {
      if (pieces.some((p) => p.creditNoteId !== null)) throw new PoShortClosingRefusal('A draft credit note is already there for these units. Reload the page.', 409)
      for (const piece of pieces) {
        const drafted = await draftShortCredits(tx, { po, closingId: piece.closing.id, sku: piece.closing.poLine.product.sku, userId: input.userId, pieceIds: [piece.id] })
        // No room on the bill: nothing is saved, so the person can clear the bill's credit notes and try again.
        if (drafted.warnings.length > 0) throw new PoShortClosingRefusal(drafted.warnings.join(' '))
        if (drafted.drafts.length === 0) {
          throw new PoShortClosingRefusal(`The closed units of ${piece.closing.poLine.product.sku} have no value on their bill, so there is nothing to credit. Nothing was saved.`)
        }
        drafts.push(...drafted.drafts)
      }
    }
    await tx.poShortCreditRequest.create({
      data: { requestId: input.requestId, kind: 'short_credit', fingerprint, creditNoteId: input.creditNoteId, createdById: input.userId },
    })
    return { replayed: false, drafts, warnings, po }
  })
  if (result.po) {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: input.poId,
      action: input.creditNoteId ? 'po_short_credit_linked' : 'po_short_credit_drafted',
      tag: 'purchase',
      level: 'INFO',
      description: input.creditNoteId
        ? `Linked a supplier credit note to closed missing units on ${result.po.reference}`
        : `Drafted the supplier credit note for closed missing units on ${result.po.reference}`,
      metadata: { reference: result.po.reference, billId: input.billId, pieceIds: input.pieceIds, creditNoteId: input.creditNoteId, draftIds: result.drafts.map((d) => d.id) },
    })
  }
  return { replayed: result.replayed, drafts: result.drafts, warnings: result.warnings }
}

/** The bill, held as closing holds it, and refused while its delete is pending. */
export async function lockBillForCredit(tx: Prisma.TransactionClient, billId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${billId} FOR UPDATE`
  try {
    await assertNoPendingDeletion(billId, tx)
  } catch (error) {
    if (error instanceof PendingDocumentDeletionError) throw new PoShortClosingRefusal(error.message)
    throw error
  }
}

export { lockOrderAndLinkedFreight, inFreshTransaction }
