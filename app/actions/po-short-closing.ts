'use server'

/**
 * The order page's actions for closing missing units of a purchase order line. The service in
 * lib/domain/purchasing/po-line-short-closing.ts checks no permission, so each action here does.
 *
 * `requirePermission`, not `requireFreshPermission`: closing the whole order short, cancelling it and recording or discarding a supplier
 * credit note ask for the permission alone, and closing some of its units moves no more than those do.
 */
import { revalidatePath } from 'next/cache'
import { readStockReceiptAccountsTx } from '@/lib/accounting'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { isAuthorizationDenial } from '@/lib/auth/session-gates'
import { db } from '@/lib/db'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { chartOrThrow, tryReadLandedCostChartBeforeTx, type LandedCostChartRead } from '@/lib/domain/purchasing/landed-cost-service'
import {
  closePoLineShort,
  LinkedFreightChangedError,
  PoShortClosingRefusal,
  undoPoLineShortClosing,
  type PoShortResolutionValue,
} from '@/lib/domain/purchasing/po-line-short-closing'
import { previewPoLineShortClosing, type ShortClosingPreview } from '@/lib/domain/purchasing/po-line-short-preview'
import { PoShortJournalRefused } from '@/lib/domain/purchasing/po-short-write-off-journal'
import {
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
    await requirePermission('purchasing.create')
    const transitAccount = await transitAccountOf(await tryReadLandedCostChartBeforeTx())
    return { success: true, preview: await previewPoLineShortClosing({ ...input, transitAccount }) }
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
}): Promise<{ success: true; notice: string; warnings: string[] } | Failure> {
  try {
    const session = await requirePermission('purchasing.create')
    const result = await closePoLineShort({
      requestId: input.requestId,
      poLineId: input.poLineId,
      qty: input.qty,
      expectedMissing: input.expectedMissing,
      resolution: input.resolution,
      note: input.note,
      source: 'PAGE',
      userId: session.user.id,
      chart: await tryReadLandedCostChartBeforeTx(),
    })
    revalidateOrder(result.poId)
    const done = `Closed ${result.qty} missing ${result.qty === 1 ? 'unit' : 'units'} of ${result.sku}.`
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
}): Promise<{ success: true; notice: string } | Failure> {
  try {
    const session = await requirePermission('purchasing.create')
    const result = await undoPoLineShortClosing({
      requestId: input.requestId,
      closingId: input.closingId,
      userId: session.user.id,
      chart: await tryReadLandedCostChartBeforeTx(),
    })
    revalidateOrder(result.poId)
    return { success: true, notice: `The order waits for ${result.qty} ${result.sku} again.` }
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
}

export type PoShortClosingView = {
  /** Live closings only, oldest first. */
  closings: PoShortClosingRow[]
  /** Null when units can be written off; otherwise why they cannot. */
  writeOffProblem: string | null
}

export async function getPoShortClosingView(poId: string): Promise<PoShortClosingView> {
  await requirePermission('purchasing')
  const [order, closings, writeOff] = await Promise.all([
    db.purchaseOrder.findUnique({ where: { id: poId }, select: { status: true } }),
    db.purchaseOrderLineShortClosing.findMany({
      where: { poLine: { poId }, undoneAt: null },
      select: {
        id: true, poLineId: true, qty: true, billedQty: true, resolution: true,
        bills: { select: { creditNote: { select: { status: true } } } },
      },
      orderBy: { seq: 'asc' },
    }),
    tryReadLandedCostChartBeforeTx().then(transitAccountOf).then((account) => readPoShortWriteOffReason(db, account)).catch((error) => {
      console.error(error)
      return { ok: false as const, message: 'The accounting settings could not be read, so units cannot be written off just now.' }
    }),
  ])
  const reopens = order ? validateShortClosingUndoReopen(order.status).success : false
  const latest = new Map(closings.map((closing) => [closing.poLineId, closing.id]))
  return {
    writeOffProblem: writeOff.ok ? null : writeOff.message,
    closings: closings.map((closing) => {
      const notes = closing.bills.flatMap((piece) => (piece.creditNote ? [piece.creditNote.status] : []))
      return {
        id: closing.id,
        poLineId: closing.poLineId,
        qty: Number(closing.qty),
        billedQty: Number(closing.billedQty),
        resolution: closing.resolution,
        credit: notes.length === 0 ? 'none' : notes.every((status) => status === 'POSTED') ? 'posted' : 'draft',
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
