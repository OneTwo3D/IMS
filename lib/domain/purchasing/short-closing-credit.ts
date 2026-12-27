/**
 * WHAT THE REST OF PURCHASING NEEDS TO KNOW ABOUT CLOSED MISSING UNITS: which credit notes and bills a live closing holds.
 * No server imports: client-safe helpers read it too.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { multiplyMoney, roundMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { supplierCreditCeilingForeign, type CreditCapBill } from '@/lib/domain/purchasing/supplier-credit-cap'
import { validateShortClosingUndoReopen } from '@/lib/domain/workflows/action-guards'

/**
 * A supplier credit note drafted for units closed as never arriving: a live closing's piece names it. Such a note is not "hand entered"
 * (it says what it is for), covers no returned units (`kept` already carries the closed units) and cannot be discarded on its own.
 */
export function isShortClosingCredit(note: { shortClosingBills: ReadonlyArray<unknown> }): boolean {
  return note.shortClosingBills.length > 0
}

/** The relation select the readers of the above use. An undone closing's pieces no longer link anything. */
export const SHORT_CLOSING_CREDIT_SELECT = { where: { closing: { undoneAt: null } }, select: { id: true, creditNoteByHand: true } } as const

/** A linked note IMS drafted itself: it goes only by undoing its closing. A linked note a person entered may be discarded. */
export function isDraftedByClosing(note: { shortClosingBills: ReadonlyArray<{ creditNoteByHand: boolean }> }): boolean {
  return note.shortClosingBills.some((piece) => !piece.creditNoteByHand)
}

/** A bill as the expected credit is worked out from it. */
export type ShortCreditBill = {
  totalForeign: DecimalInput
  subtotalForeign: DecimalInput
  lines: ReadonlyArray<CreditCapBill['lines'][number] & { poLineId: string | null }>
}

/** The VAT a bill line charges the buyer (none on reverse charge); null when the line does not store it. */
function chargedRate(line: ShortCreditBill['lines'][number]): Decimal | null {
  if (line.taxReverseCharge === true) return toDecimal(0)
  return line.taxRateValue == null ? null : toDecimal(line.taxRateValue)
}

const chargedRates = (bill: Pick<ShortCreditBill, 'lines'>) => new Set(bill.lines.flatMap((line) => chargedRate(line)?.toFixed(6) ?? []))

/** The order line's lines on the bill: their net and their gross, each line at its own charged rate. Null when a rate is not stored. */
function ownLinesAtChargedRate(bill: Pick<ShortCreditBill, 'lines'>, poLineId: string, currency: string): { net: Decimal; gross: Decimal } | null {
  const own = bill.lines.filter((line) => line.poLineId === poLineId)
  if (own.some((line) => chargedRate(line) === null)) return null
  let net = toDecimal(0)
  let gross = toDecimal(0)
  for (const line of own) {
    net = net.add(toDecimal(line.totalForeign))
    gross = gross.add(toDecimal(line.totalForeign)).add(roundMoney(multiplyMoney(line.totalForeign, chargedRate(line)!), currency))
  }
  return net.gt(0) ? { net, gross } : null
}

/**
 * The above on a bill that charges more than one VAT rate. Null when it charges one: the bill's own figures then say it (and to the cent as
 * the bill does).
 */
export function ownLineVat(bill: Pick<ShortCreditBill, 'lines'>, poLineId: string, currency: string): { net: Decimal; gross: Decimal } | null {
  return chargedRates(bill).size < 2 ? null : ownLinesAtChargedRate(bill, poLineId, currency)
}

/**
 * How much of each bill line's net the pieces are (same order as `lines`): a piece's net is shared over its order line's lines by their
 * own nets, and every other line has none.
 */
export function shortCreditLineNets(
  lines: ReadonlyArray<{ poLineId: string | null; totalForeign: DecimalInput }>,
  pieces: ReadonlyArray<{ poLineId: string; netForeign: DecimalInput }>,
): Decimal[] {
  return lines.map((line) => {
    const whole = lines.filter((other) => other.poLineId === line.poLineId).reduce((sum, other) => sum.add(toDecimal(other.totalForeign)), toDecimal(0))
    const credited = pieces.filter((piece) => piece.poLineId === line.poLineId).reduce((sum, piece) => sum.add(toDecimal(piece.netForeign)), toDecimal(0))
    return whole.gt(0) ? credited.mul(toDecimal(line.totalForeign)).div(whole) : toDecimal(0)
  })
}

/** `netForeign` of the order line on the bill with its VAT, not rounded: the line's own rate on a mixed-VAT bill, else the bill's figures. */
export function unroundedGross(bill: ShortCreditBill, poLineId: string, netForeign: DecimalInput, currency: string): Decimal {
  const own = ownLineVat(bill, poLineId, currency)
  if (own) return toDecimal(netForeign).mul(own.gross).div(own.net)
  const subtotal = toDecimal(bill.subtotalForeign)
  if (!subtotal.gt(0)) return toDecimal(0)
  return toDecimal(netForeign).mul(toDecimal(supplierCreditCeilingForeign(bill, currency))).div(subtotal)
}

/**
 * `netForeign` of an order line on a bill, with the VAT of that line, as the supplier would credit it. Zero when it rounds to nothing: then
 * there is no credit note to draft. The one rule for what is drafted, what a linked note must match and what the scanner is told.
 */
export function shortCreditGross(bill: ShortCreditBill, poLineId: string, netForeign: DecimalInput, currency: string): Decimal {
  return roundMoney(unroundedGross(bill, poLineId, netForeign, currency), currency)
}

/** What the credit note for those units would be: `amount` null when the bill's credit notes leave no room for it. `room` is what they leave. */
export function shortCreditAmount(
  bill: ShortCreditBill & { supplierCreditNotes: ReadonlyArray<{ amountForeign: DecimalInput }> },
  poLineId: string,
  netForeign: DecimalInput,
  currency: string,
): { gross: Decimal; amount: Decimal | null; room: Decimal } {
  const ceiling = toDecimal(supplierCreditCeilingForeign(bill, currency))
  const gross = shortCreditGross(bill, poLineId, netForeign, currency)
  const room = ceiling.sub(bill.supplierCreditNotes.reduce((sum, note) => sum.add(toDecimal(note.amountForeign)), toDecimal(0)))
  if (gross.gt(room.add('0.01'))) return { gross, amount: null, room }
  return { gross, amount: gross.gt(room) ? room : gross, room }
}

/** Why no credit note can be drafted for units that have a value: the bill's credit notes leave nothing, or only part of it. */
export function noRoomKind(room: Decimal): 'covered' | 'part_covered' {
  return room.gt('0.005') ? 'part_covered' : 'covered'
}

/**
 * The net, in the units of `grossAmount`, of a credit for these pieces at the VAT their own bill lines charge, never at the bill's average.
 * For a credit that is sent on the units' own tax treatment. Null when none of them stores its VAT.
 */
export function unitsNetBase(
  bill: ShortCreditBill,
  pieces: ReadonlyArray<{ poLineId: string; netForeign: DecimalInput }>,
  grossAmount: Decimal,
  currency: string,
): Decimal | null {
  const own = pieces.map((piece) => ownLinesAtChargedRate(bill, piece.poLineId, currency))
  if (own.every((figures) => figures === null)) return null
  const net = pieces.reduce((sum, piece) => sum.add(toDecimal(piece.netForeign)), toDecimal(0))
  const gross = pieces.reduce((sum, piece, index) => {
    const figures = own[index]
    return sum.add(figures ? toDecimal(piece.netForeign).mul(figures.gross).div(figures.net) : unroundedGross(bill, piece.poLineId, piece.netForeign, currency))
  }, toDecimal(0))
  return gross.gt(0) ? grossAmount.mul(net).div(gross).toDecimalPlaces(4) : null
}

/**
 * `unitsNetBase` where the bill's average rate would be wrong for the units: the bill charges more than one rate, or has a reverse-charge
 * line (whose VAT is in the bill's tax total and was never charged). Null otherwise: the average decides (`resolveSupplierCreditNoteTransitBase`).
 */
export function shortCreditNetBase(
  bill: ShortCreditBill,
  pieces: ReadonlyArray<{ poLineId: string; netForeign: DecimalInput }>,
  grossAmount: Decimal,
  currency: string,
): Decimal | null {
  if (!bill.lines.some((line) => line.taxReverseCharge === true) && chargedRates(bill).size < 2) return null
  return unitsNetBase(bill, pieces, grossAmount, currency)
}

/**
 * True when the units' own VAT cannot be told from what their bill lines store, on a bill where the average would be wrong for them
 * (`shortCreditNetBase`).
 */
export function shortCreditVatUnknown(bill: Pick<ShortCreditBill, 'lines'>, pieces: ReadonlyArray<{ poLineId: string }>): boolean {
  if (!bill.lines.some((line) => line.taxReverseCharge === true) && chargedRates(bill).size === 0) return false
  return pieces.some((piece) => bill.lines.some((line) => line.poLineId === piece.poLineId && chargedRate(line) === null))
}

const CREDIT_QUESTION_TOLERANCE = '0.05'

/** What says whether a closing can be undone, as `undoPoLineShortClosingInTx` asks it. */
export const UNDO_FACTS_SELECT = {
  seq: true,
  bills: { select: { creditNote: { select: { status: true } } } },
  poLine: {
    select: {
      shortClosings: { where: { undoneAt: null }, select: { seq: true, bills: { select: { creditNote: { select: { status: true } } } } } },
      po: { select: { status: true } },
    },
  },
} as const

/**
 * Why the undo of this closing would be refused, or null. 'status': the order's. 'posted': a credit note is posted on a piece of this closing
 * or of a later one of the line, which would have to be undone first. 'later': later closings only have to be undone first.
 */
export function shortClosingUndoBlocker(closing: {
  seq: number
  bills: ReadonlyArray<{ creditNote: { status: string } | null }>
  poLine: {
    shortClosings: ReadonlyArray<{ seq: number; bills: ReadonlyArray<{ creditNote: { status: string } | null }> }>
    po: { status: Parameters<typeof validateShortClosingUndoReopen>[0] }
  }
}): 'status' | 'posted' | 'later' | null {
  if (!validateShortClosingUndoReopen(closing.poLine.po.status).success) return 'status'
  const later = closing.poLine.shortClosings.filter((other) => other.seq > closing.seq)
  if ([closing, ...later].some((one) => one.bills.some((piece) => piece.creditNote?.status === 'POSTED'))) return 'posted'
  return later.length > 0 ? 'later' : null
}

/**
 * The question asked before a supplier credit note that is linked to nothing is recorded on an order with closed billed units whose
 * money is still open, on ANY of its bills: a refund that is waiting (no note, or a draft), or a write-off. Null when there is none.
 * Read it under the order's row lock, which closing and undoing take.
 */
export async function closedUnitsCreditQuestion(
  client: Pick<Prisma.TransactionClient, 'purchaseOrderLineShortClosingBill'>,
  input: { poId: string; amountForeign: number; currency: string },
): Promise<string | null> {
  const pieces = await client.purchaseOrderLineShortClosingBill.findMany({
    where: {
      closing: { undoneAt: null, poLine: { poId: input.poId } },
      OR: [
        // Also every written-off piece: those never have a credit note.
        { creditNoteId: null },
        { creditNote: { status: 'DRAFT' } },
      ],
    },
    select: {
      qty: true,
      netForeign: true,
      creditNoteId: true,
      creditNoteByHand: true,
      purchaseInvoice: {
        select: {
          id: true, invoiceNumber: true, totalForeign: true, subtotalForeign: true,
          lines: { select: { poLineId: true, totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
          supplierCreditNotes: { select: { amountForeign: true } },
        },
      },
      creditNote: { select: { amountForeign: true } },
      closing: {
        select: {
          ...UNDO_FACTS_SELECT, resolution: true, poLineId: true,
          poLine: { select: { ...UNDO_FACTS_SELECT.poLine.select, product: { select: { sku: true } } } },
        },
      },
    },
    orderBy: [{ closing: { seq: 'asc' } }, { id: 'asc' }],
  })
  if (pieces.length === 0) return null
  // One sentence per credit note: a note may cover units of several closings, and its amount is theirs together.
  const groups = new Map<string, typeof pieces>()
  for (const [index, piece] of pieces.entries()) {
    const key = piece.creditNoteId ?? `piece:${index}`
    groups.set(key, [...(groups.get(key) ?? []), piece])
  }
  const sentences = [...groups.values()].map((group) => {
    const piece = group[0]!
    const bill = `Bill ${piece.purchaseInvoice?.invoiceNumber ?? piece.purchaseInvoice?.id ?? '(no number)'}`
    const bySku = new Map<string, Decimal>()
    for (const one of group) bySku.set(one.closing.poLine.product.sku, (bySku.get(one.closing.poLine.product.sku) ?? toDecimal(0)).add(toDecimal(one.qty)))
    const what = [...bySku].map(([sku, units]) => `${units.toNumber()} closed ${units.eq(1) ? 'unit' : 'units'} of ${sku}`).join(' and ')
    // An undo that would be refused is not advised.
    const { status } = piece.closing.poLine.po
    const blocker = shortClosingUndoBlocker(piece.closing)
    const canUndo = blocker === null
    if (piece.closing.resolution === 'WRITTEN_OFF') {
      const byHand = 'If this credit note is for them, record it, and after posting it move its value before VAT by hand: debit Stock in Transit, credit the write-off account.'
      const advice = blocker === null
        ? 'If this credit note is for them, undo the closing, then close them as supplier refund.'
        : blocker === 'later'
          ? 'If this credit note is for them, undo the later closing of that line first, then this one, and close them as supplier refund.'
          : blocker === 'posted'
            ? `A credit note for this closing or a later one of that line is already posted, so that closing cannot be undone. ${byHand}`
            : `The order is ${status}, so that closing cannot be undone. ${byHand}`
      return `${bill} has ${what} written off as never arriving. ${advice}`
    }
    if (!piece.creditNote) {
      const invoice = piece.purchaseInvoice
      const credit = invoice ? shortCreditAmount(invoice, piece.closing.poLineId, piece.netForeign, input.currency) : null
      if (invoice && credit && credit.gross.gt(0) && credit.amount === null) {
        return noRoomKind(credit.room) === 'covered'
          ? `${bill}'s credit notes already cover the ${what}, so no credit note is drafted for them.`
          : `${bill} has ${what} with no credit note: its credit notes leave only ${input.currency} ${credit.room.toFixed(2)} of the ${input.currency} ${credit.gross.toFixed(2)} they come to.`
      }
      return `${bill} is waiting for the supplier's refund of ${what}. A credit note recorded without ticking those units is not linked to them.`
    }
    const draft = toDecimal(piece.creditNote.amountForeign)
    const same = draft.sub(input.amountForeign).abs().lte(CREDIT_QUESTION_TOLERANCE)
    if (piece.creditNoteByHand) {
      return `${bill} has a credit note of ${input.currency} ${draft.toFixed(2)} entered for ${what}, still a draft. It can be posted or discarded.`
        + (same ? ' Check that draft, and if it is this credit, post that one instead of recording another.' : ' If this credit note is that refund, do not record it here: post the draft, or discard it first.')
    }
    return `${bill} is waiting for the supplier's refund of ${what}: a draft credit note of ${input.currency} ${draft.toFixed(2)} already exists on it.`
      + (same ? ' Check that draft, and if it is this credit, post that one instead of recording another.'
        : ` If this credit note is that refund, do not record it here: post the draft${canUndo ? ', or undo the closing first' : ''}.`)
  })
  return `${[...new Set(sentences)].join(' ')} Record this one only if it is for something else.`
}

/** The credit's net in base currency shared over its pieces by their net value on the bill; the last takes what rounding leaves. */
export function shortCreditNetShares<P extends { netForeign: DecimalInput }>(pieces: ReadonlyArray<P>, netBase: DecimalInput): Array<P & { netBase: Decimal }> {
  const total = pieces.reduce((sum, piece) => sum.add(toDecimal(piece.netForeign)), toDecimal(0))
  const net = toDecimal(netBase)
  let left = net
  return pieces.map((piece, index) => {
    const share = index === pieces.length - 1
      ? left
      : total.gt(0) ? net.mul(toDecimal(piece.netForeign)).div(total).toDecimalPlaces(6) : net.div(pieces.length).toDecimalPlaces(6)
    left = left.sub(share)
    return { ...piece, netBase: share }
  })
}

/**
 * A bill that carries an order line with billed units closed as missing keeps its figures: the closing was valued from them. Null when
 * the bill is free to be edited or deleted. Read it under the order's row lock, which closing and undoing take.
 */
export async function shortClosingBillRefusal(
  client: Pick<Prisma.TransactionClient, 'purchaseOrderLineShortClosing'>,
  invoiceId: string,
): Promise<string | null> {
  const closing = await client.purchaseOrderLineShortClosing.findFirst({
    where: { undoneAt: null, billedQty: { gt: 0 }, poLine: { invoiceLines: { some: { invoiceId } } } },
    select: { poLine: { select: { product: { select: { sku: true } } } } },
  })
  return closing ? `Undo the closed missing units of ${closing.poLine.product.sku} first.` : null
}

/** The pieces of a note as posting and discarding read them. */
export const SHORT_CREDIT_PIECES = {
  where: { closing: { undoneAt: null } },
  select: {
    id: true, qty: true, netForeign: true, grirBase: true, creditNoteByHand: true,
    closing: { select: { poLineId: true, poLine: { select: { product: { select: { sku: true } } } } } },
  },
  orderBy: { id: 'asc' },
} as const

type CreditPiece = { id: string; qty: DecimalInput; closing: { poLineId: string } }

/** The units a credit for closed units clears, per order line: exactly its pieces. */
export function shortCreditAllocation(pieces: ReadonlyArray<CreditPiece>): Map<string, Decimal> {
  const out = new Map<string, Decimal>()
  for (const piece of pieces) out.set(piece.closing.poLineId, (out.get(piece.closing.poLineId) ?? toDecimal(0)).add(toDecimal(piece.qty)))
  return out
}

/** What posting compares under the locks: an undo between the two reads must refuse the post. */
export function shortPiecesFingerprint(pieces: ReadonlyArray<CreditPiece>): string {
  return JSON.stringify(pieces.map((piece) => [piece.id, toDecimal(piece.qty).toFixed(4)]).sort())
}

/** Added to the receiving refusal when the line has closed units: they are why less is outstanding. */
export function closedUnitsHint(line: { qtyClosedShort: DecimalInput } | undefined): string {
  if (!line) return ''
  const closed = toDecimal(line.qtyClosedShort)
  if (!closed.gt(0)) return ''
  return `. ${closed.toNumber()} missing ${closed.eq(1) ? 'unit' : 'units'} of this line ${closed.eq(1) ? 'was' : 'were'} closed. Undo that on the order first.`
}
