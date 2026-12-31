import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { applyStockAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { withSystemActor, type SystemImportContext } from '@/lib/first-load/apply/system-import-capability'
import type { ApiSupplier } from '../first-load/qoblex-api/native'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { getFxRateToBase, isMissingFxRateError } from '@/lib/currencies/fx-lookup'
import { resolvePurchaseOrderFxRateToBase } from '@/lib/domain/purchasing/purchase-order-fx'
import { manualReceiptKey } from '@/lib/domain/purchasing/receipt-replay'
import { roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { receiptEventInstant } from './apply'
import { reasonKey } from './reasons'
import { warehouseCodeForLocation } from './locations'
import type { AppliedRow, ApplyPorts, PortResult } from './apply'
import { QOBLEX_REFERENCE_PREFIX } from '../first-load/qoblex-api/reference-prefix'
import { imsReferencesOf, type ImsOrderCost } from './cost-check'
import type { DeltaRecord } from './types'
import { freightCostLineInputs, freightOrderMismatch } from './freight-verify'
import { goodsOrderMismatch, transferMismatch } from './resume-verify'
import { matchPurchaseUnit } from '@/lib/domain/purchasing/purchase-unit-match'

/**
 * The IMS side of the Qoblex delta sync: every write goes through the application's own domain services under a SYSTEM actor (the same capability the first-load
 * apply uses), so costing, ledger, audit and the status rules behave as for an operator:
 *
 *   adjustment  applyStockAdjustment (one transaction per Qoblex adjustment, the exactly-once row in the same transaction)
 *   new PO      createSupplier (when IMS has none of that name) + createPurchaseOrder + advancePoStatus(PO_SENT); the Qoblex line id of each line is kept
 *   receipt     receivePurchaseOrder, on the line made from the Qoblex order line (else the only line of the SKU), at the order's cost, FX per event (refused on a missing rate), idempotency token = the Qoblex receipt
 *   transfer    createTransfer + dispatchTransfer + receiveTransfer, resumable by its reference
 *
 * A record found by its reference after an interrupted run is carried on only when it is still what the Qoblex document reads now (resume-verify.ts); otherwise the
 * record fails and a person reconciles it.
 *
 * HELD OUTBOUND: the system actor queues no stock push (enqueueStockSync) and no cache refresh in any of those actions, and nothing here calls a connector. Nothing is
 * written to Qoblex: this module never sees the Qoblex client except to READ a supplier.
 */
export interface ImsPortsContext {
  system: SystemImportContext
  runId: string
  /** Reads one Qoblex supplier (GET only). */
  fetchSupplier: (id: number) => Promise<ApiSupplier>
}

const TAG = 'qoblex-delta'
/** The kind of the rows that keep which IMS line a Qoblex PO line became: source_id the Qoblex order-item id, ims_ref the IMS PO line id. */
const PO_LINE = 'po-line'
const CODE_FOR = (location: string | null | undefined) => warehouseCodeForLocation(location)

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
}

export function createImsPorts(ctx: ImsPortsContext): ApplyPorts {
  const { system, runId } = ctx
  const refuse = (reason: string): PortResult => ({ ok: false, skip: true, reason })
  const fail = (reason: string): PortResult => ({ ok: false, skip: false, reason })

  async function record(client: Pick<Prisma.TransactionClient, 'qoblexDeltaApplied'>, kind: string, id: string, revision: string | null, imsRef: string | null, lineKey = ''): Promise<void> {
    try {
      await client.qoblexDeltaApplied.create({ data: { sourceKind: kind, sourceId: id, lineKey, sourceRevision: revision, imsRef, runId } })
    } catch (error) {
      // The row is the exactly-once guard: a concurrent run already wrote it. Inside a transaction this aborts it, which is the point (nothing was applied twice).
      if (!isUniqueViolation(error)) throw error
      throw new Error('the exactly-once row already exists: another run applied this record')
    }
  }

  async function productsBySku(skus: Array<string | null>): Promise<{ ids: Map<string, string>; missing: string[] }> {
    const wanted = [...new Set(skus.filter((s): s is string => !!s))]
    const rows = await db.product.findMany({ where: { sku: { in: wanted } }, select: { id: true, sku: true } })
    const ids = new Map(rows.map((p) => [p.sku, p.id]))
    return { ids, missing: wanted.filter((s) => !ids.has(s)) }
  }

  /** Inside the create transaction of an order the sync makes: line `index` of the Qoblex order is the IMS line with that sort order. */
  async function linkPoLines(tx: Prisma.TransactionClient, poId: string, lines: DeltaRecord['lines'], revision: string | null): Promise<void> {
    const stored = await tx.purchaseOrderLine.findMany({ where: { poId }, select: { id: true, sortOrder: true } })
    for (const [index, line] of lines.entries()) {
      // A line with no id, or an id the order repeats, identifies nothing.
      if (line.poLineId == null || lines.filter((l) => l.poLineId === line.poLineId).length > 1) continue
      const made = stored.find((s) => s.sortOrder === index)
      if (!made) continue
      const sourceId = String(line.poLineId)
      // A link, not an exactly-once guard: an order deleted in IMS and copied again takes the new line.
      await tx.qoblexDeltaApplied.upsert({
        where: { sourceKind_sourceId_lineKey: { sourceKind: PO_LINE, sourceId, lineKey: '' } },
        create: { sourceKind: PO_LINE, sourceId, lineKey: '', sourceRevision: revision, imsRef: made.id, runId },
        update: { sourceRevision: revision, imsRef: made.id, runId },
      })
    }
  }

  /** The IMS PO line id kept for each of these Qoblex order-item ids; an order IMS held before the sync copied it has none. */
  async function linkedPoLines(ids: Array<number | null | undefined>): Promise<Map<number, string>> {
    const wanted = ids.filter((id): id is number => id != null)
    const rows = await db.qoblexDeltaApplied.findMany({ where: { sourceKind: PO_LINE, sourceId: { in: wanted.map(String) }, lineKey: '' }, select: { sourceId: true, imsRef: true } })
    return new Map(rows.flatMap((r) => (r.imsRef ? [[Number(r.sourceId), r.imsRef] as const] : [])))
  }

  /** Why a line's quantity cannot be read as pieces, or null. */
  function unreadUnit(lines: DeltaRecord['lines']): string | null {
    const problem = lines.find((l) => l.unitProblem)
    return problem ? `SKU ${problem.sku}: ${problem.unitProblem}` : null
  }

  /**
   * The IMS purchase unit of each pack size the lines use, by Qoblex unit name, or why one cannot be used. The quantities and costs of the lines are already in
   * pieces; a line whose unit could not be told, or has no exact IMS counterpart, refuses the whole record.
   */
  async function purchaseUnits(lines: DeltaRecord['lines']): Promise<{ ids: Map<string, string> } | { error: string }> {
    const unread = unreadUnit(lines)
    if (unread) return { error: unread }
    const packs = lines.flatMap((l) => (l.pack ? [l.pack] : []))
    const ids = new Map<string, string>()
    if (packs.length === 0) return { ids }
    const active = await db.purchaseUnit.findMany({ where: { active: true }, select: { id: true, name: true, conversionFactor: true } })
    for (const pack of packs) {
      const match = matchPurchaseUnit(pack.unit, pack.factor, active)
      if ('error' in match) return { error: match.error }
      ids.set(pack.unit, match.id)
    }
    return { ids }
  }

  /**
   * Why a receipt line's pack does not hold the pieces it held when the IMS line was ordered (a pack resized in Qoblex would book the wrong pieces), or null.
   * An IMS line without packs says nothing about its size, so there the active IMS purchase unit of that name must hold the same number.
   */
  async function packSizeProblem(line: { qty: DecimalInput; purchaseUnitQty: DecimalInput | null }, received: DeltaRecord['lines'][number]): Promise<string | null> {
    if (!received.pack) return null
    const { unit, factor } = received.pack
    const packs = line.purchaseUnitQty == null ? 0 : toDecimal(line.purchaseUnitQty).toNumber()
    if (!(packs > 0)) {
      const units = await purchaseUnits([received])
      return 'error' in units ? units.error : null
    }
    const pieces = toDecimal(line.qty).toNumber()
    // The number of packs is stored to 4 decimals, so its pieces can be off by that much per piece of the pack.
    return Math.abs(pieces - packs * factor) <= factor * 0.0001 ? null : `SKU ${received.sku}: Qoblex counts ${factor} pieces in "${unit}", but the IMS order line has ${pieces} pieces in ${packs} packs`
  }

  async function warehouseId(location: string | null | undefined): Promise<{ id: string } | { error: string }> {
    const code = CODE_FOR(location)
    if (!code) return { error: `no IMS warehouse is mapped for the Qoblex location ${JSON.stringify(location ?? null)}` }
    const w = await db.warehouse.findUnique({ where: { code }, select: { id: true } })
    return w ? { id: w.id } : { error: `IMS has no warehouse with code ${code}` }
  }

  async function log(entityType: 'STOCK_ADJUSTMENT' | 'PURCHASE_ORDER' | 'STOCK_TRANSFER', entityId: string | null, action: string, description: string, metadata: object): Promise<void> {
    await logActivity(withSystemActor({ entityType, entityId, action, tag: TAG, description, metadata }, system))
  }

  /**
   * The IMS order total against Qoblex's, once the order is in IMS. Where prices exclude tax the two are compared without it (IMS takes its own rate from the supplier).
   * A difference is reported on the outcome: an amount on the Qoblex order did not reach IMS.
   */
  async function orderTotalNote(poId: string, rec: DeltaRecord): Promise<string | null> {
    const total = rec.evidence.qoblexTotal
    if (typeof total !== 'number') return null
    const stored = await db.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, select: { totalForeign: true, taxForeign: true, pricesIncludeVat: true, _count: { select: { lines: true } } } })
    const inclusive = stored.pricesIncludeVat
    const have = toDecimal(stored.totalForeign).minus(inclusive ? 0 : toDecimal(stored.taxForeign))
    const want = toDecimal(total).minus(!inclusive && typeof rec.evidence.qoblexTaxTotal === 'number' ? rec.evidence.qoblexTaxTotal : 0)
    if (have.minus(want).abs().lte(0.01 + 0.005 * (stored._count.lines + 1))) return null
    return `CHECK: the IMS order totals ${have.toFixed(2)} and Qoblex ${want.toFixed(2)} ${rec.currency}${inclusive ? '' : ' (both without tax)'}`
  }

  /**
   * The IMS order a Qoblex order number names: the one the sync copied (the number itself) or the one the first load made (`QBX-<number>`). Both existing is a
   * duplicate that only a person can settle.
   */
  async function orderByQoblexNumber(number: string): Promise<{ id: string; reference: string } | 'none' | 'both'> {
    const found = await db.purchaseOrder.findMany({ where: { reference: { in: imsReferencesOf(number) } }, select: { id: true, reference: true } })
    return found.length === 0 ? 'none' : found.length > 1 ? 'both' : found[0]
  }

  /** Whether the order holds goods this sync did not receive: booked by hand in IMS, so the Qoblex receipt may be the same goods. */
  async function receivedOutsideTheSync(poId: string): Promise<boolean> {
    return (await db.stockMovement.count({
      where: { referenceType: 'PurchaseOrder', referenceId: poId, type: 'PURCHASE_RECEIPT', OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: 'purchase-receipt:qoblex-grn-' } } }] },
    })) > 0
  }

  async function ensureSent(poId: string, status: string, orderedAt?: Date): Promise<string | null> {
    if (status === 'PO_SENT' || status === 'SHIPPED' || status === 'PARTIALLY_RECEIVED') return null
    if (status !== 'DRAFT' && status !== 'RFQ_SENT' && status !== 'QUOTE_RECEIVED') return `the IMS purchase order is ${status}, so it cannot be sent or received against`
    const { advancePoStatus } = await import('@/app/actions/purchase-orders')
    const sent = await advancePoStatus(poId, 'PO_SENT', undefined, system, orderedAt)
    return sent.success ? null : `could not send the IMS purchase order: ${sent.error ?? 'refused'}`
  }

  /**
   * Whether IMS already booked a receipt under this Qoblex receipt's token (a run that stopped before writing its exactly-once row), and whether that booking is the
   * Qoblex document as it reads now: the same order, products, quantities and warehouse. Read from the receipt's stock movements, which carry all four.
   */
  async function committedReceipt(token: string, poId: string, wanted: Array<{ poLineId: string; productId: string; warehouseId: string; qty: number }>): Promise<'none' | 'same' | 'other-order' | 'other-content'> {
    const booked = await db.stockMovement.findMany({ where: { idempotencyKey: { startsWith: `purchase-receipt:${token}:` } }, select: { referenceId: true, productId: true, toWarehouseId: true, qty: true } })
    if (booked.length === 0) return 'none'
    if (booked.some((m) => m.referenceId !== poId)) return 'other-order'
    // Compared as sets of lines: Qoblex may list the same lines in another order. A quantity of zero at the stock scale books no movement.
    // Added up per product and warehouse: one line can be booked as several movements (a receipt that includes supplier replacements).
    const signature = (rows: Array<{ productId: string; warehouseId: string | null; qty: Parameters<typeof toDecimal>[0] }>) => {
      const sums = new Map<string, ReturnType<typeof toDecimal>>()
      for (const row of rows) {
        const key = `${row.productId}@${row.warehouseId}`
        sums.set(key, (sums.get(key) ?? toDecimal(0)).add(roundQuantity(toDecimal(row.qty), 6)))
      }
      return [...sums].filter(([, qty]) => qty.gt(0)).map(([key, qty]) => `${key}=${qty.toString()}`).sort().join(',')
    }
    if (signature(booked.map((m) => ({ productId: m.productId, warehouseId: m.toWarehouseId, qty: m.qty }))) !== signature(wanted)) return 'other-content'
    // Movements name no order line, so two lines of one product are told apart by the receipt record. A receipt booked before receipts carried the token has none.
    const receipt = await db.purchaseReceipt.findUnique({ where: { externalKey: manualReceiptKey(token) }, select: { lines: { select: { poLineId: true, warehouseId: true, qtyReceived: true } } } })
    if (!receipt) return 'same'
    const byLine = (rows: Array<{ poLineId: string; warehouseId: string | null; qty: Parameters<typeof toDecimal>[0] }>) =>
      rows.map((r) => ({ ...r, qty: roundQuantity(toDecimal(r.qty), 4) })).filter((r) => r.qty.gt(0)).map((r) => `${r.poLineId}@${r.warehouseId}=${r.qty.toString()}`).sort().join(',')
    return byLine(receipt.lines.map((l) => ({ poLineId: l.poLineId, warehouseId: l.warehouseId, qty: l.qtyReceived }))) === byLine(wanted) ? 'same' : 'other-content'
  }

  /** The IMS supplier of a Qoblex PO: the one of that name, or a new one created from the Qoblex supplier. More than one of the name is refused (ambiguous). */
  async function resolveSupplier(rec: DeltaRecord): Promise<{ id: string } | { failure: PortResult }> {
    const supplier = rec.supplier as { id: number | null; name: string | null }
    const wanted = (supplier.name as string).trim()
    const suppliers = await db.supplier.findMany({ where: { name: { equals: wanted, mode: 'insensitive' } }, select: { id: true } })
    if (suppliers.length > 1) return { failure: refuse(`IMS has ${suppliers.length} suppliers named ${JSON.stringify(wanted)}`) }
    if (suppliers[0]) return { id: suppliers[0].id }
    const q = await ctx.fetchSupplier(supplier.id as number)
    const { createSupplier } = await import('@/app/actions/suppliers')
    const created = await createSupplier({ name: wanted, currency: rec.currency as string, email: q.default_email ?? undefined, contactName: q.primary_contact ?? undefined, phone: q.land_line_phone ?? undefined, vatNumber: q.tax_number ?? undefined, notes: 'Created by the Qoblex delta sync' }, system)
    if (!created.success || !created.supplier) return { failure: fail(`could not create the supplier: ${created.error ?? 'refused'}`) }
    return { id: created.supplier.id }
  }

  return {
    async findApplied(sourceKind, sourceId): Promise<AppliedRow | null> {
      const row = await db.qoblexDeltaApplied.findUnique({ where: { sourceKind_sourceId_lineKey: { sourceKind, sourceId, lineKey: '' } } })
      return row ? { sourceKind: row.sourceKind, sourceId: row.sourceId, sourceRevision: row.sourceRevision, imsRef: row.imsRef } : null
    },

    async recordObservation(sourceKind, sourceId, revision, cutoff) {
      // The cut-off the observation was made against is kept in ims_ref; a row bound to another cut-off is re-bound (it is only ever an observation, never an IMS write).
      const imsRef = cutoff.toISOString()
      await db.qoblexDeltaApplied.upsert({
        where: { sourceKind_sourceId_lineKey: { sourceKind, sourceId, lineKey: '' } },
        create: { sourceKind, sourceId, lineKey: '', sourceRevision: revision, imsRef, runId },
        update: { sourceRevision: revision, imsRef, runId },
      })
    },

    async applyAdjustment(rec, revision) {
      const wh = await warehouseId(rec.location)
      if ('error' in wh) return refuse(wh.error)
      const reasons = await db.adjustmentReason.findMany({ where: { active: true }, select: { id: true, name: true } })
      const reason = reasons.find((r) => reasonKey(r.name) === reasonKey(rec.imsReason))
      if (!reason) return refuse(`IMS has no active adjustment reason named ${JSON.stringify(rec.imsReason ?? null)}`)
      const lines = rec.lines.filter((l) => (l.variance ?? 0) !== 0)
      if (lines.length === 0) return refuse('every line of the adjustment has no quantity change')
      const products = await productsBySku(lines.map((l) => l.sku))
      if (products.missing.length > 0) return refuse(`SKU not in IMS: ${products.missing.slice(0, 10).join(', ')}`)
      const imsRef = `qoblex-adjustment-${rec.number ?? rec.sourceId}`
      await db.$transaction(async (tx) => {
        for (const [index, line] of lines.entries()) {
          const qty = line.variance as number
          await applyStockAdjustment({
            tx,
            productId: products.ids.get(line.sku as string) as string,
            warehouseId: wh.id,
            qty,
            reasonId: reason.id,
            note: `Qoblex adjustment ${rec.number ?? rec.sourceId}`,
            // A positive line is booked at Qoblex's cost; a removal consumes FIFO as normal.
            unitCostBase: qty > 0 && typeof line.cost === 'number' && line.cost >= 0 ? line.cost : undefined,
            idempotencyToken: `qoblex-adj-${rec.sourceId}-${index}`,
          })
        }
        await record(tx, 'adjustment', rec.sourceId, revision, imsRef)
      }, { maxWait: 10_000, timeout: 120_000 })
      await log('STOCK_ADJUSTMENT', null, 'qoblex_delta_adjustment', `Qoblex adjustment ${rec.number ?? rec.sourceId} copied (${lines.length} line(s) at ${rec.location ?? '?'})`, { qoblexId: rec.sourceId, reason: rec.imsReason, lines: lines.length })
      return { ok: true, imsRef }
    },

    async applyNewPurchaseOrder(rec, revision) {
      if (!rec.number || !rec.supplier?.name || rec.supplier.id == null || !rec.currency) return refuse('the purchase order has no number, supplier or currency')
      const wh = rec.location ? await warehouseId(rec.location) : null
      // Looked up first: an order that is already there and can no longer be matched needs a person, not another try.
      const existing = await db.purchaseOrder.findUnique({ where: { reference: rec.number }, select: { id: true, status: true, type: true, currency: true, pricesIncludeVat: true, discountAmount: true, directFreightForeign: true, destinationWarehouseId: true, supplier: { select: { name: true } }, lines: { select: { productId: true, qty: true, totalForeign: true, taxForeign: true, purchaseUnitId: true, purchaseUnitQty: true } } } })
      // The first load made it under its prefix: copying it again would order the goods twice.
      if (!existing && (await orderByQoblexNumber(rec.number)) !== 'none') return refuse(`the purchase order ${rec.number} is already in IMS from the first load, so it is not copied again`)
      const differs = (what: string) => fail(`IMS already has the purchase order ${rec.number}, but it differs from the Qoblex purchase order as it reads now (${what}): it was not sent or recorded as synced; a person must reconcile it`)
      const cannot = (why: string) => (existing ? differs(why) : refuse(why))
      if (wh && 'error' in wh) return cannot(wh.error)
      const products = await productsBySku(rec.lines.map((l) => l.sku))
      if (products.missing.length > 0) return cannot(`SKU not in IMS: ${products.missing.slice(0, 10).join(', ')}`)
      if (rec.lines.some((l) => typeof l.cost !== 'number' || !Number.isFinite(l.cost))) return cannot('a PO line has no numeric price: never copied with a zero cost')
      const units = await purchaseUnits(rec.lines)
      if ('error' in units) return cannot(units.error)
      const pricesIncludeVat = rec.evidence.pricesIncludeVat === true
      // The one definition of the lines the sync writes: used to create the order and to check an existing one.
      const lineInputs = rec.lines.map((l, index) => {
        // A pack line's amount is Qoblex's own packs x price, not pieces x a divided price.
        const gross = l.pack ? l.pack.packs * (l.pack.packPrice as number) : (l.quantity as number) * (l.cost as number)
        const pct = typeof l.discountPct === 'number' ? l.discountPct : 0
        return {
          productId: products.ids.get(l.sku as string) as string,
          sku: l.sku as string,
          qty: l.quantity as number,
          unitCostForeign: l.cost as number,
          sortOrder: index,
          discountStr: pct > 0 ? `${pct}%` : null,
          discountAmount: pct > 0 ? Math.round(gross * pct) / 100 : 0,
          ...(l.pack && { purchaseUnitId: units.ids.get(l.pack.unit) as string, purchaseUnitQty: l.pack.packs }),
        }
      })

      let po: { id: string; status: string }
      if (existing) {
        const mismatch = goodsOrderMismatch({ ...existing, supplierName: existing.supplier?.name ?? null }, { supplierName: rec.supplier.name, currency: rec.currency, pricesIncludeVat, destinationWarehouseId: wh?.id ?? null, additionalCostForeign: rec.costLine?.amount ?? 0, lines: lineInputs })
        if (mismatch) return differs(mismatch)
        po = existing
      } else {
        const named = await db.product.findMany({ where: { id: { in: [...products.ids.values()] } }, select: { id: true, name: true } })
        const nameById = new Map(named.map((p) => [p.id, p.name]))
        const resolved = await resolveSupplier(rec)
        if ('failure' in resolved) return resolved.failure
        const { createPurchaseOrder } = await import('@/app/actions/purchase-orders')
        const createdAt = typeof rec.evidence.createdAt === 'string' ? new Date(rec.evidence.createdAt) : undefined
        const made = await createPurchaseOrder({
          reference: rec.number,
          supplierId: resolved.id,
          currency: rec.currency,
          fxRateAsOf: createdAt,
          destinationWarehouseId: wh?.id,
          notes: `Copied from Qoblex PO ${rec.number}`,
          skipPreferredSupplierUpdate: true,
          pricesIncludeVat,
          ...(rec.costLine && { additionalCosts: [{ description: rec.costLine.description, amountForeign: rec.costLine.amount, vatable: false, distributionMethod: 'BY_VALUE', kind: rec.costLine.shipping ? 'SHIPPING' as const : null }] }),
          lines: lineInputs.map((l) => ({ ...l, productName: nameById.get(l.productId) ?? l.sku })),
        }, system, { withinCreate: (tx, poId) => linkPoLines(tx, poId, rec.lines, revision) })
        if (!made.success || !made.po) return fail(`could not create the purchase order: ${made.error ?? 'refused'}`)
        po = { id: made.po.id, status: 'DRAFT' }
      }
      // An order that matches and has been received (or closed, billed, returned) since is past being sent: it is only recorded.
      const movedOn = ['RECEIVED', 'CLOSED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED'].includes(po.status)
      if (!movedOn) {
        // The order's date is the Qoblex order's, not the time of this copy.
        const blocked = await ensureSent(po.id, po.status, typeof rec.evidence.createdAt === 'string' ? new Date(rec.evidence.createdAt) : undefined)
        if (blocked) return fail(blocked)
      }
      const totalNote = await orderTotalNote(po.id, rec)
      await record(db, 'purchase-order', rec.sourceId, revision, rec.number)
      await log('PURCHASE_ORDER', po.id, 'qoblex_delta_purchase_order', movedOn ? `Qoblex PO ${rec.number} recorded as synced (the IMS order is already ${po.status})` : `Qoblex PO ${rec.number} copied as SENT`, { qoblexId: rec.sourceId, reference: rec.number })
      const notes = [...(movedOn ? [`the IMS order matches and is already ${po.status}: recorded as synced`] : []), ...(totalNote ? [totalNote] : [])]
      return { ok: true, imsRef: rec.number, ...(notes.length > 0 ? { note: notes.join('; ') } : {}) }
    },

    async applyFreightPurchaseOrder(rec, revision) {
      const plan = rec.freight
      if (!plan || !rec.number || !rec.supplier?.name || rec.supplier.id == null || !rec.currency) return refuse('the freight purchase order has no number, supplier, currency or plan')
      // Every goods PO it is linked to must already be in IMS, exactly once and still open to cost: otherwise nothing is written and it is retried next run.
      // Resumable: an order already created under this reference (a crash before the rows were written) is checked, never created twice.
      let freight: { id: string; type: string; status: string; asFreightFor: Array<{ primaryPoId: string }> } | null = await db.purchaseOrder.findUnique({ where: { reference: rec.number }, select: { id: true, type: true, status: true, asFreightFor: { select: { primaryPoId: true } } } })
      const goods: Array<{ id: string; reference: string }> = []
      for (const g of plan.goodsPos) {
        if (!g.number) return refuse('a linked goods PO has no number')
        const found = await db.purchaseOrder.findMany({ where: { reference: { in: imsReferencesOf(g.number) } }, select: { id: true, reference: true, type: true, status: true } })
        if (found.length === 0) return refuse(`the goods purchase order ${g.number} is not in IMS yet`)
        if (found.length > 1 || found[0].type !== 'GOODS') return refuse(`the order ${g.number} in IMS is not a single goods purchase order, so the link is ambiguous`)
        // An existing freight order spread its cost in the transaction that created it, so a goods PO closed since does not stop it being recorded.
        if (found[0].status === 'CANCELLED' || (found[0].status === 'CLOSED' && !freight)) return refuse(`the goods purchase order ${g.number} is ${found[0].status} in IMS, so it can no longer take landed cost`)
        goods.push({ id: found[0].id, reference: found[0].reference })
      }
      const wantedGoodsIds = goods.map((g) => g.id).sort()
      const createdAt = typeof rec.evidence.createdAt === 'string' ? new Date(rec.evidence.createdAt) : undefined
      if (freight) {
        if (freight.status === 'CANCELLED') return fail(`IMS already has the order ${rec.number}, but it is cancelled; not recorded as synced, a person must reconcile it`)
        const existing = await db.purchaseOrder.findUniqueOrThrow({ where: { id: freight.id }, select: { currency: true, supplier: { select: { name: true } }, fxRateToBase: true, landedCostMethod: true, pricesIncludeVat: true, taxRatePercent: true, subtotalForeign: true, subtotalBase: true, taxForeign: true, taxBase: true, totalForeign: true, totalBase: true, directFreightForeign: true, directFreightBase: true, freightCostLines: { select: { description: true, amountForeign: true, amountBase: true, vatable: true, distributionMethod: true, kind: true, sortOrder: true } }, asFreightFor: { select: { method: true } } } })
        const linked = freight.asFreightFor.map((l) => l.primaryPoId).sort()
        if (freight.type !== 'FREIGHT' || linked.length !== wantedGoodsIds.length || linked.some((id, i) => id !== wantedGoodsIds[i])) return fail(`IMS already has an order ${rec.number} that is not this freight purchase order linked to the same goods`)
        // The order was found by its reference alone: it is accepted as ours only if what it stores (supplier, currency, rate, cost lines, VAT, totals, landed-cost method) is what the plan would have created.
        let fxRateToBase: number
        try {
          fxRateToBase = await resolvePurchaseOrderFxRateToBase(db, { currency: rec.currency, baseCurrency: await resolveBaseCurrencyCode({ organisation: db.organisation }), asOf: createdAt ?? new Date() })
        } catch (error) {
          if (!isMissingFxRateError(error)) throw error
          return refuse(`no ${rec.currency} exchange rate at ${(createdAt ?? new Date()).toISOString()}, so the existing IMS order ${rec.number} cannot be checked`)
        }
        const mismatch = freightOrderMismatch({ ...existing, supplierName: existing.supplier?.name ?? null, costLines: existing.freightCostLines, linkMethods: existing.asFreightFor.map((l) => l.method) }, plan, { supplierName: rec.supplier.name, currency: rec.currency, fxRateToBase })
        if (mismatch) return fail(`IMS already has the order ${rec.number} but it differs from the Qoblex freight purchase order (${mismatch}); not recorded as synced, a person must reconcile it`)
      } else {
        const resolved = await resolveSupplier(rec)
        if ('failure' in resolved) return resolved.failure
        const { createFreightPo } = await import('@/app/actions/purchase-orders')
        const made = await createFreightPo({
          supplierId: resolved.id,
          currency: rec.currency,
          costLines: freightCostLineInputs(plan),
          primaryPoIds: goods.map((g) => g.id),
          notes: `Copied from Qoblex freight PO ${rec.number}`,
        }, system, { reference: rec.number, fxRateAsOf: createdAt })
        if (!made.success || !made.po) return fail(`could not create the freight purchase order: ${made.error ?? 'refused'}`)
        freight = { id: made.po.id, type: 'FREIGHT', status: made.po.status, asFreightFor: goods.map((g) => ({ primaryPoId: g.id })) }
      }
      // The freight row and one link row per goods PO, together: either all are recorded or none.
      await db.$transaction(async (tx) => {
        await record(tx, 'freight-po', rec.sourceId, revision, rec.number)
        for (const [index, g] of plan.goodsPos.entries()) await record(tx, 'freight-link', rec.sourceId, revision, `${rec.number}->${goods[index].reference}`, g.id)
      }, { maxWait: 10_000, timeout: 60_000 })
      await log('PURCHASE_ORDER', freight.id, 'qoblex_delta_freight_po', `Qoblex freight PO ${rec.number} copied and linked to ${goods.map((g) => g.reference).join(', ')} (cost spread over the goods received in IMS)`, { qoblexId: rec.sourceId, mode: plan.mode, goodsPos: goods.map((g) => g.reference) })
      return { ok: true, imsRef: rec.number }
    },

    async applyReceipt(rec, revision) {
      // Whether this receipt is already booked is looked up BEFORE any refusal: a booked receipt that Qoblex now reads so that it cannot be matched needs a person, not another try.
      const token = `qoblex-grn-${rec.sourceId}`
      const booked = (await db.stockMovement.count({ where: { idempotencyKey: { startsWith: `purchase-receipt:${token}:` } } })) > 0
      const cannot = (why: string) => (booked ? fail(`IMS already booked Qoblex goods receipt ${rec.number ?? rec.sourceId}, but it cannot be matched as Qoblex reads now (${why}): nothing more was booked and it is not recorded as synced; a person must reconcile it`) : refuse(why))
      if (!rec.poNumber) return cannot('the receipt names no purchase order')
      const named = await orderByQoblexNumber(rec.poNumber)
      if (named === 'none') return cannot(`purchase order ${rec.poNumber} is not in IMS yet`)
      if (named === 'both') return cannot(`IMS holds purchase order ${rec.poNumber} twice (${imsReferencesOf(rec.poNumber).join(' and ')}), so the receipt cannot be matched to one`)
      const po = await db.purchaseOrder.findUniqueOrThrow({ where: { id: named.id }, select: { id: true, reference: true, status: true, currency: true, lines: { select: { id: true, productId: true, qty: true, purchaseUnitQty: true } } } })
      // FX per accounting event: the goods are valued at the spot rate of the RECEIPT EVENT, not of the run. No rate for that instant: refused, nothing received, retried next run.
      const receiptAt = receiptEventInstant(rec)
      if (!receiptAt) return refuse('the Qoblex receipt has no authorised or received time, so its exchange rate date is unknown')
      const baseCurrency = (await resolveBaseCurrencyCode({ organisation: db.organisation })).toUpperCase()
      if (!booked && po.currency.trim().toUpperCase() !== baseCurrency) {
        try {
          await getFxRateToBase(db, { currency: po.currency.trim().toUpperCase(), asOf: receiptAt, baseCurrency })
        } catch (error) {
          if (!isMissingFxRateError(error)) throw error
          return refuse(`no ${po.currency} exchange rate at ${receiptAt.toISOString()} (the Qoblex receipt time): not received until the rate is in the exchange-rate table`)
        }
      }
      const wh = await warehouseId(rec.location)
      if ('error' in wh) return cannot(wh.error)
      const products = await productsBySku(rec.lines.map((l) => l.sku))
      if (products.missing.length > 0) return cannot(`SKU not in IMS: ${products.missing.slice(0, 10).join(', ')}`)
      // The receipt needs only its pieces, so a purchase unit retired in IMS since the order was made does not stop it. The size of its pack is checked per line below.
      const unread = unreadUnit(rec.lines)
      if (unread) return cannot(unread)
      // The line made from the receipt's Qoblex order line, when the sync kept it and it is still a line of this order with that product. Otherwise the order's only
      // line of the product: a repeated product is ambiguous and is not guessed at.
      const links = await linkedPoLines(rec.lines.map((l) => l.poLineId))
      const quantities = new Map<string, number>()
      const productByLine = new Map(po.lines.map((line) => [line.id, line.productId]))
      for (const l of rec.lines) {
        const productId = products.ids.get(l.sku as string) as string
        const ofProduct = po.lines.filter((line) => line.productId === productId)
        const linkedId = l.poLineId == null ? undefined : links.get(l.poLineId)
        const linked = ofProduct.find((line) => line.id === linkedId)
        const matches = linked ? [linked] : ofProduct
        if (matches.length === 0) return cannot(`SKU ${l.sku} is not on IMS purchase order ${rec.poNumber}`)
        if (matches.length > 1) return cannot(`SKU ${l.sku} is on more than one line of IMS purchase order ${rec.poNumber}: the receipt cannot be matched to a line`)
        if (l.pack) {
          const wrong = await packSizeProblem(matches[0], l)
          if (wrong) return cannot(wrong)
        }
        quantities.set(matches[0].id, (quantities.get(matches[0].id) ?? 0) + (l.quantity as number))
      }
      // Looked up BEFORE the status is judged: the committed receipt may itself have completed the order.
      const committed = await committedReceipt(token, po.id, [...quantities.entries()].map(([poLineId, qty]) => ({ poLineId, productId: productByLine.get(poLineId) as string, warehouseId: wh.id, qty })))
      if (committed === 'other-order' || committed === 'other-content') {
        const what = committed === 'other-order' ? `it was booked on another purchase order than ${rec.poNumber}` : 'its lines, quantities or warehouse differ'
        return fail(`IMS already booked Qoblex goods receipt ${rec.number ?? rec.sourceId}, but not as Qoblex reads now (${what}): nothing more was booked and it is not recorded as synced; a person must reconcile it`)
      }
      if (committed === 'none') {
        const blocked = await ensureSent(po.id, po.status)
        if (blocked) return refuse(blocked)
        if (await receivedOutsideTheSync(po.id)) return refuse(`goods were already received by hand on ${po.reference} in IMS, so this receipt may be the same goods: nothing was booked; check the order and receive in IMS what is still missing`)
      }
      // A committed receipt still goes through the action: it answers its token without booking and runs the effects the interrupted run may have missed.
      const { receivePurchaseOrder } = await import('@/app/actions/purchase-orders')
      const received = await receivePurchaseOrder(
        po.id,
        [...quantities.entries()].map(([poLineId, qtyReceived]) => ({ poLineId, qtyReceived, warehouseId: wh.id })),
        `Qoblex goods receipt ${rec.number ?? rec.sourceId}`,
        // The Qoblex receipt location is the truth, so a receipt at a warehouse other than the order's destination is confirmed; the token makes a retry of a committed receipt a no-op.
        { confirmWarehouseDivergence: true, idempotencyToken: token, receiptAt, fxFromRateTableOnly: true },
        system,
      )
      if (!received.success) return fail(`receipt refused: ${received.error ?? 'refused'}`)
      await record(db, 'goods-receipt', rec.sourceId, revision, `${po.reference}/${rec.number ?? rec.sourceId}`)
      await log('PURCHASE_ORDER', po.id, 'qoblex_delta_receipt', `Qoblex goods receipt ${rec.number ?? rec.sourceId} copied onto ${po.reference}`, { qoblexId: rec.sourceId, warnings: received.warnings ?? [] })
      return { ok: true, imsRef: `${po.reference}/${rec.number ?? rec.sourceId}`, ...(committed === 'same' ? { note: 'IMS had already booked this receipt: recorded as synced, nothing booked again' } : {}) }
    },

    async applyTransfer(rec, revision) {
      if (!rec.number) return refuse('the transfer has no number')
      const reference = `${QOBLEX_REFERENCE_PREFIX}${rec.number}`
      // Looked up first: a transfer that is already there and can no longer be matched needs a person, not another try.
      const existing = await db.stockTransfer.findUnique({ where: { reference }, select: { id: true, status: true, fromWarehouseId: true, toWarehouseId: true, lines: { select: { productId: true, qty: true } } } })
      const differs = (what: string) => fail(`IMS already has the transfer ${reference}, but it differs from the Qoblex transfer as it reads now (${what}): it was not dispatched, received or recorded as synced; a person must reconcile it`)
      const cannot = (why: string) => (existing ? differs(why) : refuse(why))
      const from = await warehouseId(rec.fromLocation)
      if ('error' in from) return cannot(from.error)
      const to = await warehouseId(rec.toLocation)
      if ('error' in to) return cannot(to.error)
      const products = await productsBySku(rec.lines.map((l) => l.sku))
      if (products.missing.length > 0) return cannot(`SKU not in IMS: ${products.missing.slice(0, 10).join(', ')}`)
      const lines = rec.lines.map((l) => ({ productId: products.ids.get(l.sku as string) as string, sku: l.sku as string, productName: l.sku as string, qty: l.quantity as number }))
      const { createTransfer, dispatchTransfer, receiveTransfer } = await import('@/app/actions/transfers')
      let transfer: { id: string; status: string }
      if (existing) {
        const mismatch = transferMismatch(existing, { fromWarehouseId: from.id, toWarehouseId: to.id, lines })
        if (mismatch) return differs(mismatch)
        transfer = existing
      } else {
        const created = await createTransfer(from.id, to.id, lines, `Copied from Qoblex transfer ${rec.number}`, reference, undefined, system)
        if (!created.success || !created.transfer) return fail(`could not create the transfer: ${created.message ?? 'refused'}`)
        transfer = { id: created.transfer.id, status: 'DRAFT' }
      }
      let note: string | undefined
      if (transfer.status === 'DRAFT') {
        // The system actor confirms the release of reserved units itself: the move has already happened in Qoblex.
        const dispatched = await dispatchTransfer(transfer.id, system)
        if (!dispatched.success) return fail(`could not dispatch the transfer: ${dispatched.message ?? 'refused'}`)
        const released = dispatched.releasedReservations ?? []
        if (released.length > 0) note = `released reserved units from order(s) ${released.map((r) => `${r.orderRef} (${r.qty} x ${r.sku}${r.sentToWarehouse ? ', already sent to the warehouse: change or cancel it there' : ''})`).join(', ')}`
        transfer.status = 'IN_TRANSIT'
      }
      if (transfer.status === 'IN_TRANSIT') {
        const received = await receiveTransfer(transfer.id, system)
        if (!received.success) return fail(`could not receive the transfer: ${received.message ?? 'refused'}${note ? ` (dispatched; ${note})` : ''}`)
        transfer.status = 'RECEIVED'
      }
      if (transfer.status !== 'RECEIVED') return fail(`the IMS transfer ${reference} is ${transfer.status}`)
      await record(db, 'transfer', rec.sourceId, revision, reference)
      await log('STOCK_TRANSFER', transfer.id, 'qoblex_delta_transfer', `Qoblex transfer ${rec.number} copied as ${reference}`, { qoblexId: rec.sourceId })
      return { ok: true, imsRef: reference, note }
    },
  }
}

/** The additional costs IMS holds on each of these goods purchase orders (by reference); a cancelled order is not compared. */
export async function readOrderCosts(references: string[]): Promise<Map<string, ImsOrderCost>> {
  const rows = await db.purchaseOrder.findMany({ where: { reference: { in: references }, type: 'GOODS', status: { not: 'CANCELLED' } }, select: { reference: true, directFreightForeign: true } })
  return new Map(rows.map((r) => [r.reference, { directFreightForeign: Number(r.directFreightForeign) }]))
}

/** The ids of pre-cutoff transfers recorded as not having left their source at THIS cut-off (an observation made against another cut-off is not valid). */
export async function readTransfersNotLeftAtCutoff(cutoff: Date): Promise<Set<string>> {
  const rows = await db.qoblexDeltaApplied.findMany({ where: { sourceKind: 'transfer-at-cutoff', imsRef: cutoff.toISOString() }, select: { sourceId: true } })
  return new Set(rows.map((r) => r.sourceId))
}

/** The ids of pre-cutoff adjustments/stocktakes recorded as drafts at an earlier run against THIS cut-off. */
export async function readAdjustmentDraftsSeen(cutoff: Date): Promise<Set<string>> {
  const rows = await db.qoblexDeltaApplied.findMany({ where: { sourceKind: 'adjustment-draft-at-cutoff', imsRef: cutoff.toISOString() }, select: { sourceId: true } })
  return new Set(rows.map((r) => r.sourceId))
}

export type { DeltaRecord }
