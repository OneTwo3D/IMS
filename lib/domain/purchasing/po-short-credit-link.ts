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
import { shortClosingUndoBlocker, shortCreditAllocation, shortCreditGross, shortCreditNetBase, shortCreditNetShares, shortCreditVatUnknown, UNDO_FACTS_SELECT, type ShortCreditBill } from '@/lib/domain/purchasing/short-closing-credit'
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

/** A penny in base currency is what splitting a credit line by line can leave: not a difference. */
const DIFFERENCE_ROUNDING = '0.01'

const isNoDifference = (value: Decimal) => value.abs().lte(DIFFERENCE_ROUNDING)

/** One VAT treatment on every line of the bill, as the bill stores it: posting then splits a credit the same way with or without the units. */
function billHasOneTreatment(lines: ReadonlyArray<ShortCreditBill['lines'][number] & { taxType?: string | null }>): boolean {
  return new Set(lines.map((line) => `${line.taxReverseCharge === true}|${line.taxRateValue == null ? '' : toDecimal(line.taxRateValue).toFixed(6)}|${line.taxType?.trim().toUpperCase() ?? ''}`)).size < 2
}

/**
 * A note posted BEFORE it was linked was worked out without the units. Measured from its own posted record (the sub-ledger row written with
 * its journal, at its own rate) against what linking it first would have posted, in two parts: the VAT (its net against the units' net at
 * their own VAT) and the price (the bill's price above the order's, not split off: per-event rates only). The two can cancel on Stock in
 * Transit, so each is judged by itself. No posting is changed: the person is told what to correct. Null when neither part is out.
 */
export function postedNoteDifferenceWarning(input: {
  label: string
  note: { amountForeign: DecimalInput; ppvBase: DecimalInput | null; fxRateToBase: DecimalInput; fxEventRateToBase: DecimalInput | null }
  bill: ShortCreditBill & { fxRateSource: string | null; fxEventRateToBase: DecimalInput | null; taxForeign: DecimalInput; lines: Parameters<typeof returnCreditPpvByLine>[0]['billLines'] }
  pieces: ReadonlyArray<{ poLineId: string; netForeign: DecimalInput; qty: DecimalInput }>
  /** The sub-ledger's figure for the note's posting; null when IMS has none. */
  cleared: DecimalInput | null
  currency: string
  baseCurrency: string
}): string | null {
  const { note, bill, pieces, currency, baseCurrency } = input
  const head = `Credit note ${input.label} was posted before it was linked to these units`
  const money = (value: Decimal) => `${value.abs().toFixed(2)} ${baseCurrency}`
  const rate = toDecimal(note.fxEventRateToBase ?? note.fxRateToBase)
  const amount = toDecimal(note.amountForeign)
  const priceForeign = billIsFxManaged(bill)
    ? [...returnCreditPpvByLine({ allocation: unitAllocation(pieces), billLines: bill.lines, currency }).values()].reduce((sum, value) => sum.add(value), toDecimal(0))
    : toDecimal(0)
  const price = roundMoney(priceForeign.div(rate), baseCurrency)
  // With no posting to measure, a note the order of linking cannot change has nothing to be said about it.
  if (input.cleared === null && price.isZero() && billHasOneTreatment(bill.lines)) return null
  const unknownVat = () => (input.cleared === null
    ? `${head}, and IMS has no record of sending it to the accounting system. The bill does not record the VAT of their line, so IMS cannot work out the note's net and VAT. `
      + 'Look for it in the accounting system and enter it there if it is missing, with the VAT the bill has for these units.'
    : `${head}, and the bill does not record the VAT of their line, so IMS cannot work out what the note should have posted. `
      + 'Open that credit note in the accounting system and check its net and VAT against the bill.')
  if (shortCreditVatUnknown(bill, pieces)) return unknownVat()

  /** The units' net within `gross`, in the units of `gross`. */
  const netOf = (gross: Decimal) => shortCreditNetBase(bill, pieces, gross, currency) ?? toDecimal(resolveSupplierCreditNoteTransitBase({
    grossBase: gross.toNumber(), billSubtotalForeign: Number(bill.subtotalForeign), billTaxForeign: Number(bill.taxForeign),
  }))
  const unitsNet = netOf(supplierCreditNoteAmountBase(amount, rate))
  const dueNetForeign = roundMoney(netOf(amount), currency)
  const lines = (net: Decimal) => `net ${net.toFixed(2)} ${currency} and VAT ${amount.sub(net).toFixed(2)} ${currency}`

  if (input.cleared === null) {
    const due = roundMoney(unitsNet.sub(priceForeign.div(rate)), baseCurrency)
    return `${head}, and IMS has no record of sending it to the accounting system. Look for it there and enter it if it is missing. `
      + `For these units, on the VAT codes they have on their bill, it should have ${lines(dueNetForeign)}, taking ${money(due)} out of Stock in Transit`
      + `${price.isZero() ? '' : ` and putting the price difference of ${money(price)} on the purchase price variance account`}.`
  }

  const taken = toDecimal(input.cleared).neg()
  // The posted record holds the transit part; with the price-variance part (if the posting split one off) it is the note's posted net.
  const postedNet = taken.add(toDecimal(note.ppvBase ?? 0))
  const difference = roundMoney(taken.sub(unitsNet.sub(priceForeign.div(rate))), baseCurrency)
  const vatPart = roundMoney(postedNet.sub(unitsNet), baseCurrency)
  const pricePart = difference.sub(vatPart)
  if (isNoDifference(vatPart) && isNoDifference(pricePart)) return null
  // A bill that stores no VAT at all was averaged here; where the posting differs from that average, IMS cannot say which of the two is right.
  if (!isNoDifference(vatPart) && pieces.some((piece) => bill.lines.some((line) => line.poLineId === piece.poLineId && line.taxRateValue == null && line.taxReverseCharge !== true))) return unknownVat()

  const transit = isNoDifference(difference)
    ? 'Stock in Transit is right, but the VAT on the note is not.'
    : `${money(difference)} too ${difference.gt(0) ? 'much' : 'little'} was taken out of Stock in Transit.`
  const vatStep = isNoDifference(vatPart) ? '' : ` Open that credit note in the accounting system and correct its lines (same total, the VAT codes these units have on their bill): ${lines(dueNetForeign)}, not ${lines(roundMoney(postedNet.mul(rate), currency))}; remove its allocation to the bill first if the accounting system asks for it.`
  const [debit, credit] = pricePart.gt(0) ? ['Stock in Transit', 'the purchase price variance account'] : ['the purchase price variance account', 'Stock in Transit']
  const priceStep = isNoDifference(pricePart) ? '' : ` The difference between the bill price and the order price was not split off: if the accounting system has no journal for it yet, debit ${debit} ${money(pricePart)}, credit ${credit}.`
  return `${head}. ${transit}${vatStep}${priceStep}`
}

function unitAllocation(pieces: ReadonlyArray<{ poLineId: string; qty: DecimalInput }>): Map<string, Decimal> {
  return shortCreditAllocation(pieces.map((piece) => ({ id: '', qty: piece.qty, closing: { poLineId: piece.poLineId } })))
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
  const cleared = await postedTransitDelta(tx, note.id)
  const ownRate = cleared || !note.purchaseInvoice ? null : shortCreditNetBase(
    note.purchaseInvoice,
    pieces.map((piece) => ({ poLineId: piece.closing.poLineId, netForeign: piece.netForeign })),
    supplierCreditNoteAmountBase(note.amountForeign, note.fxEventRateToBase ?? note.fxRateToBase),
    note.currency,
  )
  const netBase = cleared
    ? toDecimal(cleared).neg().add(toDecimal(note.ppvBase ?? 0))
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

/**
 * The above, read from what is stored: for the link and for a repeat of its request. `linkedAt` (a repeat): a note posted after that was
 * linked first, and was posted for these units.
 */
export async function postedNoteTransitWarning(tx: Prisma.TransactionClient, creditNoteId: string, linkedAt?: Date): Promise<string | null> {
  const note = await tx.supplierCreditNote.findUnique({
    where: { id: creditNoteId },
    select: {
      status: true, postedAt: true, amountForeign: true, ppvBase: true, fxRateToBase: true, fxEventRateToBase: true, currency: true, creditNoteNumber: true, reference: true,
      purchaseInvoice: { include: { lines: true } },
      shortClosingBills: { where: { closing: { undoneAt: null } }, select: { qty: true, netForeign: true, closing: { select: { poLineId: true } } } },
    },
  })
  if (note?.status !== 'POSTED' || !note.purchaseInvoice || note.shortClosingBills.length === 0) return null
  if (linkedAt && note.postedAt && note.postedAt > linkedAt) return null
  return postedNoteDifferenceWarning({
    label: note.creditNoteNumber ?? note.reference ?? creditNoteId, note, bill: note.purchaseInvoice,
    pieces: note.shortClosingBills.map((piece) => ({ poLineId: piece.closing.poLineId, qty: piece.qty, netForeign: piece.netForeign })),
    cleared: await postedTransitDelta(tx, creditNoteId), currency: note.currency, baseCurrency: await resolveBaseCurrencyCode(tx),
  })
}

/** The Stock in Transit movement recorded with the note's posting; null when none was. */
export async function postedTransitDelta(tx: Pick<Prisma.TransactionClient, 'transitSubledgerMovement'>, creditNoteId: string): Promise<Prisma.Decimal | null> {
  const row = await tx.transitSubledgerMovement.findFirst({ where: { idempotencyKey: `supplier-credit-note:${creditNoteId}` }, select: { baseDelta: true } })
  return row?.baseDelta ?? null
}
