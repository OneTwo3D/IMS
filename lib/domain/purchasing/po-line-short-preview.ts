/**
 * WHAT CLOSING SOME MISSING UNITS WOULD DO, before anyone does it. It asks the same questions as the close with the same functions, inside
 * a READ ONLY transaction, so it cannot write anything. It takes no locks: the close reads everything again under its own.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { assertNoPendingDeletion, PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import {
  derivePurchaseOrderReceiptStatus,
  loadPurchaseOrderLineLandedQty,
  requirePoLineLandedQty,
  resolvePoLineShortClosingBilledQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { CONTRIBUTING_LANDED_COST_LINK_WHERE } from '@/lib/domain/purchasing/landed-cost-service'
import {
  handEnteredCreditWarnings,
  noRoomWarning,
  PoShortClosingRefusal,
  postingOffWarning,
  readClosableLine,
  readLineBills,
  takePieces,
  unpostedBillWarning,
  type PoShortResolutionValue,
  type ShortClosingShown,
} from '@/lib/domain/purchasing/po-line-short-closing'
import { postedNoteDifferenceWarning, postedTransitDelta, SHORT_CREDIT_TOLERANCE } from '@/lib/domain/purchasing/po-short-credit-link'
import { shortCreditAmount } from '@/lib/domain/purchasing/short-closing-credit'
import { PO_SHORT_TRANSIT_NOT_MAPPED } from '@/lib/domain/purchasing/po-short-write-off-journal'
import { readPoShortWriteOffReason } from '@/lib/domain/purchasing/po-short-write-off-setup'

export type ShortClosingPreview = {
  /** Ordered units of the line still missing. */
  missing: number
  qty: number
  /** Of `qty`, the units the supplier had billed. */
  billedQty: number
  billNumbers: string[]
  /** Units of the line the supplier may still bill once these are closed (only said when none of them was billed). */
  stillToBill: number
  /** Supplier refund: the draft credit notes that would be made. */
  drafts: Array<{ billId: string; billNumber: string; amountForeign: number; currency: string }>
  /** Written off: the value of the posted bills' units in Stock in Transit, the account, and whether a journal would move it. */
  writeOff: { amountBase: number; accountCode: string; posts: boolean } | null
  /** Closing these makes the order Received. */
  receivesOrder: boolean
  /** Sent back with the confirmation. */
  shown: ShortClosingShown
  warnings: string[]
  /** Supplier refund: per bill, the unlinked credit notes already on the order that may be for these units, and what the units come to. */
  linkable: Array<{ billId: string; billNumber: string; gross: number; notes: Array<{ id: string; label: string; amount: number; posted: boolean; warning: string | null }> }>
  trackingNumber: string | null
  /** The order carries freight or other costs, which stay on the units that arrived. */
  hasFreight: boolean
}

export async function previewPoLineShortClosing(input: {
  poLineId: string
  /** Null: everything that is missing. */
  qty: number | null
  resolution: PoShortResolutionValue
  /** The connected accounting system's Goods in Transit account, to refuse a write-off account equal to it. */
  transitAccount: string | null
  /** Whether a stock adjustment journal would be queued for the connected accounting system now. */
  journalPosts: boolean
  /** Posting is on, but a producer hold keeps the journal back. */
  journalHeld?: boolean
  /** Whether this person may link a credit note: without that none is offered. */
  canLink: boolean
}): Promise<ShortClosingPreview> {
  const qtyWanted = input.qty === null ? null : toDecimal(input.qty)
  if (qtyWanted && (!qtyWanted.gt(0) || !qtyWanted.eq(roundQuantity(qtyWanted, 4)))) {
    throw new PoShortClosingRefusal('Enter a quantity above zero, with at most 4 decimal places.')
  }
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    return readPreview(tx, input, qtyWanted)
  }, { maxWait: 5_000, timeout: 20_000 })
}

async function readPreview(
  tx: Prisma.TransactionClient,
  input: Parameters<typeof previewPoLineShortClosing>[0],
  qtyWanted: ReturnType<typeof toDecimal> | null,
): Promise<ShortClosingPreview> {
  const probe = await tx.purchaseOrderLine.findUnique({ where: { id: input.poLineId }, select: { poId: true } })
  if (!probe) throw new PoShortClosingRefusal('Purchase order line not found.', 404)

  const baseCurrency = await resolveBaseCurrencyCode(tx)
  let accountCode: string | null = null
  let reasonId: string | null = null
  if (input.resolution === 'WRITTEN_OFF') {
    const reason = await readPoShortWriteOffReason(tx, input.transitAccount)
    if (!reason.ok) throw new PoShortClosingRefusal(reason.message)
    accountCode = reason.accountCode
    reasonId = reason.reasonId
  }

  const { po, line, offered, qty } = await readClosableLine(tx, { poId: probe.poId, poLineId: input.poLineId, qty: qtyWanted })
  const billRows = await tx.purchaseInvoice.findMany({ where: { poId: po.id, lines: { some: { poLineId: line.id } } }, select: { id: true } })
  for (const { id } of billRows) {
    try {
      await assertNoPendingDeletion(id, tx)
    } catch (error) {
      if (error instanceof PendingDocumentDeletionError) throw new PoShortClosingRefusal(error.message)
      throw error
    }
  }
  const bills = await readLineBills(tx, billRows.map((b) => b.id))
  const billed = bills.flatMap((b) => b.lines).filter((l) => l.poLineId === line.id).reduce((sum, l) => sum.add(toDecimal(l.qtyBilled)), toDecimal(0))
  const billedQty = roundQuantity(resolvePoLineShortClosingBilledQty({
    billed, qty: line.qty, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, closingQty: qty,
  }), 4)
  const pieces = await takePieces(tx, { po, poLineId: line.id, bills, billedQty })
  const label = (bill: { id: string; invoiceNumber: string | null }) => bill.invoiceNumber ?? bill.id

  const warnings: string[] = []
  const drafts: ShortClosingPreview['drafts'] = []
  const shownDrafts: ShortClosingShown['drafts'] = []
  if (input.resolution === 'SUPPLIER_REFUND' && pieces.length > 0) {
    const credits = await tx.supplierCreditNote.findMany({
      where: { purchaseInvoiceId: { in: pieces.map((p) => p.bill.id) } },
      select: { purchaseInvoiceId: true, amountForeign: true },
    })
    for (const piece of pieces) {
      const credit = shortCreditAmount(
        { ...piece.bill, supplierCreditNotes: credits.filter((c) => c.purchaseInvoiceId === piece.bill.id) },
        line.id, piece.netForeign, po.currency,
      )
      const { gross, amount } = credit
      if (!gross.gt(0)) continue
      if (amount === null) warnings.push(noRoomWarning(label(piece.bill), credit, po.currency, true))
      else {
        drafts.push({ billId: piece.bill.id, billNumber: label(piece.bill), amountForeign: amount.toNumber(), currency: po.currency })
        shownDrafts.push({ purchaseInvoiceId: piece.bill.id, amountForeign: amount.toNumber() })
      }
    }
  }
  const linkable: ShortClosingPreview['linkable'] = []
  if (input.canLink && input.resolution === 'SUPPLIER_REFUND' && pieces.length > 0) {
    const notes = await tx.supplierCreditNote.findMany({
      where: { poId: po.id, isReturnGenerated: false, purchaseInvoiceId: { in: pieces.map((p) => p.bill.id) }, shortClosingBills: { none: { closing: { undoneAt: null } } } },
      select: { id: true, purchaseInvoiceId: true, creditNoteNumber: true, reference: true, amountForeign: true, status: true, ppvBase: true, fxRateToBase: true, fxEventRateToBase: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    for (const piece of [...pieces].reverse()) {
      const own = notes.filter((note) => note.purchaseInvoiceId === piece.bill.id)
      if (own.length === 0) continue
      const gross = shortCreditAmount({ ...piece.bill, supplierCreditNotes: [] }, line.id, piece.netForeign, po.currency).gross
      const offeredNotes: ShortClosingPreview['linkable'][number]['notes'] = []
      for (const note of own) {
        const name = note.creditNoteNumber ?? note.reference ?? 'Credit note'
        offeredNotes.push({
          id: note.id, label: name, amount: Number(note.amountForeign), posted: note.status === 'POSTED',
          // A note of another amount cannot be linked, so there is nothing to measure.
          warning: note.status === 'POSTED' && toDecimal(note.amountForeign).sub(gross).abs().lte(SHORT_CREDIT_TOLERANCE)
            ? postedNoteDifferenceWarning({
              label: name, note, bill: piece.bill, pieces: [{ poLineId: line.id, netForeign: piece.netForeign, qty: piece.qty }],
              cleared: await postedTransitDelta(tx, note.id), currency: po.currency, baseCurrency,
            })
            : null,
        })
      }
      linkable.push({ billId: piece.bill.id, billNumber: label(piece.bill), gross: gross.toNumber(), notes: offeredNotes })
    }
  }

  if (billedQty.gt(0)) {
    const offered = new Map(linkable.flatMap((bill) => bill.notes.map((note) => [note.id, toDecimal(note.amount).sub(bill.gross).abs().lte(SHORT_CREDIT_TOLERANCE)] as const)))
    warnings.push(...await handEnteredCreditWarnings(tx, po, true, offered))
  }

  const inTransit = pieces.filter((p) => p.inTransit).reduce((sum, p) => sum.add(p.transitBase), toDecimal(0))
  const notPosted = input.resolution === 'WRITTEN_OFF' ? pieces.filter((p) => !p.inTransit) : []
  for (const piece of notPosted) {
    warnings.push(unpostedBillWarning(label(piece.bill), piece.transitBase, baseCurrency, true))
  }

  // Said as the close will do it: it writes no journal with posting off, and refuses with no Stock in Transit account.
  let writeOff: ShortClosingPreview['writeOff'] = null
  if (accountCode) {
    const amount = roundQuantity(inTransit, 2)
    const posts = amount.gt(0) && input.journalPosts
    if (posts && !input.transitAccount) throw new PoShortClosingRefusal(PO_SHORT_TRANSIT_NOT_MAPPED)
    if (amount.gt(0) && !posts) warnings.push(postingOffWarning(inTransit, baseCurrency, true, input.journalHeld))
    writeOff = { amountBase: amount.toNumber(), accountCode, posts }
  }

  const landed = await loadPurchaseOrderLineLandedQty(tx, po.lines)
  const receivesOrder = derivePurchaseOrderReceiptStatus(po.lines.map((l) => ({
    ...l,
    ...(l.id === line.id ? { qtyClosedShort: toDecimal(l.qtyClosedShort).add(qty), qtyClosedBilled: toDecimal(l.qtyClosedBilled).add(billedQty) } : {}),
    landed: requirePoLineLandedQty(landed, l.id),
  }))) === 'RECEIVED'

  const order = await tx.purchaseOrder.findUniqueOrThrow({
    where: { id: po.id },
    select: {
      trackingNumber: true,
      freightCostLines: { select: { amountBase: true } },
      landedCostLinks: { where: CONTRIBUTING_LANDED_COST_LINK_WHERE, select: { freightPO: { select: { freightCostLines: { select: { amountBase: true } } } } } },
    },
  })
  const hasFreight = [...order.freightCostLines, ...order.landedCostLinks.flatMap((l) => l.freightPO.freightCostLines)]
    .some((c) => !toDecimal(c.amountBase).isZero())

  return {
    missing: offered.toNumber(),
    qty: qty.toNumber(),
    billedQty: billedQty.toNumber(),
    billNumbers: pieces.map((p) => label(p.bill)).reverse(),
    stillToBill: Math.max(0, roundQuantity(toDecimal(line.qty).sub(line.qtyClosedShort).add(line.qtyClosedBilled).sub(qty).sub(billed), 4).toNumber()),
    drafts,
    writeOff,
    receivesOrder,
    shown: {
      billedQty: billedQty.toNumber(),
      bills: pieces.map((p) => ({ purchaseInvoiceId: p.bill.id, qty: roundQuantity(p.qty, 4).toNumber() })),
      drafts: shownDrafts,
      writeOff: writeOff && reasonId ? { reasonId, ...writeOff } : null,
      receivesOrder,
    },
    warnings,
    linkable,
    trackingNumber: order.trackingNumber,
    hasFreight,
  }
}
