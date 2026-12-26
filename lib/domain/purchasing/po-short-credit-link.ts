/**
 * SUPPLIER CREDIT NOTES A PERSON ENTERED, LINKED TO CLOSED MISSING UNITS. A piece (the billed units of one closing on one bill) has at
 * most one note; one note may cover several pieces of its bill, and then its amount is their gross sum (within 0.05).
 *
 * Every function here runs inside a transaction that already holds the order (and the bill) the way closing and undoing hold them.
 * Refusals are THROWN.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { Prisma as PrismaRuntime } from '@/app/generated/prisma/client'
import { businessDateYmd } from '@/lib/business-date'
import { recordGrirShortRefundCredit } from '@/lib/domain/accounting/grir-subledger-movement'
import { roundMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { PoShortClosingRefusal } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { shortCreditNetShares } from '@/lib/domain/purchasing/short-closing-credit'
import { resolveSupplierCreditNoteTransitBase } from '@/lib/domain/purchasing/supplier-credit-note'
import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'
import { supplierCreditCeilingForeign } from '@/lib/domain/purchasing/supplier-credit-cap'

/** How far the supplier's figure may be from the units' gross value, in the order's currency. */
export const SHORT_CREDIT_TOLERANCE = '0.05'

type Client = Pick<Prisma.TransactionClient, 'purchaseOrderLineShortClosingBill' | 'supplierCreditNote' | 'purchaseInvoice' | 'accountingSyncLog'>

const PIECE_SELECT = {
  id: true, qty: true, netForeign: true, grirBase: true, purchaseInvoiceId: true, creditNoteId: true, creditNoteByHand: true,
  creditNote: { select: { status: true } },
  closing: {
    select: {
      id: true, resolution: true, undoneAt: true, poLineId: true,
      poLine: { select: { poId: true, product: { select: { sku: true } }, po: { select: { currency: true } } } },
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

/** The piece's value as the supplier would credit it: its net grossed up as its bill's credit is. */
export function shortPieceGross(piece: ShortPieceRow): Decimal {
  const bill = piece.purchaseInvoice!
  const currency = piece.closing.poLine.po.currency
  const subtotal = toDecimal(bill.subtotalForeign)
  if (!subtotal.gt(0)) return toDecimal(0)
  return roundMoney(toDecimal(piece.netForeign).mul(toDecimal(supplierCreditCeilingForeign(bill, currency))).div(subtotal), currency)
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

export function shortCreditMismatch(amount: Decimal, pieces: readonly ShortPieceRow[]): string | null {
  const gross = pieces.reduce((sum, piece) => sum.add(shortPieceGross(piece)), toDecimal(0))
  if (amount.sub(gross).abs().lte(SHORT_CREDIT_TOLERANCE)) return null
  const qty = pieces.reduce((sum, piece) => sum.add(toDecimal(piece.qty)), toDecimal(0))
  return `The supplier credited ${amount.toFixed(2)}, but ${qty.eq(1) ? 'this 1 unit is' : `these ${qty.toNumber()} units are`} ${gross.toFixed(2)}. `
    + 'Undo the closing, then close part of the units as supplier refund and part as written off, or record this credit note for something else.'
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
 * Links a note that is already on the order to waiting pieces of its bill, in place of any draft IMS made for them. A note that is already
 * POSTED cleared Stock in Transit when it was posted, so only its GR/IR rows are written now, dated today.
 */
export async function linkExistingCreditNote(
  tx: Prisma.TransactionClient,
  input: { poId: string; creditNoteId: string; pieces: readonly ShortPieceRow[] },
): Promise<void> {
  const { pieces } = input
  await tx.$queryRaw`SELECT id FROM supplier_credit_notes WHERE id IN (${PrismaRuntime.join([input.creditNoteId])}) FOR UPDATE`
  const note = await tx.supplierCreditNote.findFirst({
    where: { id: input.creditNoteId, poId: input.poId },
    include: {
      purchaseInvoice: { select: { subtotalForeign: true, taxForeign: true } },
      shortClosingBills: { where: { closing: { undoneAt: null } }, select: { id: true } },
    },
  })
  if (!note) throw new PoShortClosingRefusal('That credit note is not on this purchase order. Reload the page.', 409)
  if (note.isReturnGenerated) throw new PoShortClosingRefusal('That credit note was drafted by a supplier return, so it cannot be used for missing units.')
  if (note.shortClosingBills.length > 0) throw new PoShortClosingRefusal('That credit note is already linked to closed units. Reload the page.', 409)
  if (pieces.length === 0 || pieces.some((p) => p.purchaseInvoiceId !== note.purchaseInvoiceId)) {
    throw new PoShortClosingRefusal('That credit note is against another bill than these units.')
  }
  const mismatch = shortCreditMismatch(toDecimal(note.amountForeign), pieces)
  if (mismatch) throw new PoShortClosingRefusal(mismatch)
  await deleteReplacedDrafts(tx, pieces)
  await pointPiecesAtNote(tx, note.id, pieces)
  if (note.status !== 'POSTED') return

  // The net the posting cleared, where IMS sent it to accounting; otherwise worked out as posting does.
  const cleared = await tx.transitSubledgerMovement.findFirst({ where: { idempotencyKey: `supplier-credit-note:${note.id}` }, select: { baseDelta: true } })
  const netBase = cleared
    ? toDecimal(cleared.baseDelta).neg().add(toDecimal(note.ppvBase ?? 0))
    : toDecimal(resolveSupplierCreditNoteTransitBase({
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
}
