/**
 * SUPPLIER CREDIT NOTES A PERSON ENTERED, LINKED TO CLOSED MISSING UNITS. A piece (the billed units of one closing on one bill) has at
 * most one note; one note may cover several pieces of its bill, and then its amount is their gross sum (within 0.05).
 *
 * Every function here runs inside a transaction that already holds the order (and the bill) the way closing and undoing hold them.
 * Refusals are THROWN.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { Prisma as PrismaRuntime } from '@/app/generated/prisma/client'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { businessDateYmd } from '@/lib/business-date'
import { recordGrirShortRefundCredit } from '@/lib/domain/accounting/grir-subledger-movement'
import { roundMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { PoShortClosingRefusal } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { billIsFxManaged, returnCreditPpvByLine } from '@/lib/domain/purchasing/purchase-bill-fx'
import { shortClosingUndoBlocker, shortCreditAllocation, shortCreditGross, shortCreditNetBase, shortCreditNetShares, UNDO_FACTS_SELECT } from '@/lib/domain/purchasing/short-closing-credit'
import { resolveSupplierCreditNoteTransitBase } from '@/lib/domain/purchasing/supplier-credit-note'
import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'

/** How far the supplier's figure may be from the units' gross value, in the order's currency. */
export const SHORT_CREDIT_TOLERANCE = '0.05'

type Client = Pick<Prisma.TransactionClient, 'purchaseOrderLineShortClosingBill' | 'supplierCreditNote' | 'purchaseInvoice' | 'accountingSyncLog'>

const PIECE_SELECT = {
  id: true, qty: true, netForeign: true, grirBase: true, purchaseInvoiceId: true, creditNoteId: true, creditNoteByHand: true,
  creditNote: { select: { status: true } },
  closing: {
    select: {
      id: true, resolution: true, undoneAt: true, poLineId: true, seq: true, bills: UNDO_FACTS_SELECT.bills,
      poLine: { select: { poId: true, product: { select: { sku: true } }, shortClosings: UNDO_FACTS_SELECT.poLine.select.shortClosings, po: { select: { currency: true, status: true } } } },
    },
  },
  purchaseInvoice: { include: { lines: true } },
} satisfies Prisma.PurchaseOrderLineShortClosingBillSelect

export type ShortPieceRow = Prisma.PurchaseOrderLineShortClosingBillGetPayload<{ select: typeof PIECE_SELECT }>

/** A live supplier-refund piece with no note, or with only the draft IMS made for it. */
export function isWaitingPiece(piece: ShortPieceRow): boolean {
  if (piece.closing.undoneAt !== null || piece.closing.resolution !== 'SUPPLIER_REFUND' || !piece.purchaseInvoice) return false
  return piece.creditNoteId === null || (piece.creditNote?.status === 'DRAFT' && !piece.creditNoteByHand)
}

/** The piece's value as the supplier would credit it. */
export function shortPieceGross(piece: ShortPieceRow): Decimal {
  return shortCreditGross(piece.purchaseInvoice!, piece.closing.poLineId, piece.netForeign, piece.closing.poLine.po.currency)
}

/** The order's waiting pieces, oldest closing first. */
export async function readWaitingPieces(client: Client, poId: string): Promise<ShortPieceRow[]> {
  const pieces = await client.purchaseOrderLineShortClosingBill.findMany({
    where: { closing: { undoneAt: null, resolution: 'SUPPLIER_REFUND', poLine: { poId } } },
    select: PIECE_SELECT,
    orderBy: [{ closing: { seq: 'asc' } }, { purchaseInvoiceId: 'asc' }],
  })
  return pieces.filter(isWaitingPiece)
}

/** The pieces asked for, each of this order and this bill and still waiting; anything else refuses. */
export async function readLinkablePieces(client: Client, input: { poId: string; billId: string; pieceIds: readonly string[] }): Promise<ShortPieceRow[]> {
  const ids = [...new Set(input.pieceIds)]
  const pieces = await client.purchaseOrderLineShortClosingBill.findMany({ where: { id: { in: ids } }, select: PIECE_SELECT, orderBy: { id: 'asc' } })
  if (pieces.length !== ids.length || pieces.some((p) => p.closing.poLine.poId !== input.poId)) {
    throw new PoShortClosingRefusal('Those closed units are not on this purchase order. Reload the page.', 409)
  }
  for (const piece of pieces) {
    const sku = piece.closing.poLine.product.sku
    if (piece.closing.undoneAt !== null) throw new PoShortClosingRefusal(`The closing of ${sku} has been undone. Reload the page.`, 409)
    if (piece.closing.resolution !== 'SUPPLIER_REFUND') throw new PoShortClosingRefusal(`The units of ${sku} were written off, so no supplier credit belongs to them.`)
    if (piece.purchaseInvoiceId !== input.billId) throw new PoShortClosingRefusal(`The closed units of ${sku} are on another bill. A credit note covers units of its own bill only.`)
    if (!isWaitingPiece(piece)) throw new PoShortClosingRefusal(`The closed units of ${sku} already have a credit note. Reload the page.`, 409)
  }
  return pieces
}

export function shortCreditMismatch(amount: Decimal, pieces: readonly ShortPieceRow[], whileClosing = false): string | null {
  const gross = pieces.reduce((sum, piece) => sum.add(shortPieceGross(piece)), toDecimal(0))
  if (amount.sub(gross).abs().lte(SHORT_CREDIT_TOLERANCE)) return null
  const qty = pieces.reduce((sum, piece) => sum.add(toDecimal(piece.qty)), toDecimal(0))
  return `The supplier credited ${amount.toFixed(2)}, but ${qty.eq(1) ? 'this 1 unit is' : `these ${qty.toNumber()} units are`} ${gross.toFixed(2)}. `
    + (whileClosing
      ? 'Close only the units this credit covers, or choose "No, draft a new credit note".'
      : pieces.every((piece) => shortClosingUndoBlocker(piece.closing) === null)
        ? 'Undo the closing, then close part of the units as supplier refund and part as written off, or record this credit note for something else.'
        : 'Check the amount with the supplier, or record this credit note for something else.')
}

/**
 * One credit amount cannot mirror two VAT treatments, and posting would refuse it: units of different lines booked on different tax codes
 * take a note each. Reverse charge is posted line by line, so it is not refused; nor is a line that stores no code.
 */
export function assertOneCreditTreatment(pieces: readonly ShortPieceRow[]): void {
  if (new Set(pieces.map((piece) => piece.closing.poLineId)).size < 2) return
  const lines = pieces.flatMap((piece) => piece.purchaseInvoice!.lines.filter((line) => line.poLineId === piece.closing.poLineId))
  if (lines.some((line) => line.taxReverseCharge || !line.taxType?.trim())) return
  if (new Set(lines.map((line) => line.taxType!.trim().toUpperCase())).size > 1) {
    throw new PoShortClosingRefusal('These closed units are billed at different VAT rates or tax codes, so one credit note cannot cover them. Nothing was saved. Enter one credit note per VAT rate, ticking only the units at that rate.')
  }
}

/** Deletes the drafts IMS made for these pieces (the person's note takes their place). A draft already on its way to accounting refuses. */
export async function deleteReplacedDrafts(tx: Client, pieces: readonly ShortPieceRow[]): Promise<void> {
  const ids = [...new Set(pieces.flatMap((p) => (p.creditNoteId && !p.creditNoteByHand ? [p.creditNoteId] : [])))]
  if (ids.length === 0) return
  if (await tx.accountingSyncLog.count({ where: { referenceType: 'SupplierCreditNote', referenceId: { in: ids } } }) > 0) {
    throw new PoShortClosingRefusal('The draft credit note for these units has been queued to accounting, so it cannot be replaced.')
  }
  const deleted = await tx.supplierCreditNote.deleteMany({ where: { id: { in: ids }, status: 'DRAFT' } })
  if (deleted.count !== ids.length) throw new PoShortClosingRefusal('The draft credit note for these units changed while this was saved. Reload the page.', 409)
}

/** Points the pieces at a note a person entered. */
export async function pointPiecesAtNote(tx: Client, creditNoteId: string, pieces: readonly ShortPieceRow[]): Promise<void> {
  await tx.purchaseOrderLineShortClosingBill.updateMany({
    where: { id: { in: pieces.map((p) => p.id) } },
    data: { creditNoteId, creditNoteByHand: true },
  })
}

/**
 * A note posted BEFORE it was linked took its whole net out of Stock in Transit. Posted after the link, the part of it that is the bill's
 * price above the order's (per-event exchange rates only) would have gone to price variance instead. No posting is changed: the person is
 * told the amount. Null when there is none.
 */
export function postedBeforeLinkWarning(input: {
  label: string
  note: { ppvBase: DecimalInput | null; fxRateToBase: DecimalInput; fxEventRateToBase: DecimalInput | null }
  bill: { fxRateSource: string | null; fxEventRateToBase: DecimalInput | null; lines: Parameters<typeof returnCreditPpvByLine>[0]['billLines'] }
  allocation: ReadonlyMap<string, Decimal>
  currency: string
  baseCurrency: string
  /** Said while the note is only being chosen. */
  before?: boolean
}): string | null {
  if (input.note.ppvBase !== null || !billIsFxManaged(input.bill)) return null
  const foreign = [...returnCreditPpvByLine({ allocation: input.allocation, billLines: input.bill.lines, currency: input.currency }).values()]
    .reduce((sum, value) => sum.add(value), toDecimal(0))
  const amount = roundMoney(foreign.div(toDecimal(input.note.fxEventRateToBase ?? input.note.fxRateToBase)), input.baseCurrency)
  if (amount.isZero()) return null
  const value = `${amount.abs().toFixed(2)} ${input.baseCurrency}`
  const [debit, credit] = amount.gt(0) ? ['Stock in Transit', 'the purchase price variance account'] : ['the purchase price variance account', 'Stock in Transit']
  return `Credit note ${input.label} was posted before it was linked to these units, so the difference between the bill price and the order price was not split off. `
    + `${value} ${input.before ? 'will be' : 'is'} left wrong in Stock in Transit and has to be moved by hand: debit ${debit}, credit ${credit}.`
}

/**
 * Links a note that is already on the order to waiting pieces of its bill, in place of any draft IMS made for them. A note that is already
 * POSTED cleared Stock in Transit when it was posted, so only its GR/IR rows are written now, dated today.
 */
export async function linkExistingCreditNote(
  tx: Prisma.TransactionClient,
  input: { poId: string; creditNoteId: string; pieces: readonly ShortPieceRow[]; whileClosing?: boolean },
): Promise<string | null> {
  const { pieces } = input
  await tx.$queryRaw`SELECT id FROM supplier_credit_notes WHERE id IN (${PrismaRuntime.join([input.creditNoteId])}) FOR UPDATE`
  const note = await tx.supplierCreditNote.findFirst({
    where: { id: input.creditNoteId, poId: input.poId },
    include: {
      purchaseInvoice: { select: { subtotalForeign: true, taxForeign: true, totalForeign: true, lines: true } },
      shortClosingBills: { where: { closing: { undoneAt: null } }, select: { id: true } },
    },
  })
  if (!note) throw new PoShortClosingRefusal('That credit note is not on this purchase order. Reload the page.', 409)
  if (note.isReturnGenerated) throw new PoShortClosingRefusal('That credit note was drafted by a supplier return, so it cannot be used for missing units.')
  if (note.shortClosingBills.length > 0) throw new PoShortClosingRefusal('That credit note is already linked to closed units. Reload the page.', 409)
  if (pieces.length === 0 || pieces.some((p) => p.purchaseInvoiceId !== note.purchaseInvoiceId)) {
    throw new PoShortClosingRefusal('That credit note is against another bill than these units.')
  }
  const mismatch = shortCreditMismatch(toDecimal(note.amountForeign), pieces, input.whileClosing)
  if (mismatch) throw new PoShortClosingRefusal(mismatch)
  // A note already posted has nothing left to be refused at.
  if (note.status !== 'POSTED') assertOneCreditTreatment(pieces)
  await deleteReplacedDrafts(tx, pieces)
  await pointPiecesAtNote(tx, note.id, pieces)
  if (note.status !== 'POSTED') return null

  // The net the posting cleared, where IMS sent it to accounting; otherwise worked out as posting does.
  const cleared = await tx.transitSubledgerMovement.findFirst({ where: { idempotencyKey: `supplier-credit-note:${note.id}` }, select: { baseDelta: true } })
  const ownRate = cleared || !note.purchaseInvoice ? null : shortCreditNetBase(
    note.purchaseInvoice,
    pieces.map((piece) => ({ poLineId: piece.closing.poLineId, netForeign: piece.netForeign })),
    supplierCreditNoteAmountBase(note.amountForeign, note.fxEventRateToBase ?? note.fxRateToBase),
    note.currency,
  )
  const netBase = cleared
    ? toDecimal(cleared.baseDelta).neg().add(toDecimal(note.ppvBase ?? 0))
    : ownRate ?? toDecimal(resolveSupplierCreditNoteTransitBase({
      grossBase: supplierCreditNoteAmountBase(note.amountForeign, note.fxEventRateToBase ?? note.fxRateToBase).toNumber(),
      billSubtotalForeign: Number(note.purchaseInvoice?.subtotalForeign ?? 0),
      billTaxForeign: Number(note.purchaseInvoice?.taxForeign ?? 0),
    }))
  await recordGrirShortRefundCredit(tx, {
    creditNoteId: note.id, poId: input.poId, supplierId: note.supplierId, journalDate: businessDateYmd(new Date()), at: new Date(),
    pieces: shortCreditNetShares(pieces, netBase).map((piece) => ({
      pieceId: piece.id, poLineId: piece.closing.poLineId, qty: piece.qty, grirBase: piece.grirBase, netBase: piece.netBase,
    })),
  })
  return postedNoteTransitWarning(tx, note.id)
}

/** The above, read from what is stored: for the link and for a repeat of its request. */
export async function postedNoteTransitWarning(tx: Prisma.TransactionClient, creditNoteId: string): Promise<string | null> {
  const note = await tx.supplierCreditNote.findUnique({
    where: { id: creditNoteId },
    select: {
      status: true, ppvBase: true, fxRateToBase: true, fxEventRateToBase: true, currency: true, creditNoteNumber: true, reference: true,
      purchaseInvoice: { select: { fxRateSource: true, fxEventRateToBase: true, lines: { select: { poLineId: true, qtyBilled: true, totalForeign: true, stockUnitForeign: true } } } },
      shortClosingBills: { where: { closing: { undoneAt: null } }, select: { id: true, qty: true, closing: { select: { poLineId: true } } } },
    },
  })
  if (note?.status !== 'POSTED' || !note.purchaseInvoice) return null
  return postedBeforeLinkWarning({
    label: note.creditNoteNumber ?? note.reference ?? creditNoteId, note, bill: note.purchaseInvoice,
    allocation: shortCreditAllocation(note.shortClosingBills), currency: note.currency, baseCurrency: await resolveBaseCurrencyCode(tx),
  })
}
