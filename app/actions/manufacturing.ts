'use server'

import { randomUUID } from 'crypto'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { productionOrderFxActivityMetadata, productionOrderFxCreateData, resolveProductionOrderFx } from '@/lib/domain/manufacturing/production-order-fx'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { enqueueStockSync } from '@/lib/shopping'
import { lockStockLevels } from '@/lib/domain/sales/allocation-service'
import { queueAccountingSyncTx, getAccountingSettings, accountingPostingVerdictForChart, type AccountingSettings } from '@/lib/accounting'
import { postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import {
  addCostLayerSourceLines,
  cogsEntryDataFromConsumed,
  consumeFifoLayersStrict,
  createCostLayer,
  getManufacturingConsumedQtyForCostLayer,
  getReturnedQtyForCostLayer,
  getReversalConsumedQtyForCostLayer,
  getTransferConsumedQtyForCostLayer,
  recordCostLayerRevaluation,
  refreshShipmentCogsForCostLayerChange,
  refreshSalesOrderLineCogsForCostLayerChange,
  updateSnapshotsForCostLayerChange,
} from '@/lib/cost-layers'
import {
  buildOverheadAccountDeltas,
  compareAccountCodes,
  disassemblyProvenanceShare,
  recomputeManufacturingUnitCosts,
  stableHash,
} from '@/lib/domain/manufacturing/production-costing'
import {
  manufacturingCostLayerReceivedAt,
  parseManufacturingCostLines,
  findDisallowedOverheadOverride,
  overheadOverrideRefusal,
} from '@/lib/domain/manufacturing/manufacturing-action-inputs'
import {
  buildDisassemblyRecoveryPlan,
  calculateRequiredComponentQty,
  parseProductionOrderComponentSnapshot,
  type ProductionOrderComponentSnapshot,
} from '@/lib/domain/manufacturing/component-consumption'
import { splitManufacturingRevaluation } from '@/lib/domain/manufacturing/cost-edit-split'
import { lockLandedCostRevaluationScope } from '@/lib/domain/wms/transfer-asn-lock-order'
import { capitaliseInTransitResidue, defaultLandedCostServiceDeps, propagateLandedCostToOutputs } from '@/lib/domain/purchasing/landed-cost-service'
import { resolveAssemblyOutputQty } from '@/lib/domain/manufacturing/production-completion'
import {
  evaluateProductionOrderCompletion,
  evaluateProductionOrderCancellation,
  evaluateProductionOrderStart,
} from '@/lib/domain/manufacturing/manufacturing-state'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import {
  addMoney,
  multiplyMoney,
  roundQuantity,
  subtractMoney,
  toDecimal,
} from '@/lib/domain/math/decimal'
import {
  buildStockMovementValueFields,
  buildStockMovementValueFieldsFromConsumed,
  buildStockMovementValueFieldsFromTotal,
} from '@/lib/domain/inventory/stock-movement-value'
import { COMPONENT_PRODUCT_STATUSES, OPERATIONAL_PRODUCT_STATUSES } from '@/lib/products/lifecycle'
import { Prisma, type ProductionOrderStatus, type ProductionOrderType } from '@/app/generated/prisma/client'
import { COMPONENT_GRAPH_WRITE_LOCK_KEY } from '@/lib/db/advisory-locks'
import {
  BomRecipeRefusedError,
  describeBomRecipeRefusal,
  syncBomRecipeFromProductComponents,
} from '@/lib/products/bom-recipe'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { businessDateYmd } from '@/lib/business-date'
import { isQuarantineTargetWarehouse, isQuarantineWarehouseType, QUARANTINE_PRODUCTION_REFUSAL, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

type JournalLine = { accountCode: string; description: string; debit?: number; credit?: number }

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100
}

function roundSix(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function manufacturingQtyBoundaryNumber(value: Prisma.Decimal): number {
  // decimal-boundary-ok: server-action-boundary (Prisma stock/cost-layer APIs currently accept number quantities)
  return value.toNumber()
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ManufacturingOrderRow = {
  id: string
  reference: string
  orderType: string
  productId: string
  productSku: string
  productName: string
  productImageUrl: string | null
  warehouseName: string
  manufacturerName: string | null
  qtyPlanned: number
  qtyProduced: number
  status: string
  createdAt: string
  scheduledAt: string | null
  startedAt: string | null
  completedAt: string | null
  notes: string | null
}

export type BomProduct = {
  id: string
  sku: string
  name: string
  type: string
  components: { componentId: string; componentSku: string; componentName: string; qty: number }[]
}

export type WarehouseOption = {
  id: string
  code: string
  name: string
  isDefault: boolean
}

export type SupplierOption = {
  id: string
  name: string
  /** The supplier's currency; the create dialog defaults the order currency from the chosen manufacturer. */
  currency: string
}

type ComponentStockRow = {
  componentId: string
  available: number
  needed: number
}

// ---------------------------------------------------------------------------
// List / Filter
// ---------------------------------------------------------------------------

type ListFilters = {
  search?: string
  status?: ProductionOrderStatus
  orderType?: ProductionOrderType
  page?: number
  pageSize?: number
}

export async function getManufacturingOrders(filters: ListFilters = {}) {
  await requireInternalUser()
  const { search, status, orderType, page = 1, pageSize = 50 } = filters

  const where: Record<string, unknown> = {}
  if (status) where.status = status
  if (orderType) where.orderType = orderType
  if (search) {
    where.OR = [
      { reference: { contains: search, mode: 'insensitive' } },
      { outputProduct: { sku: { contains: search, mode: 'insensitive' } } },
      { outputProduct: { name: { contains: search, mode: 'insensitive' } } },
      { manufacturer: { name: { contains: search, mode: 'insensitive' } } },
    ]
  }

  const [rows, total] = await Promise.all([
    db.productionOrder.findMany({
      where,
      select: {
        id: true,
        reference: true,
        orderType: true,
        qtyPlanned: true,
        qtyProduced: true,
        status: true,
        createdAt: true,
        scheduledAt: true,
        startedAt: true,
        completedAt: true,
        notes: true,
        outputProduct: { select: { id: true, sku: true, name: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
        warehouse: { select: { name: true } },
        manufacturer: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.productionOrder.count({ where }),
  ])

  return {
    rows: rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      orderType: r.orderType,
      productId: r.outputProduct.id,
      productSku: r.outputProduct.sku,
      productName: r.outputProduct.name,
      productImageUrl: r.outputProduct.imageUrl ?? r.outputProduct.parent?.imageUrl ?? null,
      warehouseName: r.warehouse.name,
      manufacturerName: r.manufacturer?.name ?? null,
      qtyPlanned: Number(r.qtyPlanned),
      qtyProduced: Number(r.qtyProduced),
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      scheduledAt: r.scheduledAt?.toISOString() ?? null,
      startedAt: r.startedAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      notes: r.notes,
    })),
    total,
  }
}

// ---------------------------------------------------------------------------
// Reference data for creating orders
// ---------------------------------------------------------------------------

export async function getBomProducts(): Promise<BomProduct[]> {
  await requireInternalUser()
  const products = await db.product.findMany({
    where: { type: 'BOM', lifecycleStatus: { in: OPERATIONAL_PRODUCT_STATUSES } },
    select: {
      id: true,
      sku: true,
      name: true,
      type: true,
      productComponents: {
        select: {
          componentId: true,
          qty: true,
          component: { select: { sku: true, name: true } },
        },
        orderBy: { sortOrder: 'asc' },
      },
    },
    orderBy: [{ name: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
  })

  return products.map((p) => ({
    id: p.id,
    sku: p.sku,
    name: p.name,
    type: p.type,
    components: p.productComponents.map((c) => ({
      componentId: c.componentId,
      componentSku: c.component.sku,
      componentName: c.component.name,
      qty: Number(c.qty),
    })),
  }))
}

export async function getWarehouses(): Promise<WarehouseOption[]> {
  await requireInternalUser()
  return db.warehouse.findMany({
    where: { active: true },
    select: { id: true, code: true, name: true, isDefault: true },
    orderBy: { name: 'asc' },
  })
}

export async function getSuppliers(): Promise<SupplierOption[]> {
  await requireInternalUser()
  return db.supplier.findMany({
    where: { active: true },
    select: { id: true, name: true, currency: true },
    orderBy: { name: 'asc' },
  })
}

/** Get available stock for components in a specific warehouse */
async function loadComponentStock(
  productId: string,
  warehouseId: string,
): Promise<ComponentStockRow[]> {
  const product = await db.product.findUnique({
    where: { id: productId },
    select: {
      lifecycleStatus: true,
      productComponents: {
        select: {
          componentId: true,
          qty: true,
          component: { select: { lifecycleStatus: true } },
        },
      },
    },
  })
  if (!product) return []
  if (!OPERATIONAL_PRODUCT_STATUSES.includes(product.lifecycleStatus)) return []

  const componentIds = product.productComponents
    .filter((c) => COMPONENT_PRODUCT_STATUSES.includes(c.component.lifecycleStatus))
    .map((c) => c.componentId)
  const stockLevels = await db.stockLevel.findMany({
    where: { productId: { in: componentIds }, warehouseId },
    select: { productId: true, quantity: true, reservedQty: true },
  })

  const stockMap = new Map(stockLevels.map((s) => [s.productId, Number(s.quantity) - Number(s.reservedQty)]))

  return product.productComponents
    .filter((c) => COMPONENT_PRODUCT_STATUSES.includes(c.component.lifecycleStatus))
    .map((c) => ({
      componentId: c.componentId,
      available: stockMap.get(c.componentId) ?? 0,
      needed: Number(c.qty),
    }))
}

export async function getComponentStock(
  productId: string,
  warehouseId: string,
): Promise<ComponentStockRow[]> {
  await requireInternalUser()
  return loadComponentStock(productId, warehouseId)
}

/** Max units that can be assembled from available stock */
export async function getMaxAssembly(productId: string, warehouseId: string): Promise<number> {
  await requireInternalUser()
  const stock = await getComponentStock(productId, warehouseId)
  if (stock.length === 0) return 0
  return Math.max(0, Math.floor(Math.min(...stock.map((s) => s.needed > 0 ? s.available / s.needed : Infinity))))
}

/** For disassembly: how many of the assembled product are available */
export async function getDisassemblyStock(productId: string, warehouseId: string): Promise<number> {
  await requireInternalUser()
  const level = await db.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true, reservedQty: true },
  })
  if (!level) return 0
  return Math.max(0, Math.floor(Number(level.quantity) - Number(level.reservedQty)))
}

/** Get the last manufacturer used for a product's production order */
export async function getLastManufacturer(productId: string): Promise<string | null> {
  await requireInternalUser()
  const last = await db.productionOrder.findFirst({
    where: { outputProductId: productId, manufacturerId: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { manufacturerId: true },
  })
  return last?.manufacturerId ?? null
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

function makeReference(): string {
  const now = new Date()
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, '')
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `MO-${ymd}-${rand}`
}

type CreateInput = {
  productId: string
  warehouseId: string
  manufacturerId?: string | null
  orderType: 'ASSEMBLY' | 'DISASSEMBLY'
  qtyPlanned: number
  scheduledAt?: string | null
  notes?: string | null
  /** Optional order currency for foreign-currency cost lines. Omitted keeps the base-currency / rate-1 defaults. The rate is never typed: it is the fx_rates table rate. */
  currency?: string | null
  /** The rate the form displayed; a different table rate at save is refused (FX_RATE_CHANGED). */
  expectedFxRate?: number
}

export async function createManufacturingOrder(input: CreateInput): Promise<{ success: boolean; error?: string; id?: string }> {
  try {
    await requirePermission('manufacturing')

    // PREFLIGHT ONLY. Re-read and re-validated under the graph lock below, and that read is the one
    // everything downstream uses (o3d-zjsb5.9 round 3). Kept so the ordinary rejections still return
    // a clean message without opening a transaction at all.
    const preflight = await db.product.findUnique({
      where: { id: input.productId },
      select: { type: true, productComponents: { select: { componentId: true } } },
    })
    if (!preflight) return { success: false, error: 'Product not found.' }
    if (preflight.type !== 'BOM') return { success: false, error: 'Product is not a BOM type.' }
    if (preflight.productComponents.length === 0) return { success: false, error: 'Product has no components defined.' }

    if (input.qtyPlanned <= 0) return { success: false, error: 'Quantity must be greater than 0.' }
    // Switch return_condition_check_enabled: quarantine stock is not sellable, so it is never assembled into (or out of) a product.
    if (await readReturnConditionCheckEnabled(db)) {
      const target = await db.warehouse.findUnique({ where: { id: input.warehouseId }, select: { type: true } })
      if (isQuarantineWarehouseType(target?.type)) return { success: false, error: QUARANTINE_PRODUCTION_REFUSAL }
    }

    // Foreign-currency cost lines (o3d-hgcj1): the rate is the central fx_rates table rate or a blocking refusal, never a default of 1.
    const baseCurrency = await getBaseCurrencyCode()
    const fx = await resolveProductionOrderFx(db, {
      currency: input.currency,
      baseCurrency,
      asOf: new Date(),
      expectedFxRate: input.expectedFxRate,
    })
    if (!fx.ok) return { success: false, error: fx.error }

    // Find or create a BOM record for this product.
    //
    // o3d-zjsb5.9 round 2, finding 4: THIS IS A RACE, and the claim introduced it. The previous
    // shape read an unclaimed row and then `update`d it BY ID unconditionally, so two concurrent
    // manufacturing-order requests for DIFFERENT products could both see the same unclaimed row and
    // both claim it — the second silently transferring that Bom from the first product to itself.
    // The unique index cannot catch it: both writes target ONE row and each leaves exactly one
    // claim standing.
    //
    // Two things fix it, and both are needed:
    //   1. every claim path now runs under `COMPONENT_GRAPH_WRITE_LOCK_KEY`, the same lock the CSV
    //      component pass and the editor take, so claims are serialized instead of interleaved.
    //      This path took NO lock at all before, which is why holding it elsewhere did not help;
    //   2. `syncBomRecipeFromProductComponents` makes the adoption a compare-and-set
    //      (`updateMany` with `productId: null` in the predicate) and refuses if it does not affect
    //      exactly one row. That is the belt: it holds even if some future caller forgets the lock.
    //
    // Calling the shared helper rather than hand-rolling the claim also means this path MIRRORS
    // `ProductComponent` into the recipe instead of only seeding it on first create, so raising an
    // order repairs a drifted recipe rather than building against a stale one.
    // o3d-zjsb5.9 round 3: THE LOCK SERIALIZED THE WRITE BUT NOT THE DATA IT WROTE. Round 2 took the
    // graph lock here, which was the right lock — but the product's type and component list were read
    // BEFORE it, outside any transaction. So while this request waited for the lock, an editor or a
    // CSV import could change the recipe, and this action would then write the OLD list into BomItem
    // and raise an order against it; or a type conversion could RETIRE the Bom, and this action would
    // claim and reactivate it for a product that is no longer BOM-typed.
    //
    // Same answer as o3d-8f0p6/#713, which had the same shape with account codes: read and validate
    // INSIDE the transaction, after acquiring the lock, and use THAT read for everything downstream.
    // A snapshot older than the lock describes a state the lock is not protecting.
    const claim = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`

      // THE AUTHORITATIVE READ. Everything below uses this one, never the preflight.
      const locked = await tx.product.findUnique({
        where: { id: input.productId },
        select: {
          sku: true,
          name: true,
          type: true,
          productComponents: { select: { componentId: true, qty: true }, orderBy: { sortOrder: 'asc' } },
        },
      })
      // ABORTED, not adapted. A product that stopped being BOM-typed while we waited must not have
      // its recipe claimed and reactivated, and one whose components were cleared must not have an
      // order raised against an empty recipe.
      if (!locked) return { kind: 'gone' as const }
      if (locked.type !== 'BOM') return { kind: 'not-bom' as const, type: locked.type }
      if (locked.productComponents.length === 0) return { kind: 'no-components' as const }

      const synced = await syncBomRecipeFromProductComponents(tx, {
        productId: input.productId,
        sku: locked.sku,
        productName: locked.name,
        components: locked.productComponents.map((component) => ({
          componentProductId: component.componentId,
          qty: Number(component.qty),
        })),
      })
      // THROWN, NEVER RETURNED (round 6, finding 1). `syncBomRecipeFromProductComponents` has
      // already replaced this parent's `BomItem` rows by the time it can detect a cycle -- it must
      // check the graph it is actually committing, not the one it replaced. So a refusal returned
      // from this callback COMMITS the rejected recipe: the action reports failure and raises no
      // order, while an active cyclic BOM graph is left behind for the planning explosion to walk.
      // Reporting failure while committing the rejected state is worse than either outcome alone.
      //
      // This is the SAME defect I introduced and fixed at the import call site in round 2, missed
      // here because the fix was applied per-site rather than to the shape. The rule is now
      // shape-wide and asserted as such in `tests/products/bom-recipe.test.ts`: a refusal value must
      // never leave a transaction callback that has already written.
      if (synced.kind !== 'written') {
        throw new BomRecipeRefusedError(describeBomRecipeRefusal(synced))
      }

      // THE ORDER IS CREATED IN HERE, under the lock that validated it (round 8, finding 1).
      // Creating it after this transaction committed left a gap: the lock was released, and a
      // concurrent BOM -> SIMPLE conversion could retire the Bom and clear ProductComponent before the
      // insert landed. The order was still created against the retired recipe, and STARTING it then
      // snapshotted the now-empty component list -- assembly with nothing reserved, which is the
      // consequence that actually costs stock.
      //
      // Same boundary as round 4, other side of it. Round 4 moved the READ inside the lock because a
      // snapshot older than the lock describes a state the lock is not protecting; this moves the WRITE
      // inside for the mirror-image reason -- a write landing after the lock is a write nothing
      // protected. Validating under a lock and then acting outside it is not serialization.
      const reference = makeReference()
      const created = await tx.productionOrder.create({
        data: {
          reference,
          orderType: input.orderType,
          bomId: synced.bomId,
          outputProductId: input.productId,
          warehouseId: input.warehouseId,
          manufacturerId: input.manufacturerId || null,
          qtyPlanned: input.qtyPlanned,
          scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
          notes: input.notes || null,
          // A chosen currency writes its code and table rate; none chosen writes the organisation's base currency (rate stays the schema default 1).
          ...productionOrderFxCreateData(fx, baseCurrency),
        },
        select: { id: true },
      })
      return { ...synced, sku: locked.sku, name: locked.name, orderId: created.id, reference }
    })
    if (claim.kind === 'gone') {
      return { success: false, error: 'Product not found.' }
    }
    if (claim.kind === 'not-bom') {
      return {
        success: false,
        error: `This product changed to ${claim.type} while the build order was being raised, so it no `
          + 'longer has a manufacturing recipe. Nothing was created.',
      }
    }
    if (claim.kind === 'no-components') {
      return {
        success: false,
        error: 'This product\'s components were cleared while the build order was being raised. '
          + 'Nothing was created.',
      }
    }
    const { orderId, reference } = claim

    await logActivity({
      entityType: 'PRODUCTION_ORDER',
      entityId: orderId,
      tag: 'manufacturing',
      action: 'created',
      // From the LOCKED read, not the preflight: the activity log must describe the product as it was
      // when the order was actually raised.
      description: `Created ${input.orderType.toLowerCase()} order ${reference} for ${claim.sku} — ${claim.name} (${input.qtyPlanned} units)`,
      metadata: {
        reference, sku: claim.sku, orderType: input.orderType, qty: input.qtyPlanned,
        ...productionOrderFxActivityMetadata(fx),
      },
    })

    revalidatePath('/manufacturing')
    return { success: true, id: orderId }
  } catch (e) {
    await logActivity({
      entityType: 'PRODUCTION_ORDER',
      tag: 'manufacturing',
      action: 'created',
      level: 'ERROR',
      description: `Failed to create manufacturing order: ${e instanceof Error ? e.message : e}`,
    })
    // A refused recipe is an operator-actionable outcome, not an internal failure, and the throw is
    // how it rolled the rejected recipe back (round 6, finding 1). Its own message says what to fix,
    // so it must not be flattened into the generic error.
    if (e instanceof BomRecipeRefusedError) {
      return { success: false, error: `${e.message}. No build order was created.` }
    }
    return { success: false, error: 'Failed to create manufacturing order.' }
  }
}

// ---------------------------------------------------------------------------
// Status changes
// ---------------------------------------------------------------------------

async function assertStockAvailable(
  tx: Prisma.TransactionClient,
  productId: string,
  warehouseId: string,
  qty: number,
  options: { includeReserved?: boolean; requireReserved?: boolean } = {},
) {
  await tx.$queryRaw`
    SELECT "productId", "warehouseId"
    FROM stock_levels
    WHERE "productId" = ${productId}
      AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `
  const stock = await tx.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true, reservedQty: true },
  })
  const quantity = Number(stock?.quantity ?? 0)
  const reservedQty = Number(stock?.reservedQty ?? 0)
  const available = options.includeReserved ? quantity : quantity - reservedQty
  if (!stock || available < qty || (options.requireReserved && reservedQty < qty)) {
    throw new Error(`Insufficient stock for product ${productId} in warehouse ${warehouseId}`)
  }
}

async function reserveAvailableStock(
  tx: Prisma.TransactionClient,
  productId: string,
  warehouseId: string,
  qty: number,
) {
  await tx.stockLevel.upsert({
    where: { productId_warehouseId: { productId, warehouseId } },
    create: { productId, warehouseId, quantity: 0, reservedQty: 0 },
    update: {},
  })
  await tx.$queryRaw`
    SELECT "productId", "warehouseId"
    FROM stock_levels
    WHERE "productId" = ${productId}
      AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `
  const stock = await tx.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true, reservedQty: true },
  })
  const available = Number(stock?.quantity ?? 0) - Number(stock?.reservedQty ?? 0)
  if (available < qty) {
    throw new Error(`Insufficient stock for product ${productId} in warehouse ${warehouseId}`)
  }
  await tx.stockLevel.update({
    where: { productId_warehouseId: { productId, warehouseId } },
    data: { reservedQty: { increment: qty } },
  })
}

export async function updateManufacturingOrderStatus(
  id: string,
  status: ProductionOrderStatus,
  // audit-wght: actual produced quantity for an ASSEMBLY completion (yield loss).
  // Defaults to the planned quantity; ignored for non-COMPLETED / disassembly.
  actualQtyProduced?: number,
): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('manufacturing')
    // Initial read for post-tx logging (non-authoritative — the tx re-reads under lock)
    const orderPreview = await db.productionOrder.findUnique({
      where: { id },
      select: {
        reference: true,
        status: true,
        orderType: true,
        outputProductId: true,
        warehouseId: true,
        qtyPlanned: true,
        componentSnapshot: true,
        outputProduct: {
          select: {
            sku: true,
            productComponents: {
              select: { componentId: true, qty: true },
            },
          },
        },
        manufacturingCostLines: {
          select: { description: true, amountBase: true, accountCode: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    })
    if (!orderPreview) return { success: false, error: 'Order not found.' }
    // Switch return_condition_check_enabled: quarantine stock is not sellable, so a production order there is never started or completed
    // (an order created before the warehouse became quarantine can still be cancelled).
    if ((status === 'IN_PROGRESS' || status === 'COMPLETED') && await isQuarantineTargetWarehouse(db, orderPreview.warehouseId)) {
      return { success: false, error: QUARANTINE_PRODUCTION_REFUSAL }
    }

    const now = new Date()
    const isAssembly = orderPreview.orderType === 'ASSEMBLY'
    // Surface skip reason post-tx (set inside the tx). Lets us log a
    // readable warning without holding the tx open.
    let manufacturingJournalSkipReason: string | null = null
    // o3d-j625 r3 (Codex HIGH 1 family): the enqueue's answer, out of the transaction the same way the
    // skip reason is. A HOLDER, not a `let`: a `let` assigned only inside the callback is narrowed to
    // `never` by TypeScript, which makes every later read of it unable to observe anything at all.
    const manufacturingJournalOutcome: { outcome?: EnqueueOutcomeLike; chartConnector?: string | null } = {}
    let disassemblyFallback = null as { recoveredLayerCount: number } | null
    // audit-wght: the quantity actually booked into stock at completion — the
    // ASSEMBLY actual (yield loss) when supplied, else the planned quantity.
    let producedQty = Number(orderPreview.qtyPlanned)
    // audit-77d1: hoisted out of the disassembly block so the order-update below
    // (outside the assembly/disassembly branches) can persist the fallback flag.
    let equalSplitOverheadUsed = false
    // audit-H6: the components actually consumed/recovered at COMPLETED (snapshot
    // when present, else live BOM), captured out of the tx so post-tx activity
    // logs and stock-sync report exactly what changed — not a since-edited BOM.
    let completedComponents: ProductionOrderComponentSnapshot | { componentId: string; qty: Prisma.Decimal }[] = []

    // When completing: execute stock movements in a transaction
    if (status === 'COMPLETED') {
      await db.$transaction(async (tx) => {
        // Lock the production order row and re-read inside the tx to
        // prevent concurrent completion from duplicating stock mutations.
        await tx.$queryRaw`SELECT id FROM production_orders WHERE id = ${id} FOR UPDATE`
        const order = await tx.productionOrder.findUnique({
          where: { id },
          select: {
            reference: true,
            status: true,
            orderType: true,
            completedAt: true,
            outputProductId: true,
            warehouseId: true,
            qtyPlanned: true,
            componentSnapshot: true,
            outputProduct: {
              select: {
                sku: true,
                productComponents: {
                  select: { componentId: true, qty: true },
                },
              },
            },
            manufacturingCostLines: {
              select: { id: true, description: true, amountBase: true, accountCode: true },
              orderBy: { sortOrder: 'asc' },
            },
          },
        })
        if (!order) throw new Error('Order not found')
        const completionDecision = evaluateProductionOrderCompletion(order.status)
        if (!completionDecision.allowed) throw new Error(completionDecision.error)
        if (completionDecision.action === 'already-completed') return

        const qtyPlanned = Number(order.qtyPlanned)
        // audit-H6: use the snapshot frozen at IN_PROGRESS, not the live BOM, so
        // a mid-production component edit can't change what is consumed/recovered
        // or strand the reservation. Completion now requires IN_PROGRESS
        // (DRAFT->complete is blocked, scjz.32), so the live-BOM fallback only
        // covers legacy orders started before audit-H6 added componentSnapshot.
        // 8fo0: honour the frozen snapshot strictly (audit-H6). Three cases:
        //  - DB NULL: legacy order (pre-audit-H6) — fall back to the live BOM.
        //  - empty array []: a REAL frozen snapshot of ZERO components (an empty BOM
        //    snapshots [] at IN_PROGRESS start). Use it as-is (consume/recover
        //    nothing). Do NOT fall back to the live BOM — a BOM edited after the
        //    order started would otherwise be silently consumed/recovered with no
        //    reservation backing it (the disassembly path has no per-component
        //    reservation gate, so the live-BOM fallback was the sharpest leak).
        //  - present but not a clean array of {componentId, qty>0}: CORRUPT. Hard-
        //    error rather than silently consuming the wrong components.
        const rawSnapshot = order.componentSnapshot
        let components: ProductionOrderComponentSnapshot | typeof order.outputProduct.productComponents
        if (rawSnapshot == null) {
          components = order.outputProduct.productComponents
        } else if (Array.isArray(rawSnapshot)) {
          const parsedSnapshot = parseProductionOrderComponentSnapshot(rawSnapshot)
          if (parsedSnapshot == null && rawSnapshot.length > 0) {
            throw new Error('This production order has a frozen component snapshot that is present but malformed; refusing to fall back to the live BOM. Resolve the snapshot data before completing this order.')
          }
          components = parsedSnapshot ?? []
        } else {
          throw new Error('This production order has a frozen component snapshot that is present but malformed; refusing to fall back to the live BOM. Resolve the snapshot data before completing this order.')
        }
        completedComponents = components
        const wasInProgress = order.status === 'IN_PROGRESS'
        const costLayerReceivedAt = manufacturingCostLayerReceivedAt({
          orderType: order.orderType,
          completedAt: order.completedAt,
          transitionAt: now,
        })
        const totalManufacturingCostBase = order.manufacturingCostLines.reduce(
          (sum, line) => sum.add(new Prisma.Decimal(line.amountBase)),
          new Prisma.Decimal(0),
        )

        if (isAssembly) {
          // ASSEMBLY: deduct components (and release reservation), add output product.
          // audit-wght: book the ACTUAL produced quantity (yield loss) into stock +
          // the output cost layer; component consumption below stays at the planned
          // BOM, so the full run cost capitalises into the fewer good units.
          // 6077: this is a deliberate YIELD-LOSS model, NOT partial completion.
          // actualQtyProduced < qtyPlanned means "made fewer good units from the
          // full materials" (scrap/defects), so the full planned BOM is consumed by
          // design. Stopping early without consuming materials is not expressible
          // here — the operator cancels or keeps the order In Progress instead (the
          // completion dialog documents this). Do NOT scale component consumption to
          // actual without adding an explicit partial-completion workflow + scrap field.
          const outputResolution = resolveAssemblyOutputQty({ qtyPlanned, actualQtyProduced })
          if ('error' in outputResolution) throw new Error(outputResolution.error)
          const outputQty = outputResolution.qty
          producedQty = outputQty
          let totalAssemblyCostBase = new Prisma.Decimal(0)
          const assemblySourceLines: Array<{
            sourceProductId: string
            sourceCostLayerId: string
            qty: Prisma.Decimal
            unitCostBase: Prisma.Decimal
            totalCostBase: number
          }> = []
          // Shared stock lock order: take every component row in ("productId","warehouseId") order up front; the per-component locks below re-take held rows.
          await lockStockLevels(tx, components.map((comp) => comp.componentId), [order.warehouseId])
          for (const comp of components) {
            const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
            // 8fo0: two COMPLEMENTARY gates, not redundant — keep both. This one
            // validates aggregate reserved-qty (requireReserved, by product+warehouse
            // — not scoped to this order) + stock_levels availability;
            // consumeFifoLayersStrict below is the cost-layer consumption authority.
            // They guard distinct invariants and fail CLOSED if stock_levels and
            // cost_layers ever disagree (better than consuming against a single
            // source that the other contradicts).
            await assertStockAvailable(tx, comp.componentId, order.warehouseId, totalQty, {
              includeReserved: wasInProgress,
              requireReserved: wasInProgress,
            })
            const consumed = await consumeFifoLayersStrict(tx, comp.componentId, order.warehouseId, totalQty)
            totalAssemblyCostBase = totalAssemblyCostBase.add(consumed.totalCost)
            assemblySourceLines.push(...consumed.consumed.map((entry) => ({
              sourceProductId: comp.componentId,
              sourceCostLayerId: entry.costLayerId,
              qty: entry.qty,
              unitCostBase: entry.unitCostBase,
              totalCostBase: entry.qty.mul(entry.unitCostBase).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
            })))

            // Deduct component stock + release reservation if was in progress
            await tx.stockLevel.update({
              where: { productId_warehouseId: { productId: comp.componentId, warehouseId: order.warehouseId } },
              data: {
                quantity: { decrement: totalQty },
                ...(wasInProgress ? { reservedQty: { decrement: totalQty } } : {}),
              },
            })

            // Record PRODUCTION_OUT movement + its COGS evidence. The outbound
            // evidence guard (stock_movements_reporting_evidence_guard) requires
            // a cogs_entries row per outbound movement, so the consumed FIFO
            // layers must be written as cogs_entries against this movement — not
            // only as output cost-layer source lines.
            const outMovement = await tx.stockMovement.create({
              data: {
                type: 'PRODUCTION_OUT',
                productId: comp.componentId,
                fromWarehouseId: order.warehouseId,
                qty: totalQty,
                ...buildStockMovementValueFieldsFromConsumed(consumed.consumed, totalQty),
                note: `${order.reference}: consumed for ${order.outputProduct.sku}`,
                referenceType: 'ProductionOrder',
                referenceId: id,
              },
              select: { id: true },
            })
            if (consumed.consumed.length > 0) {
              await tx.cogsEntry.createMany({
                data: consumed.consumed.map((entry) => cogsEntryDataFromConsumed(outMovement.id, entry)),
              })
            }
          }

          // Add output product stock (ACTUAL produced quantity).
          await tx.stockLevel.upsert({
            where: { productId_warehouseId: { productId: order.outputProductId, warehouseId: order.warehouseId } },
            create: { productId: order.outputProductId, warehouseId: order.warehouseId, quantity: outputQty },
            update: { quantity: { increment: outputQty } },
          })
          // Fold per-run manufacturing overhead (labour, machine, utilities,
          // etc.) into the output cost layer alongside the consumed component
          // costs. Spread the FULL run cost across the ACTUAL produced units, so
          // yield loss raises the per-unit cost rather than vanishing.
          const outputTotalCostBase = totalAssemblyCostBase.add(totalManufacturingCostBase)
          // 8fo0 (split to lxv6, deferred): the PRODUCTION_IN movement below stores
          // the EXACT outputTotalCostBase, but the layer can only hold a 6dp per-unit
          // cost, so qty*round6(unitCost) may differ from the exact total by a
          // sub-penny residual. This is the inherent 6dp cost-layer storage limit
          // (same class as scjz.12); fixing it needs an engine-level exact-value
          // change across ALL layers, not a manufacturing-local tweak.
          const outputLayerId = await createCostLayer(tx, {
            productId: order.outputProductId,
            warehouseId: order.warehouseId,
            qty: outputQty,
            unitCostBase: outputTotalCostBase.div(new Prisma.Decimal(outputQty)).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
            productionOrderId: id,
            isOpeningStock: false,
            receivedAt: costLayerReceivedAt,
          })
          await addCostLayerSourceLines(tx, outputLayerId, assemblySourceLines)

          // Record PRODUCTION_IN movement (ACTUAL produced quantity).
          await tx.stockMovement.create({
            data: {
              type: 'PRODUCTION_IN',
              productId: order.outputProductId,
              toWarehouseId: order.warehouseId,
              qty: outputQty,
              ...buildStockMovementValueFieldsFromTotal({
                qty: outputQty,
                totalValueBase: outputTotalCostBase,
              }),
              note: `${order.reference}: assembled ${outputQty} units`,
              referenceType: 'ProductionOrder',
              referenceId: id,
            },
          })
        } else {
          // DISASSEMBLY: deduct output product (and release reservation), add components
          // Shared stock lock order: take the output row and every component row in ("productId","warehouseId") order up front, so this cannot
          // cycle against an assembly (which locks its components in that order) when the output is itself a component. A component row that
          // does not exist yet is created by the later upsert, as before.
          await lockStockLevels(tx, [order.outputProductId, ...components.map((comp) => comp.componentId)], [order.warehouseId])
          await assertStockAvailable(tx, order.outputProductId, order.warehouseId, qtyPlanned, {
            includeReserved: wasInProgress,
            requireReserved: wasInProgress,
          })
          const recoveredCost = await consumeFifoLayersStrict(tx, order.outputProductId, order.warehouseId, qtyPlanned)
          const totalRecoveredCostBase = recoveredCost.consumed.reduce(
            (sum, entry) => sum.add(entry.qty.mul(entry.unitCostBase)),
            new Prisma.Decimal(0),
          )
          // Manufacturing overhead capitalises onto the recovered
          // component cost layers. Two strategies:
          //   - Proportional (totalRecoveredCostBase > 0): each component
          //     gets a share = its allocatedCost / totalRecoveredCostBase.
          //   - Equal-split fallback (totalRecoveredCostBase === 0, i.e.
          //     the assembled stock had zero-cost layers): distribute the
          //     overhead equally across components so the layers carry the
          //     debit that the journal posts to Inventory. Without this
          //     fallback the journal would over-state Inventory relative
          //     to the layer-derived stock value.
          const useEqualSplitOverhead = totalRecoveredCostBase.eq(0) && components.length > 0
          equalSplitOverheadUsed = useEqualSplitOverhead
          const equalSplitOverheadPerComponent = useEqualSplitOverhead
            ? totalManufacturingCostBase.div(new Prisma.Decimal(components.length))
            : new Prisma.Decimal(0)
          const proportionalScaleFactor = totalRecoveredCostBase.gt(0)
            ? totalRecoveredCostBase.add(totalManufacturingCostBase).div(totalRecoveredCostBase)
            : new Prisma.Decimal(1)
          const recoveryPlan = await buildDisassemblyRecoveryPlan(
            tx,
            recoveredCost.consumed,
            components,
            order.warehouseId,
            qtyPlanned,
          )
          if (recoveryPlan.usedLegacyFallback) {
            disassemblyFallback = { recoveredLayerCount: recoveryPlan.recoveredLayerCount }
          }
          await tx.stockLevel.update({
            where: { productId_warehouseId: { productId: order.outputProductId, warehouseId: order.warehouseId } },
            data: {
              quantity: { decrement: qtyPlanned },
              ...(wasInProgress ? { reservedQty: { decrement: qtyPlanned } } : {}),
            },
          })

          // PRODUCTION_OUT for the disassembled output + its required COGS
          // evidence (see the assembly branch above for why cogs_entries — not
          // just cost-layer source lines — must be written for outbound movements).
          const disassembleOutMovement = await tx.stockMovement.create({
            data: {
              type: 'PRODUCTION_OUT',
              productId: order.outputProductId,
              fromWarehouseId: order.warehouseId,
              qty: qtyPlanned,
              ...buildStockMovementValueFieldsFromConsumed(recoveredCost.consumed, qtyPlanned),
              note: `${order.reference}: disassembled ${qtyPlanned} units`,
              referenceType: 'ProductionOrder',
              referenceId: id,
            },
            select: { id: true },
          })
          if (recoveredCost.consumed.length > 0) {
            await tx.cogsEntry.createMany({
              data: recoveredCost.consumed.map((entry) => cogsEntryDataFromConsumed(disassembleOutMovement.id, entry)),
            })
          }

          for (const comp of components) {
            const plannedRecovery = recoveryPlan.entries.find((entry) => entry.componentId === comp.componentId)
            const totalQty = plannedRecovery?.totalQty ?? calculateRequiredComponentQty(comp, qtyPlanned)
            const baseAllocatedCost = plannedRecovery?.totalCostBase ?? new Prisma.Decimal(0)
            const allocatedCost = useEqualSplitOverhead
              ? baseAllocatedCost.add(equalSplitOverheadPerComponent)
              : baseAllocatedCost.mul(proportionalScaleFactor)
            const recoveredUnitCost = totalQty.gt(0)
              ? allocatedCost.div(totalQty).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP)
              : new Prisma.Decimal(0)
            // Recovery cost is a hard inventory valuation input; fail loudly
            // rather than writing a non-finite cost marker into cost layers.
            if (!recoveredUnitCost.isFinite()) {
              throw new Error(`Recovered unit cost is not finite for component ${comp.componentId}`)
            }
            const totalQtyNumber = manufacturingQtyBoundaryNumber(totalQty)

            await tx.stockLevel.upsert({
              where: { productId_warehouseId: { productId: comp.componentId, warehouseId: order.warehouseId } },
              create: { productId: comp.componentId, warehouseId: order.warehouseId, quantity: totalQtyNumber },
              update: { quantity: { increment: totalQtyNumber } },
            })
            const componentLayerId = await createCostLayer(tx, {
              productId: comp.componentId,
              warehouseId: order.warehouseId,
              qty: totalQtyNumber,
              unitCostBase: recoveredUnitCost.toNumber(),
              productionOrderId: id,
              receivedAt: costLayerReceivedAt,
            })
            // Cost-layer source-line provenance so a later landed-cost change on the
            // disassembled OUTPUT layer propagates into this recovered component layer
            // (scjz.27). The equal-split-overhead path (zero-cost output) previously
            // wrote no source lines, leaving the recovered layers invisible to
            // propagateLandedCostToOutputs and permanently understated; it now writes
            // equal-share lines carrying zero value, which propagation fills in when
            // the output is later revalued.
            const provenanceShare = disassemblyProvenanceShare({
              baseAllocatedCostBase: baseAllocatedCost,
              totalRecoveredCostBase,
              useEqualSplitOverhead,
              componentCount: components.length,
            })
            if (provenanceShare) {
              await addCostLayerSourceLines(tx, componentLayerId, recoveredCost.consumed.map((entry) => ({
                sourceProductId: order.outputProductId,
                sourceCostLayerId: entry.costLayerId,
                qty: entry.qty.mul(provenanceShare),
                unitCostBase: entry.unitCostBase,
                totalCostBase: entry.qty.mul(entry.unitCostBase).mul(provenanceShare),
              })))
            }

            await tx.stockMovement.create({
              data: {
                type: 'PRODUCTION_IN',
                productId: comp.componentId,
                toWarehouseId: order.warehouseId,
                qty: totalQtyNumber,
                ...buildStockMovementValueFields({ qty: totalQtyNumber, unitCostBase: recoveredUnitCost }),
                note: `${order.reference}: recovered from disassembly of ${order.outputProduct.sku}`,
                referenceType: 'ProductionOrder',
                referenceId: id,
              },
            })
          }
        }

        // Queue manufacturing-overhead accounting journal IN-TX so the
        // journal is durable atomically with the cost layers + status flip.
        // Components moving from one inventory SKU to another (assembly) or
        // the reverse (disassembly) net to zero on the Inventory account, so
        // the journal only needs to capture the overhead leg:
        //   DR Inventory       (assembled output / recovered components)
        //   CR Manufacturing Overhead (per-line account, default from settings)
        // Each cost line lands on its own credit row so labour/machine/etc.
        // can post to distinct accounts. Idempotency key prevents double-
        // posting if completion is retried.
        const journalTotalBase = order.manufacturingCostLines.reduce(
          (sum, line) => sum + Number(line.amountBase),
          0,
        )
        if (journalTotalBase > 0) {
          // o3d-j625 r4 (SWEEP 1): the chart FIRST, then the posting verdict asked OF IT. This used to ask
          // `isAccountingSyncTypeEnabled` (a resolution of the active connector) and then read the chart
          // (a second one), so the gate and the account codes could be about two different connectors.
          // A retired chart is an OWED posting: recorded as a refusal and reported after the commit by
          // the same channel a declined enqueue uses, never a silent skip.
          const settings = await getAccountingSettings()
          const journalVerdict = await accountingPostingVerdictForChart(settings.connector, 'MANUFACTURING_JOURNAL')
          // review M-2: carried out of the transaction, so the post-commit report names the chart.
          manufacturingJournalOutcome.chartConnector = settings.connector
          if (journalVerdict.verdict === 'chart-retired') {
            manufacturingJournalOutcome.outcome = { queued: false, reason: 'refused', connector: journalVerdict.chartConnector }
          }
          const shouldPostJournal = journalVerdict.verdict === 'post'
          if (shouldPostJournal) {
            const defaultOverheadAccount = settings.manufacturingOverheadAccount
            const inventoryAccount = settings.inventoryAccount
            if (!inventoryAccount) {
              throw new Error('Cannot complete production order with manufacturing costs: configure Inventory account in Settings.')
            }
            const directionLabel = isAssembly ? 'assembly' : 'disassembly'
            const reference = `MFG: ${order.reference}`
            const narration = `Manufacturing overhead — ${directionLabel} of ${order.outputProduct.sku} (${Number(order.qtyPlanned)} units)`
            // Build credit rows. Track separately whether any line was
            // dropped due to a missing account so the DR can be balanced
            // — never let an unbalanced journal through.
            let creditTotalRounded = 0
            let missingAccount = false
            const defaultedCostLineIds: string[] = []
            const creditLines: Array<{ accountCode: string; description: string; credit: number }> = []
            // Stored overrides are credited by this journal, so each must still be the configured Manufacturing
            // Overhead account. A line stored under another code (an earlier edit, or a mapping that has since
            // changed) stops the completion rather than posting to a caller-chosen account.
            const stray = findDisallowedOverheadOverride(order.manufacturingCostLines, defaultOverheadAccount)
            if (stray) throw new Error(`Cannot complete production order: ${overheadOverrideRefusal(stray, defaultOverheadAccount)}`)
            for (const costLine of order.manufacturingCostLines) {
              const account = costLine.accountCode || defaultOverheadAccount
              const amount = roundCurrency(Number(costLine.amountBase))
              if (amount <= 0) continue
              if (!account) { missingAccount = true; break }
              if (!costLine.accountCode) defaultedCostLineIds.push(costLine.id)
              creditLines.push({ accountCode: account, description: costLine.description, credit: amount })
              creditTotalRounded += amount
            }
            if (missingAccount) {
              throw new Error('Cannot complete production order with manufacturing costs: configure default Manufacturing Overhead account in Settings or set an account override on each cost line.')
            } else if (creditLines.length === 0) {
              manufacturingJournalSkipReason = 'no positive-amount cost lines.'
            } else {
              const debitTotal = roundCurrency(creditTotalRounded)
              const lines: Array<{ accountCode: string; description: string; debit?: number; credit?: number }> = [
                { accountCode: inventoryAccount, description: `Manufacturing overhead capitalised (${order.outputProduct.sku})`, debit: debitTotal },
                ...creditLines,
              ]
              if (defaultedCostLineIds.length > 0) {
                await tx.manufacturingCostLine.updateMany({
                  where: { id: { in: defaultedCostLineIds } },
                  data: { accountCode: defaultOverheadAccount },
                })
              }
              await queueAccountingSyncTx(tx, {
                type: 'MANUFACTURING_JOURNAL',
                referenceType: 'ProductionOrder',
                referenceId: id,
                // o3d-j625 r2: every line of this journal is `settings.*` — `settings.inventoryAccount`
                // on the debit, and `settings.manufacturingOverheadAccount` as the fallback account on
                // each credit line (and written BACK onto the cost lines just above, which makes the
                // attribution durable rather than incidental). The transaction that encloses this
                // consumes components, creates output cost layers and recovers disassembly cost first,
                // so the window between the chart read and the enqueue spans the whole completion.
                chartConnector: settings.connector,
                idempotencyKey: `MFG_JOURNAL:${id}:${stableHash({
                  completedAt: now.toISOString(),
                  lines,
                })}`,
                payload: {
                  date: businessDateYmd(now),
                  reference,
                  narration,
                  lines,
                },
                // o3d-j625 r3 (Codex HIGH 1 family) — THE ANSWER, CAPTURED. The return value was
                // discarded entirely and the same transaction then completed the order
                // (`status, completedAt, qtyProduced`) having ALREADY rewritten the cost lines'
                // `accountCode`s: the MO closed with overhead capitalised in IMS and no journal in the
                // ledger, reported as a success. There is already a post-commit reporting channel here
                // for the SKIPPED case (`manufacturingJournalSkipReason`); a decline uses the same one.
                reportOutcome: (outcome) => { manufacturingJournalOutcome.outcome = outcome },
              })
            }
          }
        }

        // Update order status and qtyProduced. audit-77d1: persist whether the
        // disassembly used EITHER approximate-cost fallback so the MO detail can
        // flag that the per-component cost split is approximate:
        //   - disassemblyFallback (recoveryPlan.usedLegacyFallback): recovered cost
        //     layers lacked source lines, so cost was allocated by residual basis;
        //   - useEqualSplitOverhead: zero recoverable cost, so manufacturing
        //     overhead was split equally across components.
        await tx.productionOrder.update({
          where: { id },
          data: { status, completedAt: now, qtyProduced: producedQty, usedDisassemblyFallback: disassemblyFallback !== null || equalSplitOverheadUsed },
        })
      })

      // o3d-j625 r3 (Codex HIGH 1 family): and the DECLINED case, which had no channel at all.
      if (manufacturingJournalOutcome.outcome && postingIsOwed(manufacturingJournalOutcome.outcome)) {
        await reportPostingNotQueued({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: id,
          action: 'manufacturing_journal_not_queued',
          // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
          kind: 'manufacturing_journal',
          posting: `the manufacturing overhead journal for ${orderPreview.reference}`,
          committed: 'the production order is COMPLETE in IMS and its overhead is capitalised into the output cost',
          remedy:
            'Inventory in the ledger does not carry the capitalised overhead and the overhead accounts '
            + 'have not been relieved. Post the journal by hand.',
          outcome: manufacturingJournalOutcome.outcome,
          // review M-2: the chart WAS in scope here; r4 left it out and the inbox rendered "none",
          // which reads as "no connector was on" rather than "nobody wrote it down".
          metadata: { chartConnector: manufacturingJournalOutcome.chartConnector ?? null, productionOrderId: id },
        })
      }

      // Surface the journal-skipped warning post-tx if needed (set inside tx)
      if (manufacturingJournalSkipReason) {
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: id,
          tag: 'manufacturing',
          level: 'WARNING',
          action: 'manufacturing_journal_skipped',
          description: `Skipped manufacturing-overhead journal for ${orderPreview.reference}: ${manufacturingJournalSkipReason}`,
        })
      }

      if (disassemblyFallback) {
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: id,
          tag: 'manufacturing',
          level: 'WARNING',
          action: 'disassembly_recovery_fallback',
          description: `${orderPreview.reference}: disassembly used average-cost fallback for ${disassemblyFallback.recoveredLayerCount} recovered layer(s) due to incomplete source-line provenance`,
          metadata: { recoveredLayerCount: disassemblyFallback.recoveredLayerCount, moReference: orderPreview.reference },
        })
      }

      // Log individual stock movements (fire-and-forget, after transaction).
      // audit-H6: log the components actually consumed/recovered (completedComponents
      // = snapshot when present), so the audit log matches the tx, not a since-edited BOM.
      const qtyPlanned = Number(orderPreview.qtyPlanned)
      if (isAssembly) {
        for (const comp of completedComponents) {
          const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
          await logActivity({
            entityType: 'STOCK_ADJUSTMENT',
            entityId: comp.componentId,
            tag: 'stock',
            action: 'production_out',
            description: `${orderPreview.reference}: consumed ${totalQty} units of component for ${orderPreview.outputProduct.sku} assembly`,
            metadata: { movementType: 'PRODUCTION_OUT', qty: totalQty, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
          })
        }
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: orderPreview.outputProductId,
          tag: 'stock',
          action: 'production_in',
          description: `${orderPreview.reference}: produced ${producedQty} units of ${orderPreview.outputProduct.sku}`,
          metadata: { movementType: 'PRODUCTION_IN', qty: producedQty, plannedQty: qtyPlanned, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
        })
      } else {
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: orderPreview.outputProductId,
          tag: 'stock',
          action: 'production_out',
          description: `${orderPreview.reference}: disassembled ${qtyPlanned} units of ${orderPreview.outputProduct.sku}`,
          metadata: { movementType: 'PRODUCTION_OUT', qty: qtyPlanned, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
        })
        for (const comp of completedComponents) {
          const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
          await logActivity({
            entityType: 'STOCK_ADJUSTMENT',
            entityId: comp.componentId,
            tag: 'stock',
            action: 'production_in',
            description: `${orderPreview.reference}: recovered ${totalQty} units from disassembly of ${orderPreview.outputProduct.sku}`,
            metadata: { movementType: 'PRODUCTION_IN', qty: totalQty, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
          })
        }
      }
    } else if (status === 'IN_PROGRESS') {
      const qtyPlanned = Number(orderPreview.qtyPlanned)
      // The components actually reserved + snapshotted — read fresh under the
      // lock below, then reused for the post-tx reservation logging so logs
      // match what was reserved/frozen.
      let startedComponents: ProductionOrderComponentSnapshot = []
      // Reserve inside the same locked transaction as the status transition.
      await db.$transaction(async (tx) => {
        // THE GRAPH LOCK FIRST, then the order row (round 8, finding 1, second half).
        //
        // The order row lock alone does not stop an editor or an import changing the recipe while this
        // start runs, and STARTING is where the damage lands: the snapshot frozen here is what
        // completion consumes, so an empty one means an assembly that reserves nothing and then
        // consumes nothing while producing output. Taking the same lock the recipe writers take is what
        // makes the read below authoritative rather than merely fresh.
        //
        // ORDER MATTERS: graph lock OUTERMOST, then row locks -- the same order `import.ts` and
        // `products.ts` use. Acquiring the row first and the graph lock second would make this the
        // reverse-order pair that #715 r3 was raised for, and two paths that disagree about lock order
        // deadlock under exactly the concurrency they were added to survive.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`
        await tx.$queryRaw`SELECT id FROM production_orders WHERE id = ${id} FOR UPDATE`
        const lockedOrder = await tx.productionOrder.findUnique({
          where: { id },
          select: { status: true },
        })
        if (!lockedOrder) throw new Error('Order not found')
        const startDecision = evaluateProductionOrderStart(lockedOrder.status)
        if (!startDecision.allowed) throw new Error(startDecision.error)

        // audit-H6: read the BOM FRESH under the lock — not the pre-lock
        // orderPreview — so the reserved set and the persisted snapshot are
        // both the BOM as of the transaction, with no edit race between them.
        const liveComponents = await tx.productComponent.findMany({
          where: { productId: orderPreview.outputProductId },
          select: { componentId: true, qty: true },
        })
        const componentSnapshot: ProductionOrderComponentSnapshot = liveComponents.map(
          (comp) => ({ componentId: comp.componentId, qty: Number(comp.qty) }),
        )

        // STILL ELIGIBLE? Creation validated this, but starting is a SEPARATE act with its own gap, and
        // a build order can sit in DRAFT for days while the catalogue changes underneath it. Refusing
        // here fails closed and is recoverable -- fix the recipe, start again -- whereas proceeding
        // freezes an empty snapshot onto the order and every later step trusts it.
        const lockedProduct = await tx.product.findUnique({
          where: { id: orderPreview.outputProductId },
          select: { type: true, sku: true },
        })
        if (!lockedProduct) throw new Error('The product this order builds no longer exists.')
        if (lockedProduct.type !== 'BOM') {
          throw new Error(
            `${lockedProduct.sku} is no longer a manufactured (BOM) product — it is now `
            + `${lockedProduct.type}, so it has no recipe to build. Nothing was reserved and the order `
            + 'was not started.',
          )
        }
        if (componentSnapshot.length === 0) {
          throw new Error(
            `${lockedProduct.sku} has no components, so starting this order would reserve nothing and `
            + 'then assemble from an empty recipe. Restore its components and start the order again. '
            + 'Nothing was reserved.',
          )
        }
        startedComponents = componentSnapshot

        if (isAssembly) {
          // Shared stock lock order: all component rows in ("productId","warehouseId") order up front, whatever the BOM order.
          await lockStockLevels(tx, componentSnapshot.map((comp) => comp.componentId), [orderPreview.warehouseId])
          for (const comp of componentSnapshot) {
            const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
            await reserveAvailableStock(tx, comp.componentId, orderPreview.warehouseId, totalQty)
          }
        } else {
          await reserveAvailableStock(tx, orderPreview.outputProductId, orderPreview.warehouseId, qtyPlanned)
        }
        // Freeze the requirements onto the order. Completion and cancellation
        // read this snapshot, not the live BOM.
        await tx.productionOrder.update({
          where: { id },
          data: { status, startedAt: now, componentSnapshot },
        })
      })

      // Log stock reservations
      if (isAssembly) {
        for (const comp of startedComponents) {
          const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
          await logActivity({
            entityType: 'STOCK_ADJUSTMENT',
            entityId: comp.componentId,
            tag: 'stock',
            action: 'reserved',
            description: `${orderPreview.reference}: reserved ${totalQty} units of component for ${orderPreview.outputProduct.sku} assembly`,
            metadata: { qty: totalQty, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
          })
        }
      } else {
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: orderPreview.outputProductId,
          tag: 'stock',
          action: 'reserved',
          description: `${orderPreview.reference}: reserved ${qtyPlanned} units of ${orderPreview.outputProduct.sku} for disassembly`,
          metadata: { qty: qtyPlanned, warehouseId: orderPreview.warehouseId, moReference: orderPreview.reference },
        })
      }
    } else if (status === 'CANCELLED') {
      const cancellationDecision = evaluateProductionOrderCancellation(orderPreview.status)
      if (!cancellationDecision.allowed) throw new Error(cancellationDecision.error)
      if (cancellationDecision.action !== 'release-reservations') {
        await db.$transaction(async (tx) => {
          // Same order as the cost edit: lock the order row first, then touch its cost lines. Without it an
          // edit holding the lock could write lines after this delete and leave them on a cancelled order.
          await tx.$queryRaw`SELECT id FROM production_orders WHERE id = ${id} FOR UPDATE`
          const lockedOrder = await tx.productionOrder.findUnique({ where: { id }, select: { status: true } })
          if (!lockedOrder) throw new Error('Order not found')
          const lockedDecision = evaluateProductionOrderCancellation(lockedOrder.status)
          if (!lockedDecision.allowed) throw new Error(lockedDecision.error)
          // Started since the read above: it holds reservations now, which this path does not release.
          if (lockedDecision.action !== 'cancel-without-reservations') {
            throw new Error('The production order was started while it was being cancelled. Try again to cancel it and release its stock.')
          }
          await tx.manufacturingCostLine.deleteMany({ where: { productionOrderId: id } })
          await tx.productionOrder.update({ where: { id }, data: { status } })
        })
      } else {
        const qtyPlanned = Number(orderPreview.qtyPlanned)
        // Release reservations when cancelling an in-progress order.
        await db.$transaction(async (tx) => {
          // Lock + re-check under the lock so two concurrent cancels can't both
          // release and drive reservedQty negative.
          await tx.$queryRaw`SELECT id FROM production_orders WHERE id = ${id} FOR UPDATE`
          const lockedOrder = await tx.productionOrder.findUnique({
            where: { id },
            select: { status: true, componentSnapshot: true },
          })
          if (!lockedOrder) throw new Error('Order not found')
          const lockedDecision = evaluateProductionOrderCancellation(lockedOrder.status)
          // Completed or cancelled by a concurrent request since the read above: refused, nothing to release.
          if (!lockedDecision.allowed) throw new Error(lockedDecision.error)
          if (lockedDecision.action !== 'release-reservations') {
            throw new Error('The production order changed while it was being cancelled. Reload it and try again.')
          }
          // audit-H6: release exactly what was reserved by reading the frozen
          // snapshot (under the lock), not the live BOM which may have changed.
          const releaseComponents = parseProductionOrderComponentSnapshot(lockedOrder.componentSnapshot)
            ?? orderPreview.outputProduct.productComponents
          if (isAssembly) {
            for (const comp of releaseComponents) {
              const totalQty = manufacturingQtyBoundaryNumber(calculateRequiredComponentQty(comp, qtyPlanned))
              await tx.stockLevel.update({
                where: { productId_warehouseId: { productId: comp.componentId, warehouseId: orderPreview.warehouseId } },
                data: { reservedQty: { decrement: totalQty } },
              })
            }
          } else {
            await tx.stockLevel.update({
              where: { productId_warehouseId: { productId: orderPreview.outputProductId, warehouseId: orderPreview.warehouseId } },
              data: { reservedQty: { decrement: qtyPlanned } },
            })
          }
          await tx.manufacturingCostLine.deleteMany({ where: { productionOrderId: id } })
          await tx.productionOrder.update({ where: { id }, data: { status } })
        })

        // Log reservation release
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: id,
          tag: 'stock',
          action: 'reservation_released',
          description: `${orderPreview.reference}: released stock reservations due to cancellation`,
          metadata: { moReference: orderPreview.reference, warehouseId: orderPreview.warehouseId },
        })
      }
    } else {
      // Only start, complete and cancel exist. Any other target is refused, so a finished order cannot be reopened and completed again.
      throw new Error('A production order can only be started, completed or cancelled.')
    }

    const qtyPlannedLog = Number(orderPreview.qtyPlanned)
    // audit-wght: report the actual produced quantity (assembly yield) in the log.
    const yieldNote = status === 'COMPLETED' && isAssembly && producedQty !== qtyPlannedLog
      ? ` (planned ${qtyPlannedLog})`
      : ''
    const actionDesc = status === 'COMPLETED'
      ? `Completed ${orderPreview.reference} — ${isAssembly ? 'assembled' : 'disassembled'} ${producedQty} units${yieldNote} of ${orderPreview.outputProduct.sku}, stock updated`
      : `Updated ${orderPreview.reference} status to ${status}`

    await logActivity({
      entityType: 'PRODUCTION_ORDER',
      entityId: id,
      tag: 'manufacturing',
      action: 'status_changed',
      description: actionDesc,
      metadata: status === 'COMPLETED' ? { orderType: orderPreview.orderType, qty: producedQty, plannedQty: qtyPlannedLog, sku: orderPreview.outputProduct.sku } : undefined,
    })

    revalidatePath('/manufacturing')
    revalidatePath(`/manufacturing/${id}`)
    revalidatePath('/inventory')
    revalidatePath('/stock-control')
    try {
      // audit-H6 / 8fo0: on completion, sync exactly the components actually
      // consumed/recovered (the frozen snapshot set — which may legitimately be
      // empty for a zero-component frozen order; honour that rather than re-reading
      // the live BOM). For other transitions no component stock changed, so fall
      // back to the live BOM list (unchanged behaviour).
      const syncComponentIds = status === 'COMPLETED'
        ? completedComponents.map((comp) => comp.componentId)
        : orderPreview.outputProduct.productComponents.map((comp) => comp.componentId)
      await enqueueStockSync(
        [orderPreview.outputProductId, ...syncComponentIds],
        'IMS_CHANGE',
      )
    } catch (syncError) {
      console.error(syncError)
    }
    return { success: true }
  } catch (e) {
    const message = toInventoryConstraintMessage(e, 'Failed to update status.')
    await logActivity({
      entityType: 'PRODUCTION_ORDER',
      entityId: id,
      tag: 'manufacturing',
      action: 'status_changed',
      level: 'ERROR',
      description: `Failed to update manufacturing order status: ${message}`,
    })
    return { success: false, error: message }
  }
}

// ---------------------------------------------------------------------------
// Get single order detail
// ---------------------------------------------------------------------------

export type ManufacturingOrderDetail = {
  id: string
  reference: string
  orderType: string
  status: string
  productId: string
  productSku: string
  productName: string
  productBarcode: string | null
  productMpn: string | null
  productImageUrl: string | null
  warehouseId: string
  warehouseName: string
  warehouseCode: string
  manufacturerId: string | null
  manufacturerName: string | null
  manufacturerEmail: string | null
  usedDisassemblyFallback: boolean
  qtyPlanned: number
  qtyProduced: number
  scheduledAt: string | null
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  notes: string | null
  currency: string
  fxRateToBase: number
  components: {
    componentId: string
    componentSku: string
    componentName: string
    componentBarcode: string | null
    componentMpn: string | null
    componentImageUrl: string | null
    qtyPerUnit: number
    requiredQty: number
    stockOnHand: number | null
    reservedQty: number | null
    availableForOrder: number | null
    shortageQty: number | null
  }[]
  manufacturingCostLines: ManufacturingCostLineRow[]
  /** True when the caller lacks inventory.prices: the overhead cost lines are withheld (empty). */
  costsHidden: boolean
}

export async function getManufacturingOrder(id: string): Promise<ManufacturingOrderDetail | null> {
  const session = await requireInternalUser()
  // Manufacturing overhead (labour, machine, ...) is a cost figure: Warehouse and Read-only run the floor without seeing it.
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const o = await db.productionOrder.findUnique({
    where: { id },
    select: {
      id: true,
      reference: true,
      orderType: true,
      status: true,
      qtyPlanned: true,
      qtyProduced: true,
      scheduledAt: true,
      startedAt: true,
      completedAt: true,
      createdAt: true,
      notes: true,
      currency: true,
      fxRateToBase: true,
      componentSnapshot: true,
      usedDisassemblyFallback: true,
      outputProduct: {
        select: {
          id: true,
          sku: true,
          name: true,
          barcode: true,
          mpn: true,
          imageUrl: true,
          parent: { select: { imageUrl: true } },
          productComponents: {
            select: {
              componentId: true,
              qty: true,
              component: { select: { sku: true, name: true, barcode: true, mpn: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
            },
            orderBy: { sortOrder: 'asc' },
          },
        },
      },
      warehouse: { select: { id: true, name: true, code: true } },
      manufacturer: { select: { id: true, name: true, email: true } },
      // Not read at all without inventory.prices.
      ...(canSeeCosts ? { manufacturingCostLines: {
        select: { id: true, description: true, amountForeign: true, amountBase: true, accountCode: true, sortOrder: true },
        orderBy: { sortOrder: 'asc' as const },
      } } : {}),
    },
  })
  if (!o) return null
  const costLines = 'manufacturingCostLines' in o ? (o.manufacturingCostLines as Array<{ id: string; description: string; amountForeign: unknown; amountBase: unknown; accountCode: string | null; sortOrder: number }>) : []

  // audit-H6: a started order's reservation/consumption is governed by the frozen
  // snapshot, not the live BOM. Display the snapshot's components/quantities so the
  // detail view's required/shortage figures match what was actually reserved. Fall
  // back to the live BOM when there is no snapshot (order never started).
  const snapshot = parseProductionOrderComponentSnapshot(o.componentSnapshot)
  const liveComponentById = new Map(o.outputProduct.productComponents.map((c) => [c.componentId, c]))
  type ComponentMeta = { sku: string; name: string; barcode: string | null; mpn: string | null; imageUrl: string | null }
  let effectiveComponents: Array<{ componentId: string; qtyPerUnit: number; meta: ComponentMeta | null }>
  if (snapshot) {
    // Snapshot components removed from the live BOM still need metadata for display.
    const missingIds = snapshot.filter((s) => !liveComponentById.has(s.componentId)).map((s) => s.componentId)
    const extraMeta = missingIds.length > 0
      ? await db.product.findMany({
          where: { id: { in: missingIds } },
          select: { id: true, sku: true, name: true, barcode: true, mpn: true, imageUrl: true, parent: { select: { imageUrl: true } } },
        })
      : []
    const extraById = new Map(extraMeta.map((p) => [p.id, p]))
    effectiveComponents = snapshot.map((s) => {
      const live = liveComponentById.get(s.componentId)
      const extra = extraById.get(s.componentId)
      const meta: ComponentMeta | null = live
        ? { sku: live.component.sku, name: live.component.name, barcode: live.component.barcode, mpn: live.component.mpn, imageUrl: live.component.imageUrl ?? live.component.parent?.imageUrl ?? null }
        : extra
          ? { sku: extra.sku, name: extra.name, barcode: extra.barcode, mpn: extra.mpn, imageUrl: extra.imageUrl ?? extra.parent?.imageUrl ?? null }
          : null
      return { componentId: s.componentId, qtyPerUnit: s.qty, meta }
    })
  } else {
    effectiveComponents = o.outputProduct.productComponents.map((c) => ({
      componentId: c.componentId,
      qtyPerUnit: Number(c.qty),
      meta: { sku: c.component.sku, name: c.component.name, barcode: c.component.barcode, mpn: c.component.mpn, imageUrl: c.component.imageUrl ?? c.component.parent?.imageUrl ?? null },
    }))
  }

  const componentIds = effectiveComponents.map((c) => c.componentId)
  const componentStock = componentIds.length > 0
    ? await db.stockLevel.findMany({
        where: {
          warehouseId: o.warehouse.id,
          productId: { in: componentIds },
        },
        select: { productId: true, quantity: true, reservedQty: true },
      })
    : []
  const stockByProductId = new Map(componentStock.map((s) => [s.productId, s]))
  const includeReservedForThisOrder = o.orderType === 'ASSEMBLY' && o.status === 'IN_PROGRESS'
  const plannedQty = Number(o.qtyPlanned)

  return {
    id: o.id,
    reference: o.reference,
    orderType: o.orderType,
    status: o.status,
    productId: o.outputProduct.id,
    productSku: o.outputProduct.sku,
    productName: o.outputProduct.name,
    productBarcode: o.outputProduct.barcode,
    productMpn: o.outputProduct.mpn,
    productImageUrl: o.outputProduct.imageUrl ?? o.outputProduct.parent?.imageUrl ?? null,
    warehouseId: o.warehouse.id,
    warehouseName: o.warehouse.name,
    warehouseCode: o.warehouse.code,
    manufacturerId: o.manufacturer?.id ?? null,
    manufacturerName: o.manufacturer?.name ?? null,
    manufacturerEmail: o.manufacturer?.email ?? null,
    qtyPlanned: Number(o.qtyPlanned),
    qtyProduced: Number(o.qtyProduced),
    scheduledAt: o.scheduledAt?.toISOString() ?? null,
    startedAt: o.startedAt?.toISOString() ?? null,
    completedAt: o.completedAt?.toISOString() ?? null,
    createdAt: o.createdAt.toISOString(),
    notes: o.notes,
    usedDisassemblyFallback: o.usedDisassemblyFallback,
    currency: o.currency,
    fxRateToBase: Number(o.fxRateToBase),
    components: effectiveComponents.map((c) => {
      const qtyPerUnit = c.qtyPerUnit
      const requiredQty = qtyPerUnit * plannedQty
      const stock = stockByProductId.get(c.componentId)
      const stockOnHand = Number(stock?.quantity ?? 0)
      const reservedQty = Number(stock?.reservedQty ?? 0)
      const availableForOrder = includeReservedForThisOrder ? stockOnHand : stockOnHand - reservedQty
      return {
        componentId: c.componentId,
        componentSku: c.meta?.sku ?? c.componentId,
        componentName: c.meta?.name ?? '(component removed from BOM)',
        componentBarcode: c.meta?.barcode ?? null,
        componentMpn: c.meta?.mpn ?? null,
        componentImageUrl: c.meta?.imageUrl ?? null,
        qtyPerUnit,
        requiredQty,
        stockOnHand,
        reservedQty,
        availableForOrder,
        shortageQty: Math.max(0, requiredQty - availableForOrder),
      }
    }),
    costsHidden: !canSeeCosts,
    manufacturingCostLines: costLines.map((l) => ({
      id: l.id,
      description: l.description,
      amountForeign: Number(l.amountForeign),
      amountBase: Number(l.amountBase),
      accountCode: l.accountCode,
      sortOrder: l.sortOrder,
    })),
  }
}

// ---------------------------------------------------------------------------
// Manufacturing cost lines (per-run overhead: labour, machine, etc.)
// ---------------------------------------------------------------------------

export type ManufacturingCostLineRow = {
  id: string
  description: string
  amountForeign: number
  amountBase: number
  accountCode: string | null
  sortOrder: number
}

export type ManufacturingCostLineInput = {
  description: string
  amountForeign: number
  accountCode?: string | null
}

export async function getManufacturingCostLines(productionOrderId: string): Promise<ManufacturingCostLineRow[]> {
  // Cost lines are cost figures: same permission that guards writing them (updateManufacturingCostLines), so Warehouse is refused.
  await requirePermission('manufacturing')
  await requirePermission('inventory.prices')
  const rows = await db.manufacturingCostLine.findMany({
    where: { productionOrderId },
    orderBy: { sortOrder: 'asc' },
    select: { id: true, description: true, amountForeign: true, amountBase: true, accountCode: true, sortOrder: true },
  })
  return rows.map((r) => ({
    id: r.id,
    description: r.description,
    amountForeign: Number(r.amountForeign),
    amountBase: Number(r.amountBase),
    accountCode: r.accountCode,
    sortOrder: r.sortOrder,
  }))
}

/**
 * Recalculates the unit cost on cost layers produced by this production
 * order to reflect the current sum of manufacturingCostLines, and posts
 * COGS reclass entries on layers that have been (partially) consumed.
 *
 * Mirror of recalculateDirectLandedCosts but simpler: there's at most one
 * output cost layer for assembly; for disassembly the overhead is split
 * across recovered-component layers proportionally to their original
 * (component-only) base cost from CostLayerSourceLine.
 *
 * Must be called inside a transaction. Returns the net COGS delta in
 * base currency so the caller can queue a reclass journal post-tx.
 */
async function recalculateManufacturingCostLayers(
  tx: Prisma.TransactionClient,
  productionOrderId: string,
  // Per-edit-run nonce, generated by the caller so the shipment COGS_REVERSAL here
  // and the companion MANUFACTURING_RECLASS journal share ONE nonce — an A→B→A
  // cost edit must post (or dedup) both together, never just one (cogs-audit scjz.33).
  recalcRunId: string,
  /**
   * o3d-j625 r4 (SWEEP 1): the chart the companion MANUFACTURING_RECLASS is built from, handed to the
   * shipment COGS refresh so its COGS_REVERSAL rows and its batch-ownership decision are about the SAME
   * connector as the reclass that nets their delta. `null` = no reclass chart (not posting): the refresh
   * then reads its own, once.
   */
  reclassChart: AccountingSettings | null,
): Promise<{ cogsDeltaBase: number; inventoryDeltaBase: number }> {
  const po = await tx.productionOrder.findUnique({
    where: { id: productionOrderId },
    select: {
      status: true,
      qtyProduced: true,
      manufacturingCostLines: { select: { amountBase: true } },
    },
  })
  if (!po || po.status !== 'COMPLETED') return { cogsDeltaBase: 0, inventoryDeltaBase: 0 }

  const currentMfgCost = po.manufacturingCostLines.reduce(
    (sum, line) => addMoney(sum, line.amountBase),
    toDecimal(0),
  )

  // o3d-nrl4 PR A (Codex HIGH on #729): LOCK THE OUTPUT LAYERS BEFORE READING THEIR SOURCE-LINE TOTALS.
  // `base` below is the sum of `cost_layer_source_lines.totalCostBase`, which landed-cost PROPAGATION bumps
  // (and bumps the output layer with) while holding this very layer. Reading the totals first and locking
  // at the first `costLayer.update` lets a propagation commit in between: this recompute then resumes with
  // the OLD total and overwrites the uplift while the revaluation's journal stays committed.
  // Same statement shape as the revaluation scope lock's step 6 (ascending id, FOR NO KEY UPDATE), so the
  // two queue on the same rows. Order this transaction establishes: production_orders (taken by the caller)
  // -> cost_layers (these) -> snapshot child rows. A production order is not a row the revaluation takes, and
  // this transaction takes no transfer or purchase order, so it cannot be a link in a cycle with
  // 2a -> 2b-2d -> 6 (see lib/domain/wms/transfer-asn-lock-order.ts). Everything is READ after this line.
  // ACC-H14: the edit now propagates into every layer hanging off the output layers (transfer destinations,
  // later production runs), exactly as a landed-cost revaluation does, so it takes the SAME scope lock in the
  // same order (transfers, then the layers of the closure, ascending). The production order is held by the
  // caller and no revaluation takes one, so there is no cycle. The statement below then re-locks what is held.
  const outputLayerRows = await tx.costLayer.findMany({ where: { productionOrderId }, select: { id: true } })
  if (outputLayerRows.length > 0) {
    await lockLandedCostRevaluationScope(tx, { rootLayerIds: outputLayerRows.map((row) => row.id) })
  }
  await tx.$queryRaw`SELECT id FROM cost_layers WHERE production_order_id = ${productionOrderId} ORDER BY id FOR NO KEY UPDATE`

  const layers = await tx.costLayer.findMany({
    where: { productionOrderId },
    select: {
      id: true,
      receivedQty: true,
      remainingQty: true,
      unitCostBase: true,
      sourceLines: { select: { totalCostBase: true } },
    },
  })
  if (layers.length === 0) return { cogsDeltaBase: 0, inventoryDeltaBase: 0 }

  const layerInfos = layers.map((l) => ({
    id: l.id,
    receivedQty: toDecimal(l.receivedQty),
    remainingQty: toDecimal(l.remainingQty),
    oldUnitCostBase: toDecimal(l.unitCostBase),
    base: l.sourceLines.reduce((sum, sl) => addMoney(sum, sl.totalCostBase), toDecimal(0)),
  }))
  const recomputed = recomputeManufacturingUnitCosts(
    layerInfos.map(({ id, receivedQty, base }) => ({ id, receivedQty, base })),
    currentMfgCost,
  )
  const oldByLayer = new Map(layerInfos.map((l) => [l.id, l]))
  // One effective timestamp per recompute run for the revaluation event log (blq0).
  const revaluedAt = new Date()

  let netCogsDeltaBase = toDecimal(0)
  let netInventoryDeltaBase = toDecimal(0)
  for (const r of recomputed) {
    const li = oldByLayer.get(r.layerId)
    if (!li) continue
    const unitDelta = subtractMoney(r.newUnitCostBase, li.oldUnitCostBase)
    if (unitDelta.abs().lt('0.000001')) continue

    await tx.costLayer.update({
      where: { id: li.id },
      data: { unitCostBase: r.newUnitCostBase },
    })
    await recordCostLayerRevaluation(tx, {
      costLayerId: li.id,
      oldUnitCostBase: li.oldUnitCostBase,
      newUnitCostBase: r.newUnitCostBase,
      effectiveAt: revaluedAt,
      reason: 'manufacturing_recompute',
    })

    // ACC-H14: see splitManufacturingRevaluation. Units that were transferred, returned or re-used are NOT
    // sold, so they are excluded from the COGS leg exactly as the landed-cost revaluation excludes them.
    const consumedQty = li.receivedQty.sub(li.remainingQty)
    const exclusionsNeeded = consumedQty.gt(0)
    const zero = toDecimal(0)
    const returnedQty = exclusionsNeeded ? await getReturnedQtyForCostLayer(tx, li.id) : zero
    const transferredQty = exclusionsNeeded ? await getTransferConsumedQtyForCostLayer(tx, li.id) : zero
    const manufacturingConsumedQty = exclusionsNeeded ? await getManufacturingConsumedQtyForCostLayer(tx, li.id) : zero
    const reversalConsumedQty = exclusionsNeeded ? await getReversalConsumedQtyForCostLayer(tx, li.id) : zero

    await updateSnapshotsForCostLayerChange(tx, li.id, r.newUnitCostBase)
    // Units of this layer on an IN_TRANSIT transfer have no destination layer for propagation to reach; the dispatch
    // snapshot just rewritten is what the later receipt is valued from. Their share is already in the Inventory leg
    // below (it is everything that is not sold), so the journal needs nothing more; the mirror row is what lets the
    // in-transit valuation carry the same amount from now on (the landed-cost revaluation's own residue rule).
    await capitaliseInTransitResidue(tx, defaultLandedCostServiceDeps, li.id, unitDelta, consumedQty)
    const shipmentRefresh = await refreshShipmentCogsForCostLayerChange(tx, li.id, {
      recalcRunId,
      // BOTH, and they are about different things: the chart this recompute resolved ONCE (o3d-j625 r4,
      // so every connector question in the refresh is asked of one chart) and the context c08y names in a
      // below-zero refusal. Neither replaces the other.
      ...(reclassChart ? { accountingSettings: reclassChart } : {}),
      revaluationContext: { source: 'manufacturing_recompute', operation: 'recompute_production_order', productionOrderId },
    })
    // audit-3aph: the shipment path owns the sold-finished-goods COGS revaluation
    // (COGS_REVERSAL now / daily batch later), so it is removed from the reclass COGS leg to avoid
    // double-posting COGS for sold units — and, ACC-H14, ADDED to the Inventory leg, because that path
    // credits Inventory for it. The split keeps the two legs summing to the whole edit.
    const split = splitManufacturingRevaluation({
      unitDelta: toDecimal(unitDelta),
      receivedQty: li.receivedQty,
      remainingQty: li.remainingQty,
      returnedQty,
      transferredQty,
      manufacturingConsumedQty,
      reversalConsumedQty,
      shipmentOwnedDelta: toDecimal(shipmentRefresh.cogsRevaluationDelta),
    })
    netCogsDeltaBase = addMoney(netCogsDeltaBase, split.cogsDelta)
    // Whole edit on this layer; Inventory is taken as this less the COGS leg once the downstream legs are in.
    netInventoryDeltaBase = addMoney(netInventoryDeltaBase, split.cogsDelta.add(split.inventoryDelta))
    // ACC-H14: the units this edit moved on (transferred, re-used as a component) are carried by LAYERS that hang
    // off this one. Their cost, their snapshots and the COGS of any of them already sold follow the same path a
    // landed-cost revaluation takes. Each downstream layer reports the COGS it still owes net of what its own
    // shipments post; that joins the COGS leg here, and Inventory stays the balance of the whole edit, so the
    // journal equals the overhead credit however deep the chain goes.
    await propagateLandedCostToOutputs(
      tx,
      defaultLandedCostServiceDeps,
      li.id,
      unitDelta,
      (downstreamCogsDelta) => { netCogsDeltaBase = addMoney(netCogsDeltaBase, downstreamCogsDelta) },
      new Set<string>(),
      0,
      recalcRunId,
      revaluedAt,
      { source: 'manufacturing_recompute', operation: 'recompute_production_order', productionOrderId },
      // The reclass journal's own chart: every downstream COGS_REVERSAL and ownership decision is about it.
      reclassChart,
    )
    await refreshSalesOrderLineCogsForCostLayerChange(tx, li.id)
  }

  return {
    cogsDeltaBase: roundQuantity(netCogsDeltaBase, 6).toNumber(),
    inventoryDeltaBase: roundQuantity(subtractMoney(netInventoryDeltaBase, netCogsDeltaBase), 6).toNumber(),
  }
}

/**
 * Replace the manufacturing cost lines on a production order. If the
 * order is COMPLETED, this also recalculates the produced cost layers
 * and queues a reclass journal that captures both the consumed-units
 * COGS delta and the remaining-inventory delta.
 *
 * Negative amounts are rejected — the journal model assumes overhead
 * lines are non-negative debits to inventory; a credit-style adjustment
 * should be modelled as a separate journal.
 */
export async function updateManufacturingCostLines(
  productionOrderId: string,
  lines: ManufacturingCostLineInput[],
): Promise<{ success: boolean; error?: string; warning?: string }> {
  try {
    await requirePermission('manufacturing')
    // Cost lines set unit costs and, on a completed order, queue a ledger journal: warehouse staff run
    // the floor but do not price or post. Same permission that guards product cost prices.
    await requirePermission('inventory.prices')

    const po = await db.productionOrder.findUnique({
      where: { id: productionOrderId },
      select: { id: true, reference: true, status: true, fxRateToBase: true, outputProductId: true },
    })
    if (!po) return { success: false, error: 'Production order not found.' }
    if (po.status === 'CANCELLED') return { success: false, error: 'Cannot edit manufacturing cost lines on a cancelled production order.' }

    const parsed = parseManufacturingCostLines(lines, po.fxRateToBase)
    if (!parsed.success) return { success: false, error: parsed.error }
    const cleaned = parsed.lines

    let cogsDeltaBase = 0
    let inventoryDeltaBase = 0
    let oldTotal = 0
    let newTotal = 0
    let cleanedForWrite = cleaned

    // o3d-j625 r3 (Codex HIGH 1 family): see the holder note above.
    const reclassOutcome: { outcome?: EnqueueOutcomeLike; chartConnector?: string | null } = {}
    await db.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM production_orders WHERE id = ${productionOrderId} FOR UPDATE`,
      )
      // THE STATUS THIS TRANSACTION ACTS ON IS THE ONE READ UNDER THE ROW LOCK. `po.status` above was read
      // before the lock, so a completion (or cancel) that committed in between would leave this edit
      // recalculating, or skipping the recalculation and the journal, for a state the order no longer has.
      const lockedOrder = await tx.productionOrder.findUnique({ where: { id: productionOrderId }, select: { status: true } })
      if (!lockedOrder) throw new Error('Production order not found.')
      if (lockedOrder.status === 'CANCELLED') throw new Error('Cannot edit manufacturing cost lines on a cancelled production order.')
      const lockedStatus = lockedOrder.status
      const existing = await tx.manufacturingCostLine.findMany({
        where: { productionOrderId },
        select: { amountBase: true, accountCode: true },
        orderBy: { sortOrder: 'asc' },
      })
      oldTotal = existing.reduce((s, l) => s + Number(l.amountBase), 0)
      newTotal = cleaned.reduce((s, l) => s + l.amountBase, 0)

      // o3d-j625 r4 (SWEEP 1): chart first, verdict asked OF IT — see the completion journal above. A
      // retired chart is recorded as a refusal and reported after the commit.
      const reclassChart = lockedStatus === 'COMPLETED' ? await getAccountingSettings() : null
      const reclassVerdict = reclassChart
        ? await accountingPostingVerdictForChart(reclassChart.connector, 'MANUFACTURING_RECLASS')
        : null
      // review M-2: same — the chart, out to the report.
      reclassOutcome.chartConnector = reclassChart?.connector ?? null
      if (reclassVerdict?.verdict === 'chart-retired') {
        reclassOutcome.outcome = { queued: false, reason: 'refused', connector: reclassVerdict.chartConnector }
      }
      const shouldPostReclass = reclassVerdict?.verdict === 'post'
      const settings = shouldPostReclass ? reclassChart : null
      if (shouldPostReclass && settings?.manufacturingOverheadAccount) {
        cleanedForWrite = cleaned.map((line) => (
          line.amountBase > 0 && !line.accountCode
            ? { ...line, accountCode: settings.manufacturingOverheadAccount }
            : line
        ))
      }
      // A per-line account override is credited by the reclass journal, so it is not a free-text field: when this
      // edit posts, an override must be the Manufacturing Overhead account the SAME chart configures. Checked here,
      // against the chart the reclass is built from, by throwing so the cost-line write rolls back with it.
      if (shouldPostReclass && settings) {
        const stray = findDisallowedOverheadOverride(cleanedForWrite, settings.manufacturingOverheadAccount)
        if (stray) throw new Error(`Cannot update completed manufacturing costs: ${overheadOverrideRefusal(stray, settings.manufacturingOverheadAccount)}`)
      }
      const overheadAccountDeltas = settings
        ? buildOverheadAccountDeltas(existing, cleanedForWrite, settings.manufacturingOverheadAccount)
        : { deltas: new Map<string, number>(), missingAccount: false }
      if (shouldPostReclass && overheadAccountDeltas.missingAccount) {
        throw new Error('Cannot update completed manufacturing costs: configure default Manufacturing Overhead account in Settings or set an account override on each cost line.')
      }

      await tx.manufacturingCostLine.deleteMany({ where: { productionOrderId } })
      if (cleanedForWrite.length > 0) {
        await tx.manufacturingCostLine.createMany({
          data: cleanedForWrite.map((l) => ({
            productionOrderId,
            description: l.description,
            amountForeign: l.amountForeign,
            amountBase: l.amountBase,
            accountCode: l.accountCode,
            sortOrder: l.sortOrder,
          })),
        })
      }

      // If completed, recalc produced cost layers + downstream snapshots,
      // then queue the reclass journal IN-TX so the cost-layer change and
      // the GL post are durable atomically.
      if (lockedStatus === 'COMPLETED') {
        // One nonce per cost-edit run, shared by the shipment COGS_REVERSAL (inside
        // the recalc) and the MANUFACTURING_RECLASS key below, so an A→B→A edit
        // posts/dedups both together (cogs-audit scjz.33).
        const recalcRunId = randomUUID()
        const deltas = await recalculateManufacturingCostLayers(tx, productionOrderId, recalcRunId, reclassChart)
        cogsDeltaBase = deltas.cogsDeltaBase
        inventoryDeltaBase = deltas.inventoryDeltaBase

        const totalDeltaBase = roundSix(cogsDeltaBase + inventoryDeltaBase)
        if (shouldPostReclass) {
          const journalLines: JournalLine[] = []

          const pushLine = (account: string, deltaSigned: number, role: 'capitalisation' | 'overhead-credit') => {
            const abs = roundCurrency(Math.abs(deltaSigned))
            if (abs < 0.005) return
            // Capitalisation accounts (Inventory, COGS) take a DR on a
            // positive delta. Overhead accounts take a CR on a positive
            // delta (mirroring the original completion journal).
            const isDebit = role === 'capitalisation' ? deltaSigned > 0 : deltaSigned < 0
            journalLines.push({
              accountCode: account,
              description: `Manufacturing-cost reclass (${po.reference})`,
              ...(isDebit ? { debit: abs } : { credit: abs }),
            })
          }

          const hasCapitalDelta = Math.abs(inventoryDeltaBase) >= 0.005 || Math.abs(cogsDeltaBase) >= 0.005
          if (hasCapitalDelta) {
            if (!settings || !settings.inventoryAccount || !settings.cogsAccount) {
              throw new Error('Cannot update completed manufacturing costs: configure Inventory and COGS accounts in Settings.')
            }
            // ACC-H14: the credit side (overhead) is posted per account at 2dp, so the Inventory leg is
            // taken as what balances it AFTER the COGS leg is rounded, rather than rounded on its own — three
            // independently rounded legs can drift a cent or two apart and that used to be refused as an
            // "unbalanced reclass journal". The two figures agree to within a rounding step by construction
            // (the split is exact); a larger gap is a real inconsistency and is still refused below.
            const cogsRounded = Math.abs(cogsDeltaBase) < 0.005 ? 0 : roundCurrency(cogsDeltaBase)
            const overheadNet = roundCurrency(
              [...overheadAccountDeltas.deltas.values()].reduce(
                (sum, delta) => sum + (Math.abs(delta) < 0.005 ? 0 : Math.sign(delta) * roundCurrency(Math.abs(delta))),
                0,
              ),
            )
            const inventoryBalancing = roundCurrency(overheadNet - cogsRounded)
            const inventoryForJournal = Math.abs(inventoryBalancing - inventoryDeltaBase) < 0.05
              ? inventoryBalancing
              : inventoryDeltaBase
            pushLine(settings.inventoryAccount, inventoryForJournal, 'capitalisation')
            pushLine(settings.cogsAccount, cogsRounded, 'capitalisation')
          }

          for (const [account, delta] of [...overheadAccountDeltas.deltas.entries()].sort(([a], [b]) => compareAccountCodes(a, b))) {
            pushLine(account, delta, 'overhead-credit')
          }

          // Sanity-check the balance — guard against rounding drift
          // producing an unbalanced journal that Xero/QB will reject.
          const debitSum = journalLines.reduce((s, l) => s + (l.debit ?? 0), 0)
          const creditSum = journalLines.reduce((s, l) => s + (l.credit ?? 0), 0)
          if (Math.abs(debitSum - creditSum) >= 0.01) {
            throw new Error(`Cannot update completed manufacturing costs: rounding produced an unbalanced reclass journal (DR ${debitSum.toFixed(2)} vs CR ${creditSum.toFixed(2)}).`)
          } else if (journalLines.length > 0) {
            const reclassIdempotencyKey = `MFG_RECLASS:${productionOrderId}:${stableHash({
              old: existing.map((line) => ({
                amountBase: Number(line.amountBase).toFixed(4),
                accountCode: line.accountCode ?? '',
              })),
              next: cleanedForWrite.map((line) => ({
                amountBase: line.amountBase.toFixed(4),
                accountCode: line.accountCode ?? '',
              })),
              cogsDeltaBase,
              inventoryDeltaBase,
              recalcRunId,
            })}`
            // ONE date for the journal and its COGS sub-ledger row: two clock reads could straddle London midnight and date them a day apart.
            const reclassDate = businessDateYmd(new Date())
            const reclassQueued = await queueAccountingSyncTx(tx, {
              type: 'MANUFACTURING_RECLASS',
              referenceType: 'ProductionOrder',
              referenceId: productionOrderId,
              // o3d-j625 r2: `settings.inventoryAccount` and `settings.cogsAccount` are the
              // capitalisation legs and the overhead legs are the cost lines' own stored
              // `accountCode`s — which were themselves defaulted from `settings
              // .manufacturingOverheadAccount` when the order completed.
              //
              // `settings` is read exactly when `shouldPostReclass` is true and this whole block is
              // inside `if (shouldPostReclass)`, so the `null` arm is unreachable. Written as a fallback
              // rather than a `!` assertion because the two facts are three nested blocks apart — and
              // `null` is the fail-closed answer anyway: it writes nothing instead of posting a reclass
              // whose chart nobody read.
              chartConnector: settings?.connector ?? null,
              idempotencyKey: reclassIdempotencyKey,
              payload: {
                date: reclassDate,
                reference: `MFG-RECLASS: ${po.reference}`,
                narration: `Reclass for retro manufacturing-cost change on ${po.reference} — overhead ${oldTotal.toFixed(2)} → ${newTotal.toFixed(2)}, total delta ${totalDeltaBase >= 0 ? '+' : ''}${totalDeltaBase.toFixed(4)} (COGS ${cogsDeltaBase.toFixed(4)} / Inventory ${inventoryDeltaBase.toFixed(4)})`,
                lines: journalLines,
              },
              // o3d-j625 r3 (Codex HIGH 1 family): the answer. Discarded, while the retro cost change it
              // compensates for was persisted by this same transaction and an INFO log written saying
              // the cost lines had been updated.
              reportOutcome: (outcome) => { reclassOutcome.outcome = outcome },
            })
            // The reclass journal's COGS leg moves the GL COGS account, so it gets its own COGS sub-ledger row, written in the
            // same transaction and ONLY when the journal was actually queued (a declined or shadowed enqueue must not be
            // mirrored). The amount is the signed COGS leg exactly as posted (`cogsRounded`, 2dp: a DR on a positive delta),
            // keyed by the journal's own key, so a retry records once. No posting key changes.
            const cogsAccountCode = settings?.cogsAccount
            if (reclassQueued && cogsAccountCode && journalLines.some((line) => line.accountCode === cogsAccountCode)) {
              const cogsLegSigned = journalLines
                .filter((line) => line.accountCode === cogsAccountCode)
                .reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0)
              await recordCogsSubledgerMovement(tx, {
                sourceType: 'MANUFACTURING_RECLASS',
                sourceRef: productionOrderId,
                idempotencyKey: reclassIdempotencyKey,
                baseDelta: roundCurrency(cogsLegSigned),
                journalDate: reclassDate,
              })
            }
          }
        }
      }

      await tx.activityLog.create({
        data: {
          entityType: 'STOCK_ADJUSTMENT',
          entityId: productionOrderId,
          tag: 'manufacturing',
          level: 'INFO',
          action: 'manufacturing_cost_lines_updated',
          description: `Updated manufacturing cost lines for ${po.reference}: ${cleaned.length} line(s), total ${newTotal.toFixed(2)} (was ${oldTotal.toFixed(2)})`,
          metadata: { productionOrderId, lineCount: cleaned.length, oldTotalBase: oldTotal, newTotalBase: newTotal, cogsDeltaBase, inventoryDeltaBase },
        },
      })
    }, { maxWait: 5000, timeout: 20000 })

    if (reclassOutcome.outcome && postingIsOwed(reclassOutcome.outcome)) {
      await reportPostingNotQueued({
        entityType: 'STOCK_ADJUSTMENT',
        entityId: productionOrderId,
        action: 'manufacturing_reclass_not_queued',
        // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
        kind: 'manufacturing_reclass',
        posting: `the manufacturing reclass journal for production order ${productionOrderId}`,
        committed: 'the retrospective manufacturing-cost change is saved in IMS',
        remedy:
          'The compensating reclass is NOT in the ledger, so COGS and inventory there still reflect the '
          + 'old cost. Post it by hand.',
        outcome: reclassOutcome.outcome,
        // review M-2: the reclass chart was in scope (`reclassChart`), and was not recorded.
        metadata: { chartConnector: reclassOutcome.chartConnector ?? null, productionOrderId },
      })
    }

    revalidatePath('/manufacturing')
    revalidatePath(`/manufacturing/${productionOrderId}`)

    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}
