'use server'

/**
 * The order page's actions for closing missing units of a purchase order line. The service in
 * lib/domain/purchasing/po-line-short-closing.ts checks no permission, so each action here does.
 *
 * Linking or drafting a supplier credit note asks for `purchasing.invoice`, as the other credit note actions do.
 *
 * `requirePermission`, not `requireFreshPermission`: closing the whole order short, cancelling it and recording or discarding a supplier
 * credit note ask for the permission alone, and closing some of its units moves no more than those do.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { accountingPostingVerdictForChart, readStockReceiptAccountsTx } from '@/lib/accounting'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { isAuthorizationDenial } from '@/lib/auth/session-gates'
import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { chartOrThrow, tryReadLandedCostChartBeforeTx, type LandedCostChartRead } from '@/lib/domain/purchasing/landed-cost-service'
import {
  closePoLineShort,
  linkOrDraftShortCredit,
  LinkedFreightChangedError,
  PoShortClosingRefusal,
  undoPoLineShortClosing,
  type PoShortResolutionValue,
  type ShortClosingShown,
} from '@/lib/domain/purchasing/po-line-short-closing'
import { readWaitingPieces, shortPieceGross } from '@/lib/domain/purchasing/po-short-credit-link'
import { previewPoLineShortClosing, type ShortClosingPreview } from '@/lib/domain/purchasing/po-line-short-preview'
import { PoShortJournalRefused } from '@/lib/domain/purchasing/po-short-write-off-journal'
import { noRoomKind, shortCreditAmount } from '@/lib/domain/purchasing/short-closing-credit'
import { xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { businessDateYmd } from '@/lib/business-date'
import {
  PO_SHORT_WRITE_OFF_IS_TRANSIT,
  PO_SHORT_WRITE_OFF_REASON_KEY,
  readPoShortWriteOffReason,
  validatePoShortWriteOffReason,
} from '@/lib/domain/purchasing/po-short-write-off-setup'
import { validateShortClosingUndoReopen } from '@/lib/domain/workflows/action-guards'

type Failure = { success: false; error: string }

const NOT_CONFIRMED = 'It could not be confirmed that this was saved. Try again here: the same request is never applied twice.'

/** A refusal in its own words. Anything else may or may not have been saved, and says so. */
function failure(error: unknown): Failure {
  if (
    error instanceof PoShortClosingRefusal || error instanceof PoShortJournalRefused || error instanceof RequestIdClaimedError
    || error instanceof LinkedFreightChangedError || isAuthorizationDenial(error)
  ) {
    return { success: false, error: error.message ?? 'You do not have permission to do this.' }
  }
  console.error(error)
  return { success: false, error: NOT_CONFIRMED }
}

async function transitAccountOf(chart: LandedCostChartRead): Promise<string | null> {
  const connector = chartOrThrow(chart).connector
  return (connector ? (await readStockReceiptAccountsTx(db, connector)).transitAccount : null) ?? null
}

/** The request as a browser (or anything else) sent it, checked before anything is read from it. Null when it is usable. */
function unusable(input: { qty: number | null; resolution: PoShortResolutionValue; expectedMissing?: number }, confirming: boolean): string | null {
  const nothing = (what: string) => `${what}, so nothing was saved. Reload the page and try again.`
  if (input.qty !== null && !Number.isFinite(input.qty)) return nothing('The quantity is not a number')
  if (input.resolution !== 'SUPPLIER_REFUND' && input.resolution !== 'WRITTEN_OFF') return nothing('What happens to the units was not chosen')
  if (confirming && (input.qty === null || !Number.isFinite(input.expectedMissing))) return nothing('The number of missing units you were shown did not arrive')
  return null
}

const ID = z.string().min(1).max(100)
/** What the preview said, as the confirmation must send it back. */
const SHOWN = z.object({
  billedQty: z.number(),
  bills: z.array(z.object({ purchaseInvoiceId: ID, qty: z.number() })),
  drafts: z.array(z.object({ purchaseInvoiceId: ID, amountForeign: z.number() })),
  writeOff: z.object({ reasonId: ID, accountCode: z.string(), amountBase: z.number(), posts: z.boolean() }).nullable(),
  receivesOrder: z.boolean(),
})
const LINK_NOTE_IDS = z.array(ID).max(100).optional()
const LINK_OR_DRAFT = z.object({ requestId: ID, poId: ID, billId: ID, pieceIds: z.array(ID).min(1).max(500), creditNoteId: ID.nullable() })
const INCOMPLETE = 'The request did not arrive complete, so nothing was saved. Reload the page and try again.'

function revalidateOrder(poId: string) {
  revalidatePath('/purchase-orders')
  revalidatePath(`/purchase-orders/${poId}`)
}

export async function previewPoShortClosing(input: {
  poLineId: string
  qty: number | null
  resolution: PoShortResolutionValue
}): Promise<{ success: true; preview: ShortClosingPreview } | Failure> {
  try {
    const session = await requirePermission('purchasing.create')
    const bad = unusable(input, false)
    if (bad) return { success: false, error: bad }
    const chart = await tryReadLandedCostChartBeforeTx()
    const transitAccount = await transitAccountOf(chart)
    const connector = chartOrThrow(chart).connector
    // As the close finds it: the type posts, and no producer hold keeps a journal of today back.
    const postingOn = connector ? (await accountingPostingVerdictForChart(connector, 'INVENTORY_ADJUSTMENT')).verdict === 'post' : false
    const journalHeld = connector !== null && postingOn
      && xeroProducerSeamVerdict({ connector, type: 'INVENTORY_ADJUSTMENT', payload: { date: businessDateYmd(new Date()) } }).kind === 'shadow'
    const journalPosts = postingOn && !journalHeld
    return { success: true, preview: await previewPoLineShortClosing({ ...input, transitAccount, journalPosts, journalHeld, canLink: hasPermission(session.user.role, 'purchasing.invoice') }) }
  } catch (error) {
    return failure(error)
  }
}

export async function closePoShortUnits(input: {
  requestId: string
  poLineId: string
  qty: number
  expectedMissing: number
  resolution: PoShortResolutionValue
  note?: string | null
  /** The preview's `shown`: the close is refused if it would now do something else. */
  shown: ShortClosingShown
  linkCreditNoteIds?: string[]
}): Promise<{ success: true; notice: string; warnings: string[] } | Failure> {
  try {
    const session = await requirePermission('purchasing.create')
    const bad = unusable(input, true)
      ?? (SHOWN.safeParse(input.shown).success ? null : 'What you were shown did not arrive, so nothing was saved. Reload the page and try again.')
    if (bad) return { success: false, error: bad }
    const links = LINK_NOTE_IDS.safeParse(input.linkCreditNoteIds)
    if (!links.success) return { success: false, error: INCOMPLETE }
    // Linking a supplier credit note is invoicing work, as recording, posting and discarding one are.
    if (links.data?.length) await requirePermission('purchasing.invoice')
    const result = await closePoLineShort({
      requestId: input.requestId,
      poLineId: input.poLineId,
      qty: input.qty,
      expectedMissing: input.expectedMissing,
      shown: input.shown,
      resolution: input.resolution,
      note: input.note,
      linkCreditNoteIds: links.data,
      source: 'PAGE',
      userId: session.user.id,
      chart: await tryReadLandedCostChartBeforeTx(),
    })
    revalidateOrder(result.poId)
    const done = `Closed ${result.qty} missing ${result.qty === 1 ? 'unit' : 'units'} of ${result.sku}.`
    if (result.undone) return { success: true, notice: `${done} This had been saved earlier and has since been undone, so these units are waited for again.`, warnings: [] }
    return {
      success: true,
      notice: result.replayed ? `${done} This had already been saved.` : done,
      warnings: result.warnings,
    }
  } catch (error) {
    return failure(error)
  }
}

export async function undoPoShortClosing(input: {
  requestId: string
  closingId: string
}): Promise<{ success: true; notice: string; warnings: string[] } | Failure> {
  try {
    const session = await requirePermission('purchasing.create')
    const result = await undoPoLineShortClosing({
      requestId: input.requestId,
      closingId: input.closingId,
      userId: session.user.id,
      chart: await tryReadLandedCostChartBeforeTx(),
    })
    revalidateOrder(result.poId)
    return { success: true, notice: `The order waits for ${result.qty} ${result.sku} again.`, warnings: result.warnings }
  } catch (error) {
    return failure(error)
  }
}

/** For closed units waiting with no note of their own: link a credit note a person entered, or draft IMS's. */
export async function linkOrDraftPoShortCredit(input: {
  requestId: string
  poId: string
  billId: string
  pieceIds: string[]
  creditNoteId: string | null
}): Promise<{ success: true; notice: string; warnings: string[] } | Failure> {
  try {
    const session = await requirePermission('purchasing.invoice')
    const parsed = LINK_OR_DRAFT.safeParse(input)
    if (!parsed.success) return { success: false, error: INCOMPLETE }
    const result = await linkOrDraftShortCredit({ ...parsed.data, userId: session.user.id })
    revalidateOrder(parsed.data.poId)
    const done = parsed.data.creditNoteId ? 'The credit note is linked to the closed units.' : 'A draft credit note is created for the closed units.'
    return { success: true, notice: result.replayed ? `${done} This had already been saved.` : done, warnings: result.warnings }
  } catch (error) {
    return failure(error)
  }
}

export type PoShortClosingRow = {
  id: string
  poLineId: string
  qty: number
  billedQty: number
  resolution: PoShortResolutionValue
  /** Of the credit notes drafted for it: none, at least one still a draft, or all posted. */
  credit: 'none' | 'draft' | 'posted'
  canUndo: boolean
  /** Draft credit notes of this closing. */
  draftCredits: number
  /** A note a person entered is linked to some of the units. */
  noteByHand: boolean
  /** Products of other closings that share a note entered for this one: undoing this one unlinks them too. */
  sharedWith: string[]
  /** Some billed units have no credit note and one is still expected. */
  waitingForNote: boolean
  /** Bills whose billed units have no credit note and none can be drafted, and why. */
  notDrafted: Array<{ billNumber: string; why: 'covered' | 'part_covered' | 'no_value' }>
}

/** Closed units a supplier credit note can still be entered for. */
export type PoShortWaitingPiece = { id: string; closingId: string; billId: string; billNumber: string; sku: string; qty: number; gross: number; hasDraft: boolean }

/** A credit note on the order that is linked to nothing and could be for closed units. */
export type PoShortLinkableNote = { id: string; billId: string; label: string; amount: number; status: 'DRAFT' | 'POSTED' }

export type PoShortClosingView = {
  /** Live closings only, oldest first. */
  closings: PoShortClosingRow[]
  /** Both empty for a role that may not see purchase money. */
  waiting: PoShortWaitingPiece[]
  notes: PoShortLinkableNote[]
  /** Null when units can be written off; otherwise why they cannot. */
  writeOffProblem: string | null
  /** The reason itself is what is missing or unusable, so Settings is where to fix it. */
  writeOffReasonMissing: boolean
}

async function readLinkableNotes(poId: string): Promise<PoShortLinkableNote[]> {
  const notes = await db.supplierCreditNote.findMany({
    where: { poId, isReturnGenerated: false, purchaseInvoiceId: { not: null }, shortClosingBills: { none: { closing: { undoneAt: null } } } },
    select: { id: true, purchaseInvoiceId: true, creditNoteNumber: true, reference: true, amountForeign: true, status: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  return notes.map((note) => ({
    id: note.id, billId: note.purchaseInvoiceId!, label: note.creditNoteNumber ?? note.reference ?? 'Credit note',
    amount: Number(note.amountForeign), status: note.status,
  }))
}

/** The billed units with no credit note: those one can still be expected for, and those none can be drafted for, with the reason. */
function uncredited(
  closing: {
    resolution: PoShortResolutionValue
    poLineId: string
    bills: ReadonlyArray<{
      netForeign: Prisma.Decimal
      creditNote: unknown
      purchaseInvoice: (Parameters<typeof shortCreditAmount>[0] & { id: string; invoiceNumber: string | null }) | null
    }>
  },
  currency: string,
): Pick<PoShortClosingRow, 'waitingForNote' | 'notDrafted'> {
  const notDrafted: PoShortClosingRow['notDrafted'] = []
  let waitingForNote = false
  if (closing.resolution === 'SUPPLIER_REFUND') {
    for (const piece of closing.bills) {
      if (piece.creditNote) continue
      const bill = piece.purchaseInvoice
      const draft = bill ? shortCreditAmount(bill, closing.poLineId, piece.netForeign, currency) : null
      const why = draft && !draft.gross.gt(0) ? 'no_value' : draft && draft.amount === null ? noRoomKind(draft.room) : null
      if (why) notDrafted.push({ billNumber: bill!.invoiceNumber ?? bill!.id, why })
      else waitingForNote = true
    }
  }
  return { waitingForNote, notDrafted }
}

export async function getPoShortClosingView(poId: string): Promise<PoShortClosingView> {
  const session = await requirePermission('purchasing')
  const money = hasPermission(session.user.role, 'inventory.prices')
  const [waiting, notes] = money ? await Promise.all([readWaitingPieces(db, poId), readLinkableNotes(poId)]) : [[], []]
  const [order, closings, writeOff] = await Promise.all([
    db.purchaseOrder.findUnique({ where: { id: poId }, select: { status: true, currency: true } }),
    db.purchaseOrderLineShortClosing.findMany({
      where: { poLine: { poId }, undoneAt: null },
      select: {
        id: true, poLineId: true, qty: true, billedQty: true, resolution: true,
        poLine: { select: { product: { select: { sku: true } } } },
        bills: { select: { netForeign: true, creditNoteByHand: true, creditNoteId: true, purchaseInvoice: { include: { lines: true, supplierCreditNotes: { select: { amountForeign: true } } } }, creditNote: { select: { status: true } } } },
      },
      orderBy: { seq: 'asc' },
    }),
    tryReadLandedCostChartBeforeTx().then(transitAccountOf).then((account) => readPoShortWriteOffReason(db, account)).catch((error) => {
      console.error(error)
      return { ok: false as const, unread: true, message: 'The accounting settings could not be read, so units cannot be written off just now.' }
    }),
  ])
  const reopens = order ? validateShortClosingUndoReopen(order.status).success : false
  const latest = new Map(closings.map((closing) => [closing.poLineId, closing.id]))
  return {
    waiting: waiting.map((piece) => ({
      id: piece.id,
      closingId: piece.closing.id,
      billId: piece.purchaseInvoiceId!,
      billNumber: piece.purchaseInvoice!.invoiceNumber ?? piece.purchaseInvoiceId!,
      sku: piece.closing.poLine.product.sku,
      qty: Number(piece.qty),
      gross: shortPieceGross(piece).toNumber(),
      hasDraft: piece.creditNoteId !== null,
    })),
    notes,
    writeOffProblem: writeOff.ok ? null : writeOff.message,
    writeOffReasonMissing: !writeOff.ok && !('unread' in writeOff) && writeOff.message !== PO_SHORT_WRITE_OFF_IS_TRANSIT,
    closings: closings.map((closing) => {
      const notes = closing.bills.flatMap((piece) => (piece.creditNote ? [piece.creditNote.status] : []))
      return {
        id: closing.id,
        poLineId: closing.poLineId,
        qty: Number(closing.qty),
        billedQty: Number(closing.billedQty),
        resolution: closing.resolution,
        credit: notes.length === 0 ? 'none' : notes.every((status) => status === 'POSTED') ? 'posted' : 'draft',
        // Drafts that undo deletes: a note a person entered is kept.
        draftCredits: closing.bills.filter((piece) => piece.creditNote?.status === 'DRAFT' && !piece.creditNoteByHand).length,
        noteByHand: closing.bills.some((piece) => piece.creditNoteByHand && piece.creditNote),
        sharedWith: closings
          .filter((other) => other.id !== closing.id && other.bills.some((theirs) => closing.bills.some((own) => own.creditNoteByHand && own.creditNoteId !== null && own.creditNoteId === theirs.creditNoteId)))
          .map((other) => other.poLine.product.sku),
        ...uncredited(closing, order?.currency ?? ''),
        canUndo: reopens && latest.get(closing.poLineId) === closing.id && !notes.includes('POSTED'),
      }
    }),
  }
}

/** Choose (or clear, with null) the adjustment reason that takes written-off missing units. Admin only, like the other stock settings. */
export async function savePoShortWriteOffReason(reasonId: string | null): Promise<{ ok: boolean; message?: string }> {
  await requirePermission('settings.company')
  try {
    if (!reasonId) {
      await db.setting.deleteMany({ where: { key: PO_SHORT_WRITE_OFF_REASON_KEY } })
    } else {
      const check = await validatePoShortWriteOffReason(db, reasonId, await transitAccountOf(await tryReadLandedCostChartBeforeTx()))
      if (!check.ok) return { ok: false, message: check.message }
      await db.setting.upsert({
        where: { key: PO_SHORT_WRITE_OFF_REASON_KEY },
        create: { key: PO_SHORT_WRITE_OFF_REASON_KEY, value: reasonId },
        update: { value: reasonId },
      })
    }
    revalidatePath('/settings/inventory')
    await logActivity({
      entityType: 'SETTING',
      entityId: PO_SHORT_WRITE_OFF_REASON_KEY,
      action: 'po_short_write_off_reason_set',
      tag: 'settings',
      description: reasonId ? 'Set the write-off reason for missing purchase order units' : 'Cleared the write-off reason for missing purchase order units',
      metadata: { reasonId: reasonId || null },
    })
    return { ok: true }
  } catch (e) {
    console.error(e)
    return { ok: false, message: 'Failed to save the write-off reason.' }
  }
}
