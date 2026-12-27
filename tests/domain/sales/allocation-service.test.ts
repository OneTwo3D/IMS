import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// o3d-0i5y r9 — THE ORPHANED-ALLOCATION REVERSAL IS A JOURNAL, so the only assertion worth making
// about it is the AMOUNT it posts. `@/lib/accounting` is the connector-agnostic enqueue the
// allocator reaches for (dynamically, at call time, which is why registering the mock here works);
// capturing it gives the tests below the journal lines production would have written, rather than a
// plan-level proxy that cannot tell £16 from £36.
type QueuedAccountingSync = {
  type: string
  referenceType: string
  referenceId: string
  /**
   * o3d-i0o6: the PIN — the ledger the caller says this row must be written under, or undefined
   * where the caller leaves the enqueue to resolve the active connector for itself. The double
   * below reproduces that choice faithfully, because reproducing it is the only way a test can
   * observe a credit being queued against a connector its proof was not made on.
   */
  connector?: string
  refusalKindOverride?: string
  payload: {
    _reversalToken?: string
    lines?: Array<{ accountCode: string; debit?: number; credit?: number }>
  }
}

/** The row as the enqueue WROTE it, carrying the connector it was actually written under. */
type WrittenAccountingSync = QueuedAccountingSync & {
  connector: string
  // The ledger-standing columns the verification reads with the row: a real queue writes PENDING; the producer-side hold writes a
  // CANCELLED / HELD_SHADOW row carrying the same token.
  status: string
  externalTransactionId: string | null
  abandonedBeforeRemoteCall: boolean | null
  settlementBasis: string | null
}

/** Every enqueue ATTEMPT, whether or not it ended up writing a row. */
const queuedAccountingSyncs: QueuedAccountingSync[] = []

/**
 * The AccountingSyncLog rows the enqueue actually wrote (o3d-0i5y r10).
 *
 * Kept apart from the attempt log above because that separation IS the defect finding 3 is about:
 * `queueAccountingSyncTx` returns without writing anything at all when the order was deleted under
 * it, when no active connector posts the type, or when the posting is suppressed — and it throws in
 * none of those cases. A double whose enqueue could only ever succeed can neither exercise the
 * verification nor observe its absence, so it is settable per test.
 */
const accountingSyncRows: WrittenAccountingSync[] = []

/**
 * What the enqueue DOES this test. `'writes'` is production's happy path; `'silent-no-op'` is the
 * shape production takes with no connector configured — the call returns, nothing is written, and
 * nothing is thrown.
 */
let accountingEnqueueOutcome: 'writes' | 'silent-no-op' | 'shadowed' | 'asserted-only' | 'not-configured' | 'handled-by-hand' = 'writes'

/**
 * o3d-i0o6: the connector the ALLOCATION_REVERSAL would be raised on, as `@/lib/accounting` reports
 * it. Settable so a test can model the connector being SWITCHED between A2's debit and the
 * orphaning — the case where the credit lands in books that never held the debit.
 */
let activeAccountingConnector: { id: string } | null = { id: 'xero' }

/**
 * o3d-i0o6: THE SWITCH ITSELF, not a connector that was already different.
 *
 * The defect being guarded is a connector that changes BETWEEN the proof and the enqueue, so a
 * fixture where the connector is simply wrong from the start cannot express it — the proof would
 * refuse and nothing would reach the enqueue. Set this and the next read of the active connector
 * answers with today's value and THEN moves the setting, which is exactly the window nothing
 * serialises in production.
 */
let activeConnectorSwitchesAfterNextReadTo: { id: string } | null | undefined

/**
 * Which connectors actually post. `queueAccountingSyncTx` resolves a posting context for the
 * connector it is about to write under and writes NOTHING when that connector does not post the
 * type — so a connector switched away from is typically not in here, and a pinned enqueue to it
 * writes nothing rather than writing to the other ledger.
 */
let accountingConnectorsThatPost = new Set(['xero', 'retired-ledger'])

/** Each connector's own chart of accounts. Two different charts, because that is the point. */
const ACCOUNTING_ACCOUNTS: Record<string, { inventoryAccount: string; allocatedInventoryAccount: string }> = {
  xero: { inventoryAccount: '630', allocatedInventoryAccount: '631' },
  'retired-ledger': { inventoryAccount: '730', allocatedInventoryAccount: '731' },
}

function resetAccountingQueue(outcome: 'writes' | 'silent-no-op' | 'shadowed' | 'asserted-only' | 'not-configured' = 'writes'): void {
  queuedAccountingSyncs.length = 0
  accountingSyncRows.length = 0
  accountingEnqueueOutcome = outcome
  activeAccountingConnector = { id: 'xero' }
  activeConnectorSwitchesAfterNextReadTo = undefined
  accountingConnectorsThatPost = new Set(['xero', 'retired-ledger'])
  lockedAllocationRecords = null
}

mock.module('@/lib/accounting', {
  namedExports: {
    /**
     * o3d-i0o6: NOT AVAILABLE TO THIS PATH, and that is the assertion.
     *
     * The account codes a reversal posts against are one connector's chart, so reading them through
     * a helper that resolves "whichever connector is active NOW" is the same defect as enqueueing
     * that way — a third independent resolution, in a function that already proved and pinned one.
     * Nothing in `allocation-service` or `overallocation-rebalancer` may call it, so the double
     * refuses rather than answering: put the no-arg form back and every reversal test below fails by
     * name instead of quietly passing on codes that happened to match.
     */
    getAccountingSettings: async () => {
      throw new Error(
        'o3d-i0o6: this path must read settings FOR the connector it proved and pinned '
        + '(getAccountingSettingsFor), never for whichever connector is active at the moment of the read',
      )
    },
    getAccountingSettingsFor: async (connector: string | null) => (
      connector ? ACCOUNTING_ACCOUNTS[connector] ?? { inventoryAccount: '', allocatedInventoryAccount: '' }
        : { inventoryAccount: '', allocatedInventoryAccount: '' }
    ),
    queueAccountingSyncTx: async (_tx: unknown, params: QueuedAccountingSync) => {
      queuedAccountingSyncs.push(params)
      if (accountingEnqueueOutcome === 'silent-no-op') return false
      if (accountingEnqueueOutcome === 'handled-by-hand') {
        ;(params as { reportOutcome?: (o: unknown) => void }).reportOutcome?.({ queued: true, reason: 'handled-by-hand', connector: params.connector ?? null })
        return true
      }
      if (accountingEnqueueOutcome === 'not-configured') {
        ;(params as { reportOutcome?: (o: unknown) => void }).reportOutcome?.({ queued: false, reason: 'not-configured', connector: params.connector ?? null })
        return false
      }
      // o3d-i0o6 — THE RESOLUTION PRODUCTION MAKES, MADE HERE. A PINNED caller names the ledger and
      // the row is written under it; an UNPINNED one leaves the enqueue to resolve the active
      // connector AT THIS MOMENT, which is after the caller's own read and is the whole race. Then
      // the posting context: a connector that does not post this type writes nothing and throws
      // nothing, exactly as `getAccountingPostingContextFor` returning null does.
      const connector = params.connector ?? activeAccountingConnector?.id ?? null
      if (!connector) return false
      // o3d-i0o6 r7 (Codex round 6, HIGH 1) — AND THE PINNED LEDGER MUST STILL BE THE ACTIVE ONE.
      //
      // THIS DOUBLE WAS THE MASK. It modelled `<connector>_sync_enabled` (accountingConnectorsThatPost)
      // and nothing else, which is exactly the gate production asked and exactly the gate that is
      // insufficient: the active connector comes from the PLUGIN flags, the sync toggle is a separate
      // setting a switch does not touch, so a pin to a retired ledger passed. Modelled here because a
      // fixture that answers a question production no longer asks cannot fail when production is
      // wrong — the whole of HIGH 1 was invisible to this file.
      if (params.connector && params.connector !== activeAccountingConnector?.id) return false
      if (!accountingConnectorsThatPost.has(connector)) return false
      // THE PRODUCER-SIDE HOLD: a shadow is a CANCELLED / HELD_SHADOW row carrying the SAME token, and the enqueue answers "not queued".
      if (accountingEnqueueOutcome === 'shadowed') {
        accountingSyncRows.push({ ...params, connector, status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: 'HELD_SHADOW' })
        ;(params as { reportOutcome?: (o: unknown) => void }).reportOutcome?.({ queued: false, reason: 'shadowed', connector })
        return false
      }
      // An operator-asserted row: the work slot is occupied, but on a typed id, not on the connector's word.
      if (accountingEnqueueOutcome === 'asserted-only') {
        accountingSyncRows.push({ ...params, connector, status: 'SYNCED', externalTransactionId: 'typed-id', abandonedBeforeRemoteCall: null, settlementBasis: 'OPERATOR_ASSERTION' })
        return true
      }
      accountingSyncRows.push({ ...params, connector, status: 'PENDING', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null })
      return true
    },
    isAccountingSyncTypeEnabled: async () => true,
    isDailyBatchPostingEnabled: async () => true,
    // o3d-i0o6: WHICH LEDGER this reversal would be raised on. The reversal refuses when it cannot
    // be established, so a double that omitted it would make every reversal test assert a refusal.
    getActiveAccountingConnectorInfo: async () => {
      const answer = activeAccountingConnector
      if (activeConnectorSwitchesAfterNextReadTo !== undefined) {
        activeAccountingConnector = activeConnectorSwitchesAfterNextReadTo
        activeConnectorSwitchesAfterNextReadTo = undefined
      }
      return answer
    },
  },
})

import { Prisma } from '@/app/generated/prisma/client'

import {
  allocateSalesOrder,
  allocationSetsMatch,
  findUnderReservedScopes,
  assertReservationReleaseDelta,
  buildAvailableStockMapIncludingOwnReservations,
  buildAvailableStockMap,
  cancelSalesOrderFulfillmentState,
  findStaleFulfillmentGraphAllocation,
  releaseOrderAllocationsForDeallocationInTx,
  releaseOrderAllocationsInTx,
  resetAllocationAccountingIfStaged,
  updateSalesOrderStatusUnderLock,
  validateAllocationIntegrity,
  validateCommittedShipmentCoverage,
  type AllocationServiceClient,
} from '@/lib/domain/sales/allocation-service'
import { residualAllocationRows } from '@/lib/domain/inventory/reservation-residual'
import {
  expandFulfillmentRequirementsDecimal,
  getFulfillmentAvailableQtyDecimal,
  type FulfillmentGraphNode,
} from '@/lib/products/kit-fulfillment'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  parseCostLayerSnapshot,
  sumCostLayerSnapshot,
  sumCostLayerSnapshotQty,
} from '@/lib/cost-layer-snapshots'
import { isPermanentStatusTransitionError } from '@/lib/domain/sales/status-transition-errors'

type ProductRow = {
  id: string
  type: 'SIMPLE' | 'KIT'
  sku?: string
  oversellAllowed?: boolean
  /** o3d-4kfh r6: `Product.fulfillmentGraphVersion`. NOT NULL DEFAULT 0, so absent means 0. */
  fulfillmentGraphVersion?: number
  productComponents?: Array<{
    componentId: string
    componentSku?: string
    qty: number
    componentType: 'SIMPLE' | 'KIT'
    componentOversellAllowed?: boolean
  }>
}

type OrderLineRow = {
  id: string
  productId: string | null
  qty: number
  sku: string | null
  description: string
  /**
   * o3d-kouj: the line's PINNED fulfilment recipe. Seeded rows leave it undefined, which is the
   * NULL a line that has never been allocated holds; `allocateSalesOrder` writes it here through
   * `salesOrderLine.update` exactly as it does in Postgres, so a test can tell "pinned" from "not
   * pinned" and can seed a stale pin to prove the pin, and not the current graph, is what is read.
   */
  fulfillmentRequirements?: unknown
  product: {
    id: string
    sku: string
    type: 'SIMPLE' | 'KIT'
    oversellAllowed: boolean
  } | null
}

type OrderRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  shoppingLinks: Array<{ id: string }>
  status: string
  refundStatus?: string | null
  shipFromWarehouseId: string | null
  inventoryAllocatedDate?: Date | null
  allocationBatchAmount?: number | null
  // o3d-o97 r4: the A2 journal the order was staged into. Whether the un-stage may clear the stamp
  // now depends on whether that journal's debit is still standing.
  allocationBatchSyncLogId?: string | null
  // o3d-i0o6: WHICH LEDGER and WHICH ACCOUNT that journal debited. A reversal is raised on the
  // connector active NOW against the account configured NOW, so without these a credit can land in
  // books the debit was never in.
  allocationBatchConnector?: string | null
  allocationBatchAccountCode?: string | null
  // o3d-xlk7: the running total an ALLOCATION_REVERSAL credits back out of Allocated Inventory for
  // this order. The refund's open balance nets it off; without it the same units are credited twice.
  allocationReversalAmount?: number | null
  /**
   * o3d-i0o6 r3: the PASS HISTORY behind `allocationBatchAmount`, which accumulates across A2
   * passes while the three columns above are replaced by the latest one. Unset, `a2PassHistory`
   * derives the single-pass history the fixture is describing.
   */
  allocationBatchPasses?: unknown
  lines: OrderLineRow[]
}

/**
 * o3d-i0o6 r3 — THE PASS HISTORY A FIXTURE IS DESCRIBING WHEN IT DOES NOT DESCRIBE ONE.
 *
 * `proveAllocationDebitPosting` reads `SalesOrder.allocationBatchPasses` because the recorded amount
 * is the sum of every A2 pass while the attribution columns describe only the last. These fixtures
 * describe an order A2 staged ONCE, so the one-entry list is derived — and ONLY where the fixture
 * names a journal, because an amount with no journal id is the pre-attribution row those fixtures
 * model and synthesising a pass for it would invent an attribution it has never had.
 */
function a2PassHistory(order: OrderRow): unknown {
  if (order.allocationBatchPasses !== undefined) return order.allocationBatchPasses
  if (!order.allocationBatchSyncLogId) return null
  return [{
    amount: String(order.allocationBatchAmount ?? 0),
    syncLogId: order.allocationBatchSyncLogId,
    connector: order.allocationBatchConnector ?? null,
    accountCode: order.allocationBatchAccountCode ?? null,
    batchRef: null,
    at: null,
  }]
}

type WarehouseRow = {
  id: string
  code: string
  name: string
  active: boolean
  availableForSale: boolean
  isDefault: boolean
  syncToStore: boolean
}

type StockLevelRow = {
  productId: string
  warehouseId: string
  quantity: number
  reservedQty: number
}

type AllocationRow = {
  orderId: string
  lineId: string
  productId: string
  warehouseId: string
  qty: number
  /** o3d-4kfh: the IDENTITY Group B and the refund cost reversal resolve through
   *  (`costLayerSnapshot[].orderAllocationId`). Deleting the row destroys it. */
  id?: string
  costLayerSnapshot?: unknown
  /**
   * o3d-4kfh r6: `Product.fulfillmentGraphVersion` at the moment the row was expanded. The column is
   * `NOT NULL DEFAULT 0`, so a real read ALWAYS returns it — the double normalises seeded fixtures
   * to 0 for that reason. A double that let it be `undefined` on a seeded row and `0` on a written
   * one would make the stale-graph refusal fire on fixtures that production would have accepted.
   */
  fulfillmentGraphVersion?: number
}

type ShipmentRow = {
  id: string
  orderId: string
  status?: string
  warehouseId?: string
  shipmentJournalDate: Date | null
  // o3d-4kfh r4: a draft can already carry a purchased label, and a retirement has to report it —
  // a double without these fields could not tell a preserved label from a silently dropped one.
  trackingNumber?: string | null
  shippingService?: string | null
  createdAt?: string
}

/** o3d-4kfh: dispatched quantity is what makes an allocation row's residual differ from its qty. */
type ShipmentLineRow = {
  shipmentId: string
  lineId: string
  productId: string
  qty: number
}

type RefundLineRow = {
  orderId: string
  salesOrderLineId: string | null
  qty: number
}

type MemoryState = {
  order: OrderRow
  products: ProductRow[]
  warehouses: WarehouseRow[]
  stockLevels: StockLevelRow[]
  allocations?: AllocationRow[]
  shipments?: ShipmentRow[]
  shipmentLines?: ShipmentLineRow[]
  refundLines?: RefundLineRow[]
  /** o3d-o97 r4: A2 journal rows, so a test can say whether the debit reached a ledger. */
  // o3d-i0o6: `connector` and `payload` too — a status is not a statement about pounds, and the
  // proof the reversal now demands is read off the journal's OWN LINES.
  accountingSyncLogs?: Array<{ id: string; status: string; connector?: string | null; payload?: unknown }>
  /**
   * o3d-7o0: a LIVE invoice-posting claim for this order, if any. A fresh PROCESSING SALES_INVOICE
   * sync row means a worker is mid-post, and a cancellation must be refused rather than committed
   * behind its back. Undefined — the default — means nothing is in flight.
   */
  syncPostingClaim?: { id: string; connector: string; type: string; processingStartedAt: Date | null }
  /** o3d-hqvrp.41: a SALES_INVOICE row that reached the ledger (carries the connector's document id). */
  postedInvoiceSync?: { id: string; connector: string; type: string }
}

function decimalLikeToNumber(value: number | { toNumber(): number } | undefined): number {
  return typeof value === 'number' ? value : (value?.toNumber() ?? 0)
}

/** Write counters, so a test can prove o3d-i5it SKIPS the destructive cycle rather than
 *  merely ending with equal row values — a delete+recreate leaves those identical.
 *
 *  o3d-4kfh r7: `allocationUpdateManys` joins them. The unchanged path now re-stamps a stale graph
 *  version through `updateMany`, and the o3d-i5it property being defended is "an unchanged,
 *  fully-backed, CURRENT order writes nothing at all" — which cannot be asserted by looking at row
 *  values, because a re-stamp to the value already there is invisible in the state. */
const writeCounts = { allocationCreates: 0, allocationDeletes: 0, allocationUpdateManys: 0 }

/**
 * o3d-4kfh r5 (Codex finding 7): the draft-retirement audit row is written THROUGH THE
 * TRANSACTION CLIENT now, not by a post-commit `logActivity` that swallows its own failures. The
 * double therefore has to offer `activityLog.create` — and it records the interleaving with
 * `shipment.deleteMany`, because "written in the same transaction" is worth nothing if it is
 * written after the rows it describes have already gone.
 */
const activityLogWrites: Array<Record<string, unknown>> = []
const operatorTaskWrites: Array<Record<string, unknown>> = []
/**
 * o3d-0i5y r11: what the LOCKED re-read of the order's allocation rows sees, keyed
 * `lineId|warehouseId|productId`.
 *
 * This is how a test models the ONE writer the sales-order lock does not cover:
 * `updateSnapshotsForCostLayerChange` rewrites `unitCostBase` in place on `order_allocations` when a
 * landed cost lands late, and takes no order lock. Setting an entry here leaves the ORDINARY reads
 * answering the pre-correction array while the FOR UPDATE read answers the corrected one — the only
 * way a revert of the fix can be seen to write the stale value back out. null = the live rows.
 */
let lockedAllocationRecords: Record<string, unknown> | null = null
/** Every statement the transaction issued, in order. */
const txStatements: string[] = []
const txWriteOrder: string[] = []
/** o3d-kouj: every fulfilment-requirement pin the run wrote, in order. */
const salesOrderLineSnapshotWrites: Array<{ lineId: string; payload: unknown }> = []

function createClient(state: MemoryState): AllocationServiceClient {
  writeCounts.allocationCreates = 0
  writeCounts.allocationDeletes = 0
  writeCounts.allocationUpdateManys = 0
  activityLogWrites.length = 0
  operatorTaskWrites.length = 0
  txWriteOrder.length = 0
  txStatements.length = 0
  // Cleared per client, so a fixture that models a mid-flight revaluation cannot leak into the next
  // test. Tests therefore set it AFTER `createClient`.
  lockedAllocationRecords = null
  salesOrderLineSnapshotWrites.length = 0
  const allocations = state.allocations ?? []
  // The column is NOT NULL DEFAULT 0; normalise in place so a seeded row and a written row are
  // indistinguishable to every reader, exactly as they are in Postgres.
  for (const allocation of allocations) {
    allocation.fulfillmentGraphVersion = allocation.fulfillmentGraphVersion ?? 0
  }
  const shipments = state.shipments ?? []
  const shipmentLines = state.shipmentLines ?? []
  const refundLines = state.refundLines ?? []
  const client = {
    /**
     * o3d-0i5y r11: TWO call shapes reach here and they are not the same question. `lockSalesOrder`
     * and `lockStockLevels` take a lock and want nothing back; `lockAccountedRecordsForOrder` is a
     * ROW-RETURNING lock — it hands back the record each row holds AS OF THE LOCK, which is the base
     * the carry-over re-authors. Answering it with `[]`, as this double did while every raw statement
     * here was only ever a lock, hands the rewrite an EMPTY BASE: no record to carry, nothing
     * orphaned, no reversal — which made NINE existing tests in this file decide nothing.
     */
    $queryRaw: async (...args: unknown[]) => {
      const first = args[0]
      const text = first && typeof first === 'object' && 'sql' in (first as Record<string, unknown>)
        ? String((first as { sql: unknown }).sql)
        : Array.isArray(first)
        ? first.join(' ')
        : String(first)
      const sql = text.replace(/\s+/g, ' ').trim()
      txStatements.push(`$queryRaw:${sql}`)
      if (sql.includes('order_allocations') && sql.includes('FOR UPDATE')) {
        // Honours the orderId predicate: a double that returned every row would hand the carry-over
        // another order's records to pool.
        const [orderId] = ((first as { values?: unknown[] }).values ?? []) as string[]
        return allocations
          .filter((row) => orderId == null || row.orderId === orderId)
          .map((row) => {
            const key = `${row.lineId}|${row.warehouseId}|${row.productId}`
            return {
              lineId: row.lineId,
              productId: row.productId,
              warehouseId: row.warehouseId,
              costLayerSnapshot: lockedAllocationRecords && key in lockedAllocationRecords
                ? lockedAllocationRecords[key]
                : row.costLayerSnapshot ?? null,
            }
          })
      }
      return []
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(client),
    // The cancel of an order with a posted invoice reads what is already credited: here, nothing (no refunds, no held refund settled).
    shoppingSyncLog: { findMany: async () => [] },
    salesOrder: {
      // The unpaid-reservation release's markers (cleared by an allocation, set by a person's): not modelled, nothing to change here.
      updateMany: async () => ({ count: 0 }),
      findUniqueOrThrow: async () => ({ ...state.order, orderNumber: null, externalOrderNumber: null, currency: 'GBP', totalForeign: 0, taxForeign: 0, refundStatus: 'NONE', refunds: [] }),
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (where.id !== state.order.id) return null
        return { ...state.order, allocationBatchPasses: a2PassHistory(state.order) }
      },
      update: async ({ data }: {
        data: {
          status?: string
          inventoryAllocatedDate?: Date | null
          allocationBatchAmount?: number | null
          allocationReversalAmount?: number | null
        }
      }) => {
        if (data.status) state.order.status = data.status
        // resetAllocationAccountingIfStaged clears these. The double used to ignore them, which
        // made any assertion about the A2 stamp vacuous — o3d-i5it turns on exactly that write.
        if ('inventoryAllocatedDate' in data) state.order.inventoryAllocatedDate = data.inventoryAllocatedDate ?? null
        if ('allocationBatchAmount' in data) state.order.allocationBatchAmount = data.allocationBatchAmount ?? null
        // o3d-xlk7: the reversal's own record. Ignoring this write would make every assertion about
        // the relief a later refund can see vacuous — which is the exact shape of the defect.
        if ('allocationReversalAmount' in data) state.order.allocationReversalAmount = data.allocationReversalAmount ?? null
        return state.order
      },
    },
    warehouse: {
      findMany: async ({ where }: { where: { syncToStore?: boolean } }) => state.warehouses
        .filter((warehouse) => warehouse.active && warehouse.availableForSale)
        .filter((warehouse) => where.syncToStore == null || warehouse.syncToStore === where.syncToStore)
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault)),
    },
    product: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => state.products
        .filter((product) => where.id.in.includes(product.id))
        .map((product) => ({
          id: product.id,
          type: product.type,
          // Selected in the SAME statement as the components in production; a double that omitted
          // it would leave every stamp `undefined` and the CAS unable to report either answer.
          fulfillmentGraphVersion: product.fulfillmentGraphVersion ?? 0,
          productComponents: (product.productComponents ?? []).map((component, index) => ({
            componentId: component.componentId,
            qty: component.qty,
            component: {
              sku: component.componentSku ?? component.componentId,
              type: component.componentType,
              oversellAllowed: component.componentOversellAllowed ?? false,
            },
            sortOrder: index,
          })),
        })),
    },
    shoppingOrderLink: { findFirst: async () => null }, // a release looks up the WooCommerce link to record the order for the stock guard
    stockLevel: {
      findMany: async ({ where }: { where: { OR?: Array<{ productId: string; warehouseId: string }>; productId?: { in: string[] }; warehouseId?: { in: string[] } } }) => {
        if (where.OR) {
          // Mimic Prisma's argument validation: a scope may only filter by productId/warehouseId.
          // Passing an allocation row verbatim (which also carries `qty`) is exactly the bug that made
          // cancelling an allocated order throw "Unknown argument `qty`" — reject it here so a mock,
          // unlike a permissive one, catches the regression a real database would.
          for (const scope of where.OR) {
            const extra = Object.keys(scope).filter((k) => k !== 'productId' && k !== 'warehouseId')
            if (extra.length) throw new Error(`Unknown argument \`${extra[0]}\` in stockLevel.findMany where.OR scope`)
          }
          return state.stockLevels.filter((row) => (
            where.OR?.some((scope) => scope.productId === row.productId && scope.warehouseId === row.warehouseId)
          )).map((row) => ({ ...row }))
        }
        return state.stockLevels
          .filter((row) => where.productId == null || where.productId.in.includes(row.productId))
          .filter((row) => where.warehouseId == null || where.warehouseId.in.includes(row.warehouseId))
          .map((row) => ({ ...row }))
      },
      // Faithful to the GUARDED decrement production relies on. Ignoring `where.reservedQty`
      // here would make every fail-closed assertion vacuous: the release would always "match",
      // so a test could never observe the difference between releasing what the order holds and
      // releasing more than the whole shared aggregate (o3d-4kfh).
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          productId?: string
          warehouseId?: string
          reservedQty?: { gte?: number | { toNumber(): number }; lt?: number | { toNumber(): number } }
        }
        data: { reservedQty: number | { increment?: number | { toNumber(): number }; decrement?: number | { toNumber(): number } } }
      }) => {
        const rows = state.stockLevels.filter((row) => {
          if (where.productId != null && row.productId !== where.productId) return false
          if (where.warehouseId != null && row.warehouseId !== where.warehouseId) return false
          if (where.reservedQty?.gte != null && !(row.reservedQty >= decimalLikeToNumber(where.reservedQty.gte))) return false
          if (where.reservedQty?.lt != null && !(row.reservedQty < decimalLikeToNumber(where.reservedQty.lt))) return false
          return true
        })
        for (const row of rows) {
          if (typeof data.reservedQty === 'number') {
            row.reservedQty = data.reservedQty
            continue
          }
          row.reservedQty += decimalLikeToNumber(data.reservedQty.increment)
          row.reservedQty -= decimalLikeToNumber(data.reservedQty.decrement)
        }
        return { count: rows.length }
      },
    },
    wmsOrderPushLink: { updateMany: async () => ({ count: 0 }) },
    orderAllocation: {
      findMany: async ({ where }: { where: { orderId: string } }) => allocations
        .filter((allocation) => allocation.orderId === where.orderId)
        .map((allocation) => ({ ...allocation })),
      count: async ({ where }: { where: { orderId: string } }) => allocations
        .filter((allocation) => allocation.orderId === where.orderId)
        .length,
      // o3d-0i5y r4: the SCOPE predicate is honoured. The allocator no longer wipes the order and
      // rebuilds it — it deletes only the (line, warehouse, product) scopes the new set dropped —
      // so a double that ignored those keys would report a targeted delete as having destroyed
      // every row on the order, and the identity-preservation assertions would be vacuous.
      deleteMany: async ({ where }: {
        where: { orderId: string; lineId?: string; productId?: string; warehouseId?: string }
      }) => {
        writeCounts.allocationDeletes += 1
        // o3d-0i5y r11: recorded in the interleaving, because "the evidence is preserved before the
        // rows carrying it are destroyed" is a claim about ORDER, not just about a row existing.
        txWriteOrder.push('orderAllocation.deleteMany')
        const before = allocations.length
        for (let index = allocations.length - 1; index >= 0; index -= 1) {
          const row = allocations[index]
          if (row.orderId !== where.orderId) continue
          if (where.lineId != null && row.lineId !== where.lineId) continue
          if (where.productId != null && row.productId !== where.productId) continue
          if (where.warehouseId != null && row.warehouseId !== where.warehouseId) continue
          allocations.splice(index, 1)
        }
        return { count: before - allocations.length }
      },
      create: async ({ data }: { data: AllocationRow & { qty: number | { toNumber(): number } } }) => {
        writeCounts.allocationCreates += 1
        // OrderAllocation.qty is @db.Decimal(12,4) — coerce on write, or a test can observe a
        // precision production would never persist and pass while production fails (o3d-i4qd).
        allocations.push({ ...data, qty: persistAllocationQty(decimalLikeToNumber(data.qty)) })
        return data
      },
      // resetAllocationAccountingIfStaged clears costLayerSnapshot through here. A double that
      // no-opped made any assertion about the snapshot vacuous in BOTH directions — it could
      // neither observe the clear happening nor the row keeping its snapshot (o3d-4kfh r2).
      //
      // o3d-4kfh r7: it is ALSO the graph-version re-stamp on the unchanged path, which passes
      // `lineId` and a `fulfillmentGraphVersion: { not }` predicate. Both are honoured — a double
      // that ignored them would report a re-stamp scoped to one stale line as having touched every
      // row on the order, so a test could not tell a targeted repair from a blanket rewrite.
      //
      // o3d-0i5y r4: it is ALSO the allocator's in-place quantity write now, so it honours the full
      // (line, warehouse, product) scope and coerces `qty` to the column's 4dp exactly as `create`
      // does. A double that took the qty verbatim would let a test observe a precision Postgres
      // would have rounded away, and one that ignored productId/warehouseId would silently apply
      // one scope's new quantity to every row on the order.
      updateMany: async ({ where, data }: {
        where: {
          orderId: string
          lineId?: string
          productId?: string
          warehouseId?: string
          fulfillmentGraphVersion?: { not?: number }
        }
        data: { costLayerSnapshot?: unknown; fulfillmentGraphVersion?: number; qty?: number | { toNumber(): number } }
      } = { where: { orderId: '' }, data: {} }) => {
        writeCounts.allocationUpdateManys += 1
        const rows = allocations
          .filter((allocation) => allocation.orderId === where.orderId)
          .filter((allocation) => where.lineId == null || allocation.lineId === where.lineId)
          .filter((allocation) => where.productId == null || allocation.productId === where.productId)
          .filter((allocation) => where.warehouseId == null || allocation.warehouseId === where.warehouseId)
          .filter((allocation) => (
            where.fulfillmentGraphVersion?.not == null
            || (allocation.fulfillmentGraphVersion ?? 0) !== where.fulfillmentGraphVersion.not
          ))
        for (const row of rows) {
          // o3d-0i5y r8: the WRITTEN VALUE is honoured, not hardcoded to null. Forcing null asserted
          // a destructive rewrite as a REQUIREMENT — whatever the allocator wrote, the row came back
          // empty — so a test could observe Group A2's posted record being destroyed but never being
          // CARRIED onto the row that inherits its units, which is the fix.
          if ('costLayerSnapshot' in data) {
            row.costLayerSnapshot = data.costLayerSnapshot === Prisma.DbNull ? null : data.costLayerSnapshot
          }
          if (data.fulfillmentGraphVersion !== undefined) row.fulfillmentGraphVersion = data.fulfillmentGraphVersion
          if (data.qty !== undefined) row.qty = persistAllocationQty(decimalLikeToNumber(data.qty))
        }
        return { count: rows.length }
      },
    },
    // The whole-open-debit reversal reads every refund's recorded relief (none in these fixtures).
    // No refund of these fixtures is waiting for its accounting (the allocator asks before it writes).
    returnCase: { findMany: async () => [] }, // no return case on these orders
    salesOrderRefund: { findMany: async () => [], findFirst: async () => null, count: async () => 0 },
    shipment: {
      // The DEALLOCATION guard's read (releaseOrderAllocationsForDeallocationInTx): every
      // non-PENDING shipment on the order. Honours the `not` predicate, so a PENDING shipment
      // really does pass and a PICKING/PACKED/SHIPPED one really does block.
      // Also serves the PENDING-draft sweep (`deleteUnbackedPendingShipments`), which asks for an
      // EQUALITY status plus each shipment's own lines — so the predicate honours both the `not`
      // shape and a plain string, and the rows carry their lines. A double that answered the
      // equality shape with the `not` shape's row set would hand the sweep every shipment on the
      // order (o3d-4kfh r3).
      count: async () => 0,
      findMany: async ({ where }: { where: { orderId: string; status?: string | { not?: string } } }) => shipments
        .filter((shipment) => shipment.orderId === where.orderId)
        .filter((shipment) => {
          if (where.status == null) return true
          const status = shipment.status ?? 'PENDING'
          return typeof where.status === 'string'
            ? status === where.status
            : where.status.not == null || status !== where.status.not
        })
        .slice()
        // Oldest-first, as production asks. The charging order below depends on it, so a double
        // that ignored `orderBy` would make the two-draft ordering test decide nothing.
        .sort((a, b) => {
          const left = a.createdAt ?? ''
          const right = b.createdAt ?? ''
          if (left !== right) return left < right ? -1 : 1
          return a.id < b.id ? -1 : 1
        })
        .map((shipment) => ({
          id: shipment.id,
          status: shipment.status ?? 'PENDING',
          warehouseId: shipment.warehouseId ?? 'warehouse-1',
          trackingNumber: shipment.trackingNumber ?? null,
          shippingService: shipment.shippingService ?? null,
          lines: shipmentLines
            .filter((line) => line.shipmentId === shipment.id)
            .map((line) => ({ lineId: line.lineId, productId: line.productId, qty: line.qty })),
        })),
      // o3d-4kfh r5: the `status` predicate is HONOURED here, including the `{ not }` shape. It was
      // not — the fallthrough returned the first shipment on the order whatever its status — so the
      // narrow `refuseIfCommittedShipmentsExist` refusal read as firing on a PENDING draft when
      // production would have ignored it. A double that answers a filtered question with an
      // unfiltered row set cannot tell a working filter from a missing one.
      findFirst: async ({ where }: {
        where: {
          orderId: string
          shipmentJournalDate?: { not: null }
          status?: string | { not?: string; in?: string[] }
          OR?: Array<{ shipmentJournalDate?: { not: null }; status?: string }>
        }
      }) => {
        const statusMatches = (shipment: ShipmentRow) => {
          if (where.status == null) return true
          const status = shipment.status ?? 'PENDING'
          if (typeof where.status === 'string') return status === where.status
          if (where.status.not != null) return status !== where.status.not
          if (where.status.in != null) return where.status.in.includes(status)
          return true
        }
        const rows = shipments
          .filter((shipment) => shipment.orderId === where.orderId)
          .filter(statusMatches)
        const matchesClause = (clause: { shipmentJournalDate?: { not: null }; status?: string }, shipment: ShipmentRow) => {
          if (clause.shipmentJournalDate?.not === null) return shipment.shipmentJournalDate != null
          if (clause.status !== undefined) return shipment.status === clause.status
          return false
        }
        if (where.OR) {
          return rows.find((shipment) => where.OR!.some((clause) => matchesClause(clause, shipment))) ?? null
        }
        if (where.shipmentJournalDate?.not === null) {
          return rows.find((shipment) => shipment.shipmentJournalDate != null) ?? null
        }
        return rows[0] ?? null
      },
      // Three shapes, all real: `{ orderId, status: { in: [...] } }` (order cancellation),
      // `{ orderId, status: 'PENDING' }` (the deallocation teardown) and `{ id: { in: [...] } }`
      // (the invalidated-draft sweep). Deleting a shipment takes its lines with it, as the FK
      // cascade does — leaving orphaned lines behind would let a deleted draft keep showing up in
      // every shipmentLine query and quietly falsify the checks that read them.
      deleteMany: async ({ where }: {
        where: { orderId?: string; status?: string | { in: string[] }; id?: { in: string[] } }
      }) => {
        txWriteOrder.push('shipment.deleteMany')
        const before = shipments.length
        for (let index = shipments.length - 1; index >= 0; index -= 1) {
          const shipment = shipments[index]
          if (where.orderId != null && shipment.orderId !== where.orderId) continue
          if (where.id && !where.id.in.includes(shipment.id)) continue
          if (where.status != null) {
            const status = shipment.status ?? 'PENDING'
            const matches = typeof where.status === 'string'
              ? status === where.status
              : where.status.in.includes(status)
            if (!matches) continue
          }
          shipments.splice(index, 1)
          for (let lineIndex = shipmentLines.length - 1; lineIndex >= 0; lineIndex -= 1) {
            if (shipmentLines[lineIndex].shipmentId === shipment.id) shipmentLines.splice(lineIndex, 1)
          }
        }
        return { count: before - shipments.length }
      },
    },
    shipmentLine: {
      // Joins shipment_lines to their shipment and honours the status predicate. Production asks
      // two DIFFERENT questions of this table and they must not be conflated: demand netting uses
      // every non-PENDING shipment, while the reservation residual uses only SHIPPED — the single
      // status at which reservedQty is actually decremented (o3d-4kfh).
      //
      // o3d-0i5y r4 adds a THIRD question to the same table: which lines belong to a shipment Group
      // B has already POSTED (`shipmentJournalDate: { not: null }`, no status predicate at all).
      // That is the floor the journal-safe permit is checked against, so a double that answered it
      // with the unfiltered set would let a test pass with the floor computed from shipments no
      // journal ever touched.
      findMany: async ({ where }: {
        where: {
          shipment: {
            orderId: string
            status?: string | { not: string }
            shipmentJournalDate?: { not: null }
          }
        }
      }) => {
        const statusFilter = where.shipment.status
        return shipmentLines.flatMap((line) => {
          const shipment = shipments.find((row) => row.id === line.shipmentId)
          if (!shipment || shipment.orderId !== where.shipment.orderId) return []
          const status = shipment.status ?? 'PENDING'
          if (where.shipment.shipmentJournalDate?.not === null && shipment.shipmentJournalDate == null) return []
          const matches = statusFilter == null
            ? true
            : typeof statusFilter === 'string'
              ? status === statusFilter
              : status !== statusFilter.not
          if (!matches) return []
          return [{
            lineId: line.lineId,
            productId: line.productId,
            qty: line.qty,
            shipment: { status, warehouseId: shipment.warehouseId ?? 'warehouse-1' },
          }]
        })
      },
    },
    // o3d-kouj: the fulfilment-requirement snapshot lives on the sales LINE, so the allocator both
    // reads and writes this table now. The double answers the two real shapes — the whole order's
    // lines, and one line by id — from the SAME array the order carries, and `update` mutates that
    // array. A double that returned a detached copy would let a test assert a pin that production
    // never persisted, and a double that answered both shapes with the same rows would hide a
    // mis-scoped write.
    salesOrderLine: {
      findMany: async ({ where }: {
        where?: {
          orderId?: string
          id?: string | { in: string[] }
          productId?: { not: null }
          // o3d-kouj: "this line carries a pin" — the filter clearDormantFulfillmentPinsInTx uses to
          // avoid rewriting lines that never had one. Honoured rather than ignored: a double that
          // returned every line here would make the dormancy sweep look like it had examined lines
          // it never selects in Postgres.
          fulfillmentRequirements?: { not: unknown }
        }
      } = {}) => state.order.lines
        .filter((line) => where?.orderId == null || state.order.id === where.orderId)
        .filter((line) => {
          if (where?.id == null) return true
          return typeof where.id === 'string' ? line.id === where.id : where.id.in.includes(line.id)
        })
        .filter((line) => where?.productId?.not !== null || line.productId != null)
        .filter((line) => where?.fulfillmentRequirements == null || line.fulfillmentRequirements != null)
        .map((line) => ({
          id: line.id,
          productId: line.productId,
          qty: line.qty,
          sku: line.sku,
          description: line.description,
          fulfillmentRequirements: line.fulfillmentRequirements ?? null,
        })),
      update: async ({ where, data }: {
        where: { id: string }
        data: { fulfillmentRequirements?: unknown }
      }) => {
        const line = state.order.lines.find((row) => row.id === where.id)
        if (!line) throw new Error(`salesOrderLine.update: no line ${where.id}`)
        if ('fulfillmentRequirements' in data) {
          salesOrderLineSnapshotWrites.push({ lineId: where.id, payload: data.fulfillmentRequirements })
          // Round-tripped through JSON, exactly as jsonb does: a payload that only parses because
          // it still holds live Decimal objects would pass here and fail in Postgres.
          line.fulfillmentRequirements = JSON.parse(JSON.stringify(data.fulfillmentRequirements))
        }
        return line
      },
      // o3d-kouj: the dormant-pin retirement. Scoped by BOTH id set and orderId, exactly as
      // production writes it, so a mis-scoped clear cannot pass here.
      updateMany: async ({ where, data }: {
        where: { id: { in: string[] }; orderId?: string }
        data: { fulfillmentRequirements?: unknown }
      }) => {
        let count = 0
        for (const line of state.order.lines) {
          if (!where.id.in.includes(line.id)) continue
          if (where.orderId != null && state.order.id !== where.orderId) continue
          if ('fulfillmentRequirements' in data) {
            salesOrderLineSnapshotWrites.push({ lineId: line.id, payload: data.fulfillmentRequirements })
            // Prisma's DbNull sentinel writes SQL NULL; anything else is a payload. Distinguished
            // rather than assumed, so this double cannot quietly turn a write into a clear.
            const payload = data.fulfillmentRequirements
            line.fulfillmentRequirements = payload == null || payload === Prisma.DbNull
              ? null
              : JSON.parse(JSON.stringify(payload))
          }
          count += 1
        }
        return { count }
      },
    },
    // SO-to-PO pegging: no peg exists in these scenarios (the peg behaviour is covered in peg-service.test.ts and the concurrency tier).
    salesOrderLinePeg: { findFirst: async () => null, findMany: async () => [] },
    salesOrderRefundLine: {
      findMany: async ({ where }: { where: { refund: { orderId: string } } }) => refundLines
        .filter((refundLine) => refundLine.orderId === where.refund.orderId)
        .map((refundLine) => ({ salesOrderLineId: refundLine.salesOrderLineId, qty: refundLine.qty })),
    },
    // Cancelling retires the order's pending SALES_INVOICE accounting work in the same tx
    // (cancel-order-invoice-sync); these stubs let that run without a real accounting queue.
    //
    // o3d-7o0: `findFirst` is the posting-intent probe — a cancellation is REFUSED while an invoice
    // post for the order is on the wire. `syncPostingClaim` is what it finds; the default of "nothing
    // in flight" is what every pre-existing cancellation test assumes. The dedicated refusal tests
    // live in tests/accounting/cancel-invoice-posting-intent.test.ts against a where-honouring store.
    accountingSyncLog: {
      // o3d-e2mz r3: the sweep decides and retires in ONE `updateManyAndReturn`, then bumps the fence
      // on the ids that statement returned. Nothing here is retirable, so it is empty. This branch's
      // own `findFirst` is deliberately NOT re-added beside it — development's dispatching one below
      // answers the same probe better, and a second key in this literal would silently shadow it.
      updateManyAndReturn: async () => [],
      count: async () => 0,
      updateMany: async () => ({ count: 0 }),
      // The cancel check reads the posted-invoice probe with findMany (it filters out parallel-phase drafts in code).
      findMany: async () => (state.postedInvoiceSync ? [state.postedInvoiceSync] : []),
      // o3d-0i5y r10 + o3d-7o0: ONE `findFirst` serves two different probes here, so it dispatches
      // on WHAT WAS ASKED FOR rather than answering both with the same fixture.
      //
      //   * the post-enqueue verification asks the DATABASE for the row the enqueue was supposed to
      //     create, under that enqueue's own predicate — same type, same reference, plus the
      //     `_reversalToken` JSON path that identifies one call and no other. Answering it with a
      //     hardcoded row (or with `null`) would decide the outcome of every such test in the double
      //     rather than in production, so it really searches `accountingSyncRows` — the rows the
      //     enqueue wrote — and really honours the JSON path filter.
      //   * the posting-intent probe (o3d-7o0) asks whether an invoice post for the order is on the
      //     wire. `state.syncPostingClaim` is what it finds, and the default of "nothing in flight"
      //     is what every pre-existing cancellation test assumes.
      findFirst: async (args?: {
        select?: Record<string, boolean>
        where?: {
          connector?: string
          type?: string
          referenceType?: string
          referenceId?: string
          payload?: { path: string[]; equals: unknown }
        }
      }) => {
        const where = args?.where ?? {}
        if ((where as { AND?: unknown }).AND !== undefined) return state.postedInvoiceSync ?? null
        if (where.payload == null) return state.syncPostingClaim ?? null
        const found = accountingSyncRows.find((row) => {
          // o3d-i0o6: the connector is part of the predicate when the caller asks for it. A double
          // that ignored it would answer "yes, queued" for a row written under another ledger, which
          // is precisely the relief-claiming defect the caller's new predicate closes.
          if (where.connector != null && row.connector !== where.connector) return false
          if (where.type != null && row.type !== where.type) return false
          if (where.referenceType != null && row.referenceType !== where.referenceType) return false
          if (where.referenceId != null && row.referenceId !== where.referenceId) return false
          const value = where.payload!.path.reduce<unknown>(
            (node, key) => (node == null ? undefined : (node as Record<string, unknown>)[key]),
            row.payload,
          )
          return value === where.payload!.equals
        }) ?? null
        // Honour `select`, as the database does: a caller that does not SELECT the standing columns gets none, and reads the row as not live.
        if (found && args?.select) {
          return Object.fromEntries(Object.keys(args.select).filter((key) => args.select![key]).map((key) => [key, (found as Record<string, unknown>)[key]]))
        }
        return found
      },
      // o3d-o97 r4: the A2 journal probed by its own id. A missing row is NOT "no journal" —
      // retention deletes terminal rows — so the un-stage keeps the stamp for it.
      // o3d-3la07: a fixture that names no ledger-standing column means the connector's own writeback.
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = (state.accountingSyncLogs ?? []).find((candidate) => candidate.id === where.id)
        return row ? { settlementBasis: null, abandonedBeforeRemoteCall: null, externalTransactionId: null, ...row } : null
      },
    },
    // The durable operator task a storefront cancel of an order with a posted invoice raises (deduplicated on its content hash, like the real table).
    wmsOperatorTask: {
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        let count = 0
        for (const row of data) {
          if (operatorTaskWrites.some((existing) => existing.contentHash === row.contentHash && existing.orderId === row.orderId)) continue
          operatorTaskWrites.push(row)
          count += 1
        }
        return { count }
      },
    },
    accountingEvent: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    accountingEventLog: {
      createMany: async () => ({ count: 0 }),
    },
    activityLog: {
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        activityLogWrites.push(data)
        txWriteOrder.push('activityLog.create')
        return data
      },
    },
  }

  return client as unknown as AllocationServiceClient
}

/** Postgres numeric(12,4) rounds half-up on write. The mock must do the same to stay faithful. */
function persistAllocationQty(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function baseState(overrides: Partial<MemoryState> = {}): MemoryState {
  const product = { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false }
  return {
    order: {
      id: 'order-1',
      orderNumber: 'SO-1',
      externalOrderNumber: null,
      shoppingLinks: [],
      status: 'PROCESSING',
      shipFromWarehouseId: null,
      inventoryAllocatedDate: null,
      lines: [{ id: 'line-1', productId: 'product-1', qty: 3, sku: 'SKU-1', description: 'Product 1', product }],
    },
    products: [product],
    warehouses: [{
      id: 'warehouse-1',
      code: 'MAIN',
      name: 'Main',
      active: true,
      availableForSale: true,
      isDefault: true,
      syncToStore: false,
    }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 0 }],
    allocations: [],
    shipments: [],
    refundLines: [],
    ...overrides,
  }
}

test('allocateSalesOrder excludes refunded quantity from demand', async () => {
  // Line qty 3, 2 already refunded → only 1 unit remains to allocate.
  const state = baseState({ refundLines: [{ orderId: 'order-1', salesOrderLineId: 'line-1', qty: 2 }] })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 1,
    // o3d-4kfh r6: every row carries the graph version it was expanded against.
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 1)
})

test('allocateSalesOrder creates no allocation when the whole line is refunded', async () => {
  const state = baseState({ refundLines: [{ orderId: 'order-1', salesOrderLineId: 'line-1', qty: 3 }] })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.allocationCount, 0)
  assert.deepEqual(state.allocations, [])
})

test('allocateSalesOrder allocates available stock and advances order status', async () => {
  const state = baseState()
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.deepEqual(result.unallocatedLines, [])
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 3,
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 3)
  assert.equal(state.order.status, 'ALLOCATED')
})

test('allocateSalesOrder returns a no-stock result without creating allocations', async () => {
  const state = baseState({
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 0, reservedQty: 0 }],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, false)
  assert.equal(result.error, 'No stock available for allocation')
  assert.equal(result.allocationCount, 0)
  assert.equal(result.unallocatedQty, 3)
  assert.equal(result.unallocatedLines[0]?.backorderEligible, false)
  assert.deepEqual(state.allocations, [])
  assert.equal(state.order.status, 'PROCESSING')
})

test('allocateSalesOrder accepts oversell demand without creating phantom reservations', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 3,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true },
      }],
    },
    products: [{ id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 0, reservedQty: 0 }],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 0)
  assert.equal(result.unallocatedQty, 3)
  assert.equal(result.backorderLineCount, 1)
  assert.equal(result.unallocatedLines[0]?.backorderEligible, true)
  assert.deepEqual(state.allocations, [])
  assert.equal(state.stockLevels[0].reservedQty, 0)
  assert.equal(state.order.status, 'PROCESSING')
})

test('allocateSalesOrder reserves only physical stock and reports oversell remainder', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 3,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true },
      }],
    },
    products: [{ id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 }],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.equal(result.unallocatedQty, 1)
  assert.equal(result.unallocatedLines[0]?.allocatedQty, 2)
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 2,
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 2)
  assert.equal(state.order.status, 'ALLOCATED')
})

test('allocateSalesOrder reports failure when any short line is not oversell eligible', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [
        {
          id: 'line-1',
          productId: 'product-1',
          qty: 5,
          sku: 'SKU-1',
          description: 'Product 1',
          product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: false },
        },
        {
          id: 'line-2',
          productId: 'product-2',
          qty: 3,
          sku: 'SKU-2',
          description: 'Product 2',
          product: { id: 'product-2', sku: 'SKU-2', type: 'SIMPLE', oversellAllowed: true },
        },
      ],
    },
    products: [
      { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: false },
      { id: 'product-2', sku: 'SKU-2', type: 'SIMPLE', oversellAllowed: true },
    ],
    stockLevels: [
      { productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 },
      { productId: 'product-2', warehouseId: 'warehouse-1', quantity: 0, reservedQty: 0 },
    ],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, false)
  assert.equal(result.error, 'Some lines could not be fully allocated and are not oversell-eligible')
  assert.equal(result.allocationCount, 1)
  assert.deepEqual(
    result.unallocatedLines.map((line) => [line.lineId, line.unallocatedQty, line.backorderEligible]),
    [
      ['line-1', 3, false],
      ['line-2', 3, true],
    ],
  )
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 2,
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 2)
})

test('allocateSalesOrder expands kit lines into component allocations', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 2,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      productComponents: [
        { componentId: 'component-1', qty: 2, componentType: 'SIMPLE' },
        { componentId: 'component-2', qty: 1, componentType: 'SIMPLE' },
      ],
    }],
    stockLevels: [
      { productId: 'component-1', warehouseId: 'warehouse-1', quantity: 4, reservedQty: 0 },
      { productId: 'component-2', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 },
    ],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 2)
  assert.deepEqual(state.allocations, [
    { orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1', qty: 4, fulfillmentGraphVersion: 0 },
    { orderId: 'order-1', lineId: 'line-1', productId: 'component-2', warehouseId: 'warehouse-1', qty: 2, fulfillmentGraphVersion: 0 },
  ])
  assert.deepEqual(state.stockLevels.map((row) => [row.productId, row.reservedQty]), [
    ['component-1', 4],
    ['component-2', 2],
  ])
})

test('allocateSalesOrder preserves fractional kit component quantities without float drift', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 0.2,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      productComponents: [
        { componentId: 'component-1', qty: 0.1, componentType: 'SIMPLE' },
      ],
    }],
    stockLevels: [
      { productId: 'component-1', warehouseId: 'warehouse-1', quantity: 0.02, reservedQty: 0 },
    ],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.equal(state.allocations?.[0]?.qty, 0.02)
  assert.equal(state.stockLevels[0].reservedQty, 0.02)
})

test('Decimal fulfillment helpers preserve repeated fractional component sums', () => {
  const graph: Map<string, FulfillmentGraphNode> = new Map([
    ['kit-1', {
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: 0,
      productComponents: Array.from({ length: 100 }, (_, index) => ({
        componentId: 'component-1',
        componentSku: `COMP-${index}`,
        qty: toDecimal('0.1'),
        componentType: 'SIMPLE',
        componentOversellAllowed: false,
      })),
    }],
  ])

  const requirements = expandFulfillmentRequirementsDecimal('kit-1', 1, graph)

  assert.equal(requirements.get('component-1')?.toString(), '10')
})

test('Decimal fulfillment availability preserves fractional kit component coverage', () => {
  const graph: Map<string, FulfillmentGraphNode> = new Map([
    ['kit-1', {
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: 0,
      productComponents: [{
        componentId: 'component-1',
        componentSku: 'COMP-1',
        qty: toDecimal('0.1'),
        componentType: 'SIMPLE',
        componentOversellAllowed: false,
      }],
    }],
  ])
  const stockMap = buildAvailableStockMap([
    { productId: 'component-1', warehouseId: 'warehouse-1', quantity: 0.02, reservedQty: 0 },
  ])

  const available = getFulfillmentAvailableQtyDecimal('kit-1', 'warehouse-1', graph, stockMap)

  assert.equal(available.toString(), '0.2')
})

test('allocateSalesOrder exposes non-oversell kit component blockers in unallocated metadata', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 2,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: true },
      }],
    },
    products: [{
      id: 'kit-1',
      sku: 'KIT-1',
      type: 'KIT',
      oversellAllowed: true,
      productComponents: [
        {
          componentId: 'component-1',
          componentSku: 'COMP-1',
          qty: 2,
          componentType: 'SIMPLE',
          componentOversellAllowed: false,
        },
        {
          componentId: 'component-2',
          componentSku: 'COMP-2',
          qty: 1,
          componentType: 'SIMPLE',
          componentOversellAllowed: true,
        },
      ],
    }],
    stockLevels: [
      { productId: 'component-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 },
      { productId: 'component-2', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 },
    ],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.unallocatedQty, 1)
  assert.deepEqual(result.unallocatedLines[0]?.componentBlockers, ['COMP-1'])
})

test('allocateSalesOrder preserves this order own reservations when reallocating', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 2,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: false },
      }],
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 2,
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 2)
})

test('allocateSalesOrder caps legacy own over-reservations to physical stock', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 5,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true },
      }],
    },
    products: [{ id: 'product-1', sku: 'SKU-1', type: 'SIMPLE', oversellAllowed: true }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 5 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 5,
    }],
  })
  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.equal(result.unallocatedQty, 3)
  assert.deepEqual(state.allocations, [{
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 2,
    fulfillmentGraphVersion: 0,
  }])
  assert.equal(state.stockLevels[0].reservedQty, 2)
})

test('buildAvailableStockMapIncludingOwnReservations warns when own allocations exceed reserved stock', () => {
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (message?: unknown) => {
    warnings.push(String(message))
  }
  try {
    const stockMap = buildAvailableStockMapIncludingOwnReservations(
      [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 1 }],
      [{ productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
    )
    assert.equal(stockMap.get('product-1')?.get('warehouse-1')?.toNumber(), 5)
    assert.match(warnings[0] ?? '', /own allocations exceed reserved stock/)
  } finally {
    console.warn = originalWarn
  }
})

test('allocateSalesOrder refuses to rebuild allocations when guarded shipments exist', async () => {
  const state = baseState({
    shipments: [{ id: 'shipment-1', orderId: 'order-1', shipmentJournalDate: null }],
  })
  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfShipmentsExist: true,
  })

  assert.equal(result.success, false)
  assert.equal(result.error, 'Order has existing shipments; reallocation refused')
  assert.deepEqual(state.allocations, [])
  assert.equal(state.stockLevels[0].reservedQty, 0)
  assert.equal(state.order.status, 'PROCESSING')
})

test('onReconciledInTx runs on the committed path (atomic backstop resolve) — o3d-67y r11', async () => {
  const state = baseState()
  let calls = 0
  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    onReconciledInTx: async () => { calls++ },
  })
  assert.equal(result.success, true)
  assert.equal(calls, 1, 'the in-tx resolve hook fires exactly once when allocation commits')
})

test('onReconciledInTx does NOT run on the refused path — the backstop stays pending for the drain (o3d-67y r11)', async () => {
  const state = baseState({
    shipments: [{ id: 'shipment-1', orderId: 'order-1', shipmentJournalDate: null }],
  })
  let calls = 0
  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfShipmentsExist: true,
    onReconciledInTx: async () => { calls++ },
  })
  assert.equal(result.success, false)
  assert.equal(calls, 0, 'a refuse must not resolve the backstop')
})

// ---------------------------------------------------------------------------
// o3d-0i5y r4 — A JOURNALED PARTIAL SHIPMENT MUST NOT TAKE THE REMEDY AWAY.
//
// r1 stops promoting a short order, r3 makes "re-allocate, create the residual shipments, dispatch
// them" reachable from PICKING/PACKING. But the FIRST step of that remedy is a re-allocation, and
// the re-allocation went through `resetAllocationAccountingIfStaged`, which refused outright once
// Group B had posted the despatched part. So the orders r3 was rescuing — part despatched, part
// posted — were stranded again.
//
// The refusal is now the invariant it stood in for: no row a journal posted against may be dropped
// or shrunk below the posted quantity. These two tests are the permit and the refusal.
// ---------------------------------------------------------------------------

test('o3d-0i5y r4: a JOURNALED short order can still be RE-ALLOCATED for its residual', async () => {
  // The exact shape r1 leaves behind, one daily batch later. 3 ordered, 2 allocated and despatched,
  // Group B has posted that shipment, and stock for the last unit has since arrived. Before this,
  // the re-allocation the operator is told to perform threw before writing anything.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'PICKING',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 3, reservedQty: 0 }],
    allocations: [{
      id: 'alloc-posted',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
      // r5: `unitCostBase`, not `unitCost`. parseCostLayerSnapshot DROPS an entry without it, so the
      // r4 fixture pinned nothing — every assertion about what a previous A2 pass had accounted for
      // this row would have been made against an empty snapshot.
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4 }],
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      warehouseId: 'warehouse-1',
      shipmentJournalDate: new Date('2026-01-02T00:00:00Z'),
    }],
    shipmentLines: [{ shipmentId: 'shipment-1', lineId: 'line-1', productId: 'product-1', qty: 2 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  // The whole claim: 1 outstanding + the 2 already posted, per the o3d-4kfh contract. That is what
  // `confirmSalesOrderShipments` subtracts the committed 2 from to raise the residual shipment.
  const own = (state.allocations ?? []).find((row) => row.orderId === 'order-1')
  assert.equal(Number(own?.qty), 3)
  // AND the evidence Group B posted through is untouched: same row, same id, same pinned layers.
  // A delete+recreate would leave the numbers identical and break both.
  assert.equal(own?.id, 'alloc-posted', 'the allocation identity the shipment snapshot references survives')
  assert.deepEqual(
    own?.costLayerSnapshot,
    [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4 }],
    'and so does the cost snapshot the refund reversal relieves against',
  )
  // r5 REVERSES r4's verdict here, and the reason r4 gave is now handled where it belongs. r4 kept
  // the stamp because a re-stage would re-post the journaled shipment's value and blank the pinned
  // snapshots — both true of the A2 pass r4 was looking at, and neither true of the one that runs
  // now: it excludes journaled shipments and leaves an already-pinned row alone. Keeping the stamp
  // meant the third unit — the whole reason this rebuild is permitted — was never reclassified at
  // all, while Group B still credited Allocated Inventory for it on despatch.
  assert.equal(
    state.order.inventoryAllocatedDate,
    null,
    'the A2 stamp is released so the residual unit can be reclassified — keeping it strands the unit outside accounting',
  )
  // Only the residual unit is newly reserved; the despatched 2 gave their reservation back already.
  assert.equal(state.stockLevels[0].reservedQty, 1)
})

test('o3d-0i5y r4: an allocation that would SHRINK a posted row is still refused, and says which row', async () => {
  // The case the original blanket refusal genuinely existed for. Declared directly against the
  // guard, because `allocateSalesOrder` cannot produce it — `persistedAllocations` re-adds every
  // committed shipment line — and a refusal that only exists inside a caller that can never reach
  // it is not a guard.
  const { tx, salesOrderUpdates, allocationUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
  })

  await assert.rejects(
    () => resetAllocationAccountingIfStaged(
      tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
      'order-1',
      {
        nextAllocations: [{
          lineId: 'line-1',
          productId: 'product-1',
          warehouseId: 'warehouse-1',
          qty: toDecimal('1'),
        }],
      },
    ),
    (error: Error) => {
      assert.match(error.message, /Cannot reduce an allocation below the quantity already posted/)
      assert.match(error.message, /product-1 @ warehouse-1 on line line-1/, 'names the row')
      assert.match(error.message, /posted 2, allocation would keep 1/, 'and the size of the shortfall')
      assert.match(error.message, /Process a refund or return/, 'and a remedy the operator can actually perform')
      return true
    },
  )
  assert.deepEqual(salesOrderUpdates, [], 'and it refuses BEFORE touching the A2 stamp')
  assert.deepEqual(allocationUpdates, [], 'or the cost snapshots')
})

test('o3d-0i5y r4: a caller that declares NO set is still refused — and is told which button does declare one', async () => {
  // updateAllocation / addAllocation / the cancellation and teardown releases all call the guard
  // without a set. They cannot be permitted, because there is nothing to check them against; what
  // changes is that the refusal now names a remedy that exists, instead of "contact finance".
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
  })

  await assert.rejects(
    () => resetAllocationAccountingIfStaged(
      tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
      'order-1',
    ),
    (error: Error) => {
      assert.match(error.message, /Cannot modify allocations one row at a time/)
      assert.match(error.message, /Use Re-Allocate on the order instead/)
      return true
    },
  )
  assert.deepEqual(salesOrderUpdates, [])
})

test('assertReservationReleaseDelta verifies exact per-scope reservation release', () => {
  assert.doesNotThrow(() => assertReservationReleaseDelta(
    [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: 5 }],
    [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: 3 }],
    [{ productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
  ))

  assert.throws(
    () => assertReservationReleaseDelta(
      [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: 5 }],
      [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: 4 }],
      [{ productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
    ),
    /Reservation release invariant failed/,
  )

  assert.throws(
    () => assertReservationReleaseDelta(
      [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: 1 }],
      [{ productId: 'product-1', warehouseId: 'warehouse-1', reservedQty: -1 }],
      [{ productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
    ),
    /reservedQty drifted below allocation/,
  )
})

test('cancelSalesOrderFulfillmentState aggregates multi-scope reservation release deltas', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
    },
    stockLevels: [
      { productId: 'product-a', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 7 },
      { productId: 'product-b', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 3 },
      { productId: 'product-a', warehouseId: 'warehouse-2', quantity: 20, reservedQty: 2 },
    ],
    allocations: [
      { orderId: 'order-1', lineId: 'line-1', productId: 'product-a', warehouseId: 'warehouse-1', qty: 2 },
      { orderId: 'order-1', lineId: 'line-2', productId: 'product-a', warehouseId: 'warehouse-1', qty: 3 },
      { orderId: 'order-1', lineId: 'line-3', productId: 'product-b', warehouseId: 'warehouse-1', qty: 3 },
      { orderId: 'order-1', lineId: 'line-4', productId: 'product-a', warehouseId: 'warehouse-2', qty: 2 },
    ],
    shipments: [{ id: 'shipment-1', orderId: 'order-1', status: 'PICKING', shipmentJournalDate: null }],
  })
  const client = createClient(state)

  const result = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })

  assert.equal(result.previousStatus, 'ALLOCATED')
  assert.equal(result.releasedAllocationCount, 4)
  assert.equal(result.deletedShipmentCount, 1)
  assert.equal(state.order.status, 'CANCELLED')
  assert.deepEqual(state.allocations, [])
  assert.deepEqual(state.shipments, [])
  assert.deepEqual(state.stockLevels.map((row) => [row.productId, row.warehouseId, row.reservedQty]), [
    ['product-a', 'warehouse-1', 2],
    ['product-b', 'warehouse-1', 0],
    ['product-a', 'warehouse-2', 0],
  ])
})

test('cancelSalesOrderFulfillmentState refuses a partially-shipped order with a journaled shipment', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    // A2 never ran (no inventoryAllocatedDate) but a partial shipment was
    // dispatched and posted to accounting — cancelling would orphan its COGS.
    shipments: [{ id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-06-01T00:00:00.000Z') }],
  })
  const client = createClient(state)

  await assert.rejects(
    () => cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' }),
    /Cannot cancel an order with a dispatched shipment/,
  )
  assert.equal(state.order.status, 'ALLOCATED')
})

test('o3d-hqvrp.41: a manual cancel of an order with a POSTED invoice is refused, permanently, and changes nothing', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    postedInvoiceSync: { id: 'sync-9', connector: 'xero', type: 'SALES_INVOICE' },
  })
  const client = createClient(state)

  const error = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' }).catch((e) => e)

  assert.match(String(error?.message), /already posted to xero \(sync-9\).*Refund the order in full first/)
  assert.equal(isPermanentStatusTransitionError(error), true)
  assert.equal(state.order.status, 'ALLOCATED')
  assert.equal(state.stockLevels[0].reservedQty, 3)
  assert.equal(state.allocations?.length, 1)
})

test('o3d-hqvrp.41: a storefront-driven cancel (bypass) still lands but records a WARNING naming the posted invoice', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    postedInvoiceSync: { id: 'sync-9', connector: 'xero', type: 'SALES_INVOICE' },
  })
  const client = createClient(state)

  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1', bypass: true })

  assert.equal(state.order.status, 'CANCELLED')
  const warning = activityLogWrites.find((row) => row.action === 'cancelled_with_posted_invoice')
  assert.ok(warning, 'a cancelled_with_posted_invoice activity is written')
  assert.equal(warning.level, 'WARNING')
  assert.match(String(warning.description), /sync-9/)
  // A durable operator task on the order, not just an activity row; the remedy offers only steps that exist (a cancelled order cannot be refunded).
  assert.equal(operatorTaskWrites.length, 1)
  assert.equal(operatorTaskWrites[0].reason, 'CANCELLED_POSTED_INVOICE')
  assert.equal(operatorTaskWrites[0].orderId, 'order-1')
  assert.match(String(operatorTaskWrites[0].queryText), /credit note against it in xero by hand/)
  assert.doesNotMatch(String(operatorTaskWrites[0].queryText), /refund the order/i)
  assert.doesNotMatch(String(warning.description), /refund the order/i)
})

test('o3d-hqvrp.41: an AUTOMATED cancel (approved EU withdrawal, no bypass) is never refused for a posted invoice: it lands and raises the task', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    postedInvoiceSync: { id: 'sync-9', connector: 'xero', type: 'SALES_INVOICE' },
  })
  const client = createClient(state)

  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1', automated: true })

  assert.equal(state.order.status, 'CANCELLED')
  assert.equal(operatorTaskWrites.length, 1)
  assert.equal(operatorTaskWrites[0].reason, 'CANCELLED_POSTED_INVOICE')
})

test('o3d-hqvrp.41: a repeated storefront cancel does not raise a second task for the same invoice', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    postedInvoiceSync: { id: 'sync-9', connector: 'xero', type: 'SALES_INVOICE' },
  })
  const client = createClient(state)
  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1', bypass: true })
  state.order.status = 'ALLOCATED'
  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1', bypass: true })
  assert.equal(operatorTaskWrites.length, 1)
})

test('o3d-hqvrp.41: a WooCommerce invoice number with no proven ledger row is NOT a posted invoice', async () => {
  const state = baseState({ order: { ...baseState().order, status: 'ALLOCATED' } })
  Object.assign(state.order, { invoiceNumber: 'INV-0042', shoppingLinks: [{ connector: 'woocommerce' }] })
  const client = createClient(state)
  const error = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' }).catch((e) => e)
  assert.doesNotMatch(String(error?.message ?? ''), /already posted/)
})

test('o3d-hqvrp.41: an invoice number IMS minted itself (no external connector) is not evidence of a posted invoice', async () => {
  const state = baseState({ order: { ...baseState().order, status: 'ALLOCATED' } })
  Object.assign(state.order, { invoiceNumber: 'INV-0042', shoppingLinks: [] })
  const client = createClient(state)
  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })
  assert.equal(state.order.status, 'CANCELLED')
})

test('o3d-hqvrp.41: a fully refunded order with a posted invoice may be cancelled (the credit note is the reversal)', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED', refundStatus: 'FULL' },
    postedInvoiceSync: { id: 'sync-9', connector: 'xero', type: 'SALES_INVOICE' },
  })
  const client = createClient(state)

  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })
  assert.equal(state.order.status, 'CANCELLED')
})

test('o3d-7o0: cancelSalesOrderFulfillmentState REFUSES while an invoice post is on the wire', async () => {
  // The cancel side of the posting-intent protocol. The processor's fresh PROCESSING claim is the
  // intent; both paths take lockSalesOrder first, so the cancellation either sees the claim (here) or
  // the guard sees the CANCELLED this would have written. Refusing is the only outcome that does not
  // leave a receivable in Xero for a sale that never happened.
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    syncPostingClaim: {
      id: 'sync-1',
      connector: 'xero',
      type: 'SALES_INVOICE',
      processingStartedAt: new Date('2026-04-01T11:58:00.000Z'),
    },
  })
  const client = createClient(state)

  const error = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' }).catch((e) => e)

  // The SPECIFIC reason, naming the row an operator can go and look at.
  assert.match(String(error?.message), /while its xero SALES_INVOICE is being posted \(sync log sync-1/)
  assert.equal(state.order.status, 'ALLOCATED', 'the order is NOT cancelled')
  assert.equal(state.stockLevels[0].reservedQty, 3, 'and nothing was released before the refusal')
  assert.deepEqual(state.allocations?.length, 1, 'nor were the allocations deleted')
  // Transient: the claim ages out within fifteen minutes, so an inbound Woo cancellation must RETRY
  // rather than acknowledge and drop a real status change.
  assert.equal(isPermanentStatusTransitionError(error), false)
})

test('a SHIPPED order WITH a dispatched shipment refuses PERMANENTLY', async () => {
  // Goods actually left, so this refusal can never become valid — the webhook may acknowledge it.
  const state = baseState({
    order: { ...baseState().order, status: 'SHIPPED' },
    shipments: [{ id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null }],
  })
  const client = createClient(state)

  const error = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' }).catch((e) => e)
  assert.match(String(error?.message), /Cannot cancel a shipped order/)
  assert.equal(isPermanentStatusTransitionError(error), true)
})

test('a FALSE-SHIPPED order (no dispatch evidence) is REPAIRED and cancelled, not refused (o3d-gz6)', async () => {
  // SalesOrder.status alone is not proof of dispatch: importWcOrder writes the configurable WooCommerce
  // status mapping straight into it, so a store can map a status to SHIPPED on an order that has no
  // shipment at all. Rather than refuse the Woo cancellation forever (it exhausted its retries and
  // dead-lettered), repair the unreliable status to its pre-ship state and let the cancel release
  // fulfilment and reach CANCELLED.
  const state = baseState({
    order: { ...baseState().order, status: 'SHIPPED' },
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    shipments: [],
  })
  const client = createClient(state)

  const result = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })

  assert.equal(result.repairedFalseShipped, true, 'the false-SHIPPED anomaly is flagged for audit')
  assert.equal(result.previousStatus, 'SHIPPED')
  assert.equal(result.releasedAllocationCount, 1)
  assert.equal(state.order.status, 'CANCELLED', 'the cancel now completes instead of dead-lettering')
  assert.equal(state.stockLevels[0].reservedQty, 0, 'reservations are released')
})

test('a FALSE-SHIPPED order with no allocations still cancels (repairs to PROCESSING) (o3d-gz6)', async () => {
  const state = baseState({
    order: { ...baseState().order, status: 'SHIPPED' },
    allocations: [],
    shipments: [],
  })
  const client = createClient(state)

  const result = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })
  assert.equal(result.repairedFalseShipped, true)
  assert.equal(state.order.status, 'CANCELLED')
})

test('updateSalesOrderStatusUnderLock refuses PICKING when allocations disappeared before locked update', async () => {
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
    },
    allocations: [],
  })
  const client = createClient(state)

  await assert.rejects(
    () => updateSalesOrderStatusUnderLock(client as never, {
      orderId: 'order-1',
      targetStatus: 'PICKING',
      beforeUpdate: async ({ tx }) => {
        const allocCount = await tx.orderAllocation.count({ where: { orderId: 'order-1' } })
        if (allocCount === 0) {
          throw new Error('Cannot start picking — no products have been allocated. Allocate stock first.')
        }
      },
    }),
    /Cannot start picking/,
  )
  assert.equal(state.order.status, 'ALLOCATED')
})

// --- concurrency: the payment path can advance an order that is then cancelled/held before the
// allocation row lock. The under-lock status must decide, not the stale pre-lock read (o3d-2s8). ---

/** Model a concurrent status change that committed between the pre-lock read and the row lock: the
 *  order's REAL (stored) status is already the new value, but the pre-lock `so` read (many-field
 *  select) still returns the stale value. The under-lock read (select: { status }) stays truthful. If
 *  the fix works, decisions use the real status, not the stale one. */
function withStalePreLockStatus(state: MemoryState, staleStatus: string): AllocationServiceClient {
  const client = createClient(state) as unknown as {
    salesOrder: { findUnique: (a: { select?: Record<string, unknown> }) => Promise<{ status: string } | null> }
  }
  const real = client.salesOrder.findUnique
  client.salesOrder.findUnique = async (args) => {
    const row = await real(args)
    if (!row) return row
    const sel = args?.select ?? {}
    // Only the big pre-lock `so` read is stale. The under-lock read selects status (+refundStatus)
    // and the reset read selects inventoryAllocatedDate; leave both truthful.
    const isUnderLockRead = 'status' in sel && !('lines' in sel)
    const isResetRead = 'inventoryAllocatedDate' in sel
    if (!isUnderLockRead && !isResetRead) row.status = staleStatus
    return row
  }
  return client as unknown as AllocationServiceClient
}

test('allocateSalesOrder on a CANCELLED order deallocates (releases, no reserve, stays CANCELLED)', async () => {
  // A cancelled order must hold no reservations. Allocation becomes pure deallocation — NOT a refusal
  // that would strand its existing allocations.
  const state = baseState({
    order: { ...baseState().order, status: 'CANCELLED' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
  })
  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(state.allocations, [], 'existing allocations released and deleted')
  assert.equal(state.stockLevels[0].reservedQty, 0, 'reservations released')
  assert.equal(state.order.status, 'CANCELLED', 'not resumed to ALLOCATED')
})

test('allocateSalesOrder does NOT resume a held order (PROCESSING→ON_HOLD committed before the lock)', async () => {
  // Real status is ON_HOLD; the stale pre-lock read still says PROCESSING. Off the stale value the
  // code would promote to ALLOCATED — the fix uses the under-lock ON_HOLD and does not.
  const state = baseState({ order: { ...baseState().order, status: 'ON_HOLD' } })
  const client = withStalePreLockStatus(state, 'PROCESSING')

  await allocateSalesOrder(client, { orderId: 'order-1' })

  assert.equal(state.stockLevels[0].reservedQty, 3, 'stock still reserved for the held order')
  assert.equal(state.order.status, 'ON_HOLD', 'a held order is NOT promoted to ALLOCATED off stale status')
})

test('allocateSalesOrder cancelled before the lock is a clean deallocation, not a stale resume', async () => {
  // Real status is CANCELLED; the stale pre-lock read says PROCESSING.
  const state = baseState({
    order: { ...baseState().order, status: 'CANCELLED' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
  })
  const client = withStalePreLockStatus(state, 'PROCESSING')

  await allocateSalesOrder(client, { orderId: 'order-1' })

  assert.deepEqual(state.allocations, [], 'released and deleted, not re-reserved')
  assert.equal(state.stockLevels[0].reservedQty, 0)
  assert.equal(state.order.status, 'CANCELLED', 'not resumed to ALLOCATED off the stale PROCESSING read')
})

test('allocateSalesOrder on a fully-refunded order (refundStatus=FULL) deallocates, even at full monetary refund with non-zero line qty', async () => {
  // FULL is a MONETARY classification: a full-value refund can leave product quantities unrefunded
  // (amount-only/shipping refund). Line demand would be non-zero, but the order must hold no
  // reservations — so FULL is zero-demand under the lock, not a re-reservation.
  const state = baseState({
    order: { ...baseState().order, status: 'PROCESSING', refundStatus: 'FULL' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
    // No refundLines — models a full monetary refund that did NOT refund product quantity.
  })
  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(state.allocations, [], 'reservations released and allocations deleted')
  assert.equal(state.stockLevels[0].reservedQty, 0, 'no stock reserved for a fully-refunded order')
  assert.notEqual(state.order.status, 'ALLOCATED', 'a fully-refunded order is not promoted/fulfilled')
})

// --- o3d-6ab: under-lock ELIGIBILITY guard. The tests above prove the order's OWN state is
// revalidated under the lock (CANCELLED/FULL refund). These prove the CALLER'S PREMISE is too: batch
// callers select candidates by status outside the lock, and by the time the lock is granted the order
// may no longer want allocating at all. requireStatusUnderLock makes that an explicit no-op. ---

const BATCH_ELIGIBLE = ['PROCESSING', 'ALLOCATED'] as const

test('o3d-6ab: PROCESSING→ON_HOLD between selection and the lock is an explicit no-op, not a re-reservation', async () => {
  // The exact race: the caller selected this order while it was PROCESSING; ON_HOLD committed before
  // the lock was granted. Without the guard the release/delete/recreate below still runs and re-reserves
  // stock for a held order (that is what the older "does NOT resume a held order" test documents —
  // it asserts reservedQty 3). With the guard the whole transaction is a no-op.
  const state = baseState({ order: { ...baseState().order, status: 'ON_HOLD' } })
  const client = withStalePreLockStatus(state, 'PROCESSING')

  const result = await allocateSalesOrder(client, {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, true, 'reported as an explicit skip')
  assert.equal(result.skippedStatus, 'ON_HOLD', 'reports the under-lock status that caused the skip')
  assert.equal(result.error, undefined, 'a stale premise is NOT an error — callers must not log a failure')
  assert.equal(result.allocationCount, 0)
  assert.equal(state.stockLevels[0].reservedQty, 0, 'no stock reserved for the held order')
  assert.deepEqual(state.allocations, [], 'no allocation rows created')
  assert.equal(state.order.status, 'ON_HOLD', 'status untouched')
})

test('o3d-6ab: a skip leaves EXISTING allocations and reservations completely untouched', async () => {
  // The no-op must be total: it must not release-and-delete either. The held order keeps whatever it
  // already held until whoever held it decides otherwise.
  const state = baseState({
    order: { ...baseState().order, status: 'ON_HOLD' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, true)
  assert.equal(state.stockLevels[0].reservedQty, 3, 'existing reservation NOT released')
  assert.equal(state.allocations?.length, 1, 'existing allocation rows NOT deleted/recreated')
})

test('o3d-6ab: an order that already advanced past PROCESSING (→PICKING) is skipped', async () => {
  // Not just ON_HOLD: anything the caller did not select for. A picker is working the order; rebuilding
  // its allocation under them would churn rows that the pick is already based on.
  const state = baseState({ order: { ...baseState().order, status: 'PICKING' } })
  const client = withStalePreLockStatus(state, 'PROCESSING')

  const result = await allocateSalesOrder(client, {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, true)
  assert.equal(result.skippedStatus, 'PICKING')
  assert.equal(state.stockLevels[0].reservedQty, 0, 'no re-reservation under the picker')
})

test('o3d-6ab: a still-eligible order allocates normally with the guard set', async () => {
  // The guard must not break the common case it is wrapping.
  const state = baseState()
  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, undefined, 'not skipped')
  assert.equal(result.success, true)
  assert.equal(result.allocationCount, 1)
  assert.equal(state.stockLevels[0].reservedQty, 3)
  assert.equal(state.order.status, 'ALLOCATED')
})

test('o3d-6ab: without requireStatusUnderLock the guard is inert (existing callers unchanged)', async () => {
  // Opt-in only. User/event-driven callers allocate a specific order on purpose and must keep the
  // pre-existing behaviour, including on a held order.
  const state = baseState({ order: { ...baseState().order, status: 'ON_HOLD' } })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.skipped, undefined)
  assert.equal(state.stockLevels[0].reservedQty, 3, 'unchanged pre-o3d-6ab behaviour')
})

test('o3d-6ab: the guard does NOT suppress the CANCELLED deallocation', async () => {
  // CANCELLED is not in the eligible set, but it takes the zero-demand path, which RELEASES. Turning
  // that into a no-op would strand reservations on a cancelled order — strictly worse than the bug.
  const state = baseState({
    order: { ...baseState().order, status: 'CANCELLED' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, undefined, 'deallocation is not skipped')
  assert.deepEqual(state.allocations, [], 'released and deleted')
  assert.equal(state.stockLevels[0].reservedQty, 0)
})

test('o3d-6ab: the guard does NOT suppress the fully-refunded (refundStatus=FULL) deallocation on a HELD order', async () => {
  // Both conditions at once: an ineligible status AND zero monetary demand. Release still wins.
  const state = baseState({
    order: { ...baseState().order, status: 'ON_HOLD', refundStatus: 'FULL' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 3 }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.skipped, undefined)
  assert.deepEqual(state.allocations, [], 'a fully-refunded held order still releases')
  assert.equal(state.stockLevels[0].reservedQty, 0)
})

test('o3d-6ab: refuseIfShipmentsExist still wins over the guard and reports the refusal', async () => {
  // Both guards are opt-in and both are no-ops; the shipment refusal is the one that carries an error
  // string the batch callers already treat as benign, so it must not be masked by a skip.
  const state = baseState({
    order: { ...baseState().order, status: 'ON_HOLD' },
    shipments: [{ id: 'shipment-1', orderId: 'order-1', status: 'PENDING', shipmentJournalDate: null }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfShipmentsExist: true,
    requireStatusUnderLock: BATCH_ELIGIBLE,
  })

  assert.equal(result.refused, true)
  assert.equal(result.skipped, undefined)
  assert.equal(result.error, 'Order has existing shipments; reallocation refused')
})

test('o3d-6ab: onReconciledInTx does NOT run on a skipped allocation (backstop stays pending)', async () => {
  // A skip commits nothing, so a durable backstop must NOT be marked resolved — it has to retry once
  // the order is eligible again.
  const state = baseState({ order: { ...baseState().order, status: 'ON_HOLD' } })
  let ran = false

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    requireStatusUnderLock: BATCH_ELIGIBLE,
    onReconciledInTx: async () => { ran = true },
  })

  assert.equal(result.skipped, true)
  assert.equal(ran, false, 'the backstop resolve did not run on the no-op path')
})

// ---------------------------------------------------------------------------
// o3d-i5it — re-allocating an UNCHANGED set must write nothing.
//
// The reset + release/delete/recreate/reserve cycle used to run unconditionally.
// With the o3d-9lx sweep rotating every 15 minutes over every order with
// outstanding demand — including permanent partial backorders that cannot improve —
// that meant destructively rewriting them forever. Clearing inventoryAllocatedDate
// and the cost snapshots on an already-processed Group A2 order lets the next daily
// batch post the SAME inventory reclassification again, and AccountingSyncLog has no
// uniqueness constraint that would stop the later-dated journal.
// ---------------------------------------------------------------------------

test('allocationSetsMatch: identical sets match regardless of row order (o3d-i5it)', () => {
  const persisted = [
    { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) },
    { lineId: 'l2', productId: 'p2', warehouseId: 'w1', qty: toDecimal(3) },
  ]
  const computed = [
    { lineId: 'l2', productId: 'p2', warehouseId: 'w1', qty: toDecimal(3) },
    { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) },
  ]
  assert.equal(allocationSetsMatch(persisted, computed), true)
})

test('allocationSetsMatch: a quantity difference is a change (o3d-i5it)', () => {
  const persisted = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) }]
  const computed = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(3) }]
  assert.equal(allocationSetsMatch(persisted, computed), false)
})

test('allocationSetsMatch: a different warehouse for the same line is a change (o3d-i5it)', () => {
  const persisted = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) }]
  const computed = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w2', qty: toDecimal(2) }]
  assert.equal(allocationSetsMatch(persisted, computed), false)
})

test('allocationSetsMatch: a differing row COUNT is a change in both directions (o3d-i5it)', () => {
  const one = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) }]
  const two = [
    { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) },
    { lineId: 'l2', productId: 'p2', warehouseId: 'w1', qty: toDecimal(1) },
  ]
  assert.equal(allocationSetsMatch(one, two), false)
  assert.equal(allocationSetsMatch(two, one), false)
})

test('allocationSetsMatch: equal VALUE at different Decimal scale still matches (o3d-i5it)', () => {
  // OrderAllocation.qty persists at Decimal(12,4). A computed value that differs only in
  // representation must not read as a change, or the check never fires and the whole
  // short-circuit is dead code.
  const persisted = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal('2.0000') }]
  const computed = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) }]
  assert.equal(allocationSetsMatch(persisted, computed), true)
})

test('allocationSetsMatch: an empty set matches an empty set (o3d-i5it)', () => {
  // A zero-demand order that already has no allocations must not be rewritten either.
  assert.equal(allocationSetsMatch([], []), true)
})

test('allocationSetsMatch: duplicate persisted keys are never treated as canonical (o3d-i5it)', () => {
  // Two rows on the same (line, warehouse, product) is not a set mergeAllocationRows could
  // produce. Treating it as a match would leave corrupt data in place forever, so it must
  // report a change and let the rewrite normalise it.
  const persisted = [
    { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(1) },
    { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(1) },
  ]
  const computed = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal(2) }]
  assert.equal(allocationSetsMatch(persisted, computed), false)
})

test('re-allocating an unchanged set preserves accounting state and emits no syncs (o3d-i5it)', async () => {
  // A partial backorder that is already fully allocated for the stock that exists: line qty 3,
  // only 2 units on hand, 2 already allocated and reserved, and Group A2 has already stamped
  // inventoryAllocatedDate. The sweep re-runs this every 15 minutes and can never improve it.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })
  // The client is built FIRST so the snapshot is taken of the normalised rows — a real read always
  // returns `fulfillmentGraphVersion` (NOT NULL DEFAULT 0), so comparing a pre-normalisation
  // fixture against a post-read row would fail on the double's own shape rather than on churn.
  const client = createClient(state)
  const before = {
    allocations: (state.allocations ?? []).map((row) => ({ ...row })),
    reservedQty: state.stockLevels[0].reservedQty,
    inventoryAllocatedDate: state.order.inventoryAllocatedDate,
  }

  const result = await allocateSalesOrder(client, { orderId: 'order-1' })

  // The report is still faithful: 2 of 3 allocated, 1 outstanding.
  assert.equal(result.allocationCount, 1, 'one allocation row')
  assert.deepEqual(state.allocations, before.allocations, 'allocations untouched')
  assert.equal(state.stockLevels[0].reservedQty, before.reservedQty, 'no reservation churn')
  assert.equal(
    state.order.inventoryAllocatedDate,
    before.inventoryAllocatedDate,
    'inventoryAllocatedDate must SURVIVE — clearing it lets the daily batch re-post the same A2 journal',
  )
  assert.deepEqual(result.syncProductIds, [], 'nothing moved, so nothing to push to the storefront')
  // Row VALUES being equal is not evidence: a delete+recreate leaves them identical. The write
  // counters are what prove the destructive cycle was skipped rather than repeated.
  assert.equal(writeCounts.allocationDeletes, 0, 'no deleteMany')
  assert.equal(writeCounts.allocationCreates, 0, 'no re-create')
})

test('o3d-4kfh r6 (finding 3): an unchanged re-allocation REPAIRS an invalid draft, it does not preserve it', async () => {
  // REPLACES the r5 characterisation test, which built exactly this fixture — a 5-unit PENDING
  // draft backed by a 2-unit allocation — and asserted the draft SURVIVED. That test encoded the
  // defect: r5 skipped `reconcilePendingShipments` on the unchanged path on the reasoning that "a
  // run that rewrote nothing cannot have invalidated a draft". True, and beside the point — the
  // draft was invalidated EARLIER, and the widened backorder allocator routinely selects
  // draft-bearing orders and computes an identical set. Start Picking (or a WMS transition) then
  // failed on a shipment nothing backed, instead of the allocator repairing it.
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
    shipments: [{ id: 'draft-1', orderId: 'order-1', status: 'PENDING', warehouseId: 'warehouse-1', shipmentJournalDate: null, trackingNumber: 'TRACK-1' }],
    shipmentLines: [{ shipmentId: 'draft-1', lineId: 'line-1', productId: 'product-1', qty: 5 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(writeCounts.allocationDeletes, 0, 'the allocation set really was unchanged — this IS the short-circuit path')
  assert.equal(writeCounts.allocationCreates, 0)
  assert.deepEqual(
    result.retiredPendingShipments?.map((row) => row.id),
    ['draft-1'],
    'the unbacked draft is retired, not left for Start Picking to fail on',
  )
  assert.deepEqual((state.shipments ?? []).map((row) => row.id), [], 'and it is gone from the database')
  assert.equal((state.shipmentLines ?? []).length, 0, 'with its lines')
  assert.equal(activityLogWrites.length, 1, 'and the durable identity record is written for it')
  assert.equal(
    (activityLogWrites[0] as { metadata: { retiredTrackingNumbers: string[] } }).metadata.retiredTrackingNumbers[0],
    'TRACK-1',
    'carrying the purchased label the operator now has to cancel with the carrier',
  )
  assert.deepEqual(
    txWriteOrder,
    ['activityLog.create', 'shipment.deleteMany'],
    'evidence before destruction, on the unchanged path too',
  )
})

test('o3d-4kfh r6 (finding 3): an unchanged, FULLY BACKED order still writes absolutely nothing (o3d-i5it)', async () => {
  // The churn property the short-circuit was built for, restated as the boundary of the repair
  // above. The 15-minute reallocation sweep reaches this branch on perfectly ordinary orders; a
  // draft carrying a tracking number must survive it untouched, and nothing at all may be written —
  // no accounting reset, no allocation churn, no reservation movement, no audit noise.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{ orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 }],
    // Backed EXACTLY by the row: 2 allocated, 2 drafted.
    shipments: [{ id: 'draft-1', orderId: 'order-1', status: 'PENDING', warehouseId: 'warehouse-1', shipmentJournalDate: null, trackingNumber: 'TRACK-KEEP' }],
    shipmentLines: [{ shipmentId: 'draft-1', lineId: 'line-1', productId: 'product-1', qty: 2 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(writeCounts.allocationDeletes, 0)
  assert.equal(writeCounts.allocationCreates, 0)
  assert.deepEqual(result.retiredPendingShipments, [], 'nothing retired')
  assert.deepEqual((state.shipments ?? []).map((row) => row.id), ['draft-1'], 'the draft survives')
  assert.equal(state.shipments?.[0].trackingNumber, 'TRACK-KEEP', 'with its label metadata')
  assert.equal(state.stockLevels[0].reservedQty, 2, 'no reservation churn')
  assert.equal(
    state.order.inventoryAllocatedDate?.toISOString(),
    '2026-01-01T00:00:00.000Z',
    'and the A2 stamp survives — clearing it lets the daily batch re-post the same journal',
  )
  assert.deepEqual(txWriteOrder, [], 'no audit row, so the real retirements are not drowned every 15 minutes')
})

test('a genuine allocation change still resets accounting state (o3d-i5it), keeping a standing A2 debit (o3d-o97 r4)', async () => {
  // The other side of the o3d-i5it line: more stock has arrived, so the set really does change and
  // the reset must still run.
  //
  // o3d-o97 r4: what the reset may NOT do is clear the A2 record. This order is stamped with an
  // unrecorded amount and no journal id — the shape of every order staged before the attribution
  // columns existed — so nothing proves its debit was never raised. Nulling the stamp would let
  // Group A2, which selects on `inventoryAllocatedDate: null`, raise a SECOND debit at the new pins
  // while destroying the only record of the first, which nothing could then ever relieve. The
  // ALLOCATION CHANGE still happens; only the evidence survives it.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 2 }],
    allocations: [{
      id: 'alloc-a',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.allocations?.[0].qty, 3, 'the extra unit was allocated')
  assert.equal(
    state.order.inventoryAllocatedDate?.toISOString(),
    '2026-01-01T00:00:00.000Z',
    'the A2 stamp SURVIVES: A2 will not re-post an order it can still see a stamp on',
  )
  assert.equal(
    activityLogWrites.filter((entry) => (entry as { action: string }).action === 'allocation_accounting_stage_retained').length,
    1,
    'and the retention is recorded where an operator can see it',
  )
  assert.ok(result.syncProductIds.includes('product-1'), 'and still pushes the storefront update')
  // o3d-0i5y r4: the cycle is no longer DESTRUCTIVE. The quantity moved on the row that was
  // already there, so the row keeps the id a dispatched shipment line's cost snapshot references
  // (`orderAllocationId`) — a delete+recreate would leave these same numbers behind a new id, and
  // the next refund would relieve nothing and over-reverse.
  assert.equal(state.allocations?.[0].id, 'alloc-a', 'and the row was updated in place, not replaced')
  assert.equal(writeCounts.allocationDeletes, 0, 'nothing was deleted — the scope is still wanted')
  assert.equal(writeCounts.allocationCreates, 0, 'and nothing re-created')
  assert.ok(writeCounts.allocationUpdateManys > 0, 'the change was written, as an in-place update')
})

test('o3d-0i5y r4: a scope the new set DROPS is deleted, and only that scope', async () => {
  // The other half of the reconcile-by-key rewrite. Warehouse-2 loses its stock, so the whole claim
  // moves to warehouse-1: the w2 row must go, and the w1 row must survive with its identity.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 3,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false },
      }],
    },
    warehouses: [
      { id: 'warehouse-1', code: 'MAIN', name: 'Main', active: true, availableForSale: true, isDefault: true, syncToStore: false },
      { id: 'warehouse-2', code: 'SEC', name: 'Second', active: true, availableForSale: true, isDefault: false, syncToStore: false },
    ],
    stockLevels: [
      { productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 2 },
      { productId: 'product-1', warehouseId: 'warehouse-2', quantity: 1, reservedQty: 1 },
    ],
    allocations: [
      { id: 'alloc-w1', orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: 2 },
      { id: 'alloc-w2', orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-2', qty: 1 },
    ],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const remaining = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(
    remaining.map((row) => `${row.id}:${row.warehouseId}:${Number(row.qty)}`),
    ['alloc-w1:warehouse-1:3'],
    'the surviving scope kept its identity, the dropped one really was removed',
  )
  assert.equal(state.stockLevels[1].reservedQty, 0, 'and warehouse-2 got its reservation back')
})

test('an allocation change does NOT clear the A2 stamp on a CANCELLED journal either (o3d-o97 r5)', async () => {
  // r4 made a CANCELLED journal one of the three POSITIVE proofs that no pounds stand, and cleared
  // the stamp, the amount and the attribution on it. CANCELLED is not that. It is written by the
  // cross-connector orphan sweep (whose own comment records an unscoped run cancelling the rows of
  // the connector that had just become ACTIVE), by `cancelPendingSalesInvoiceSyncForOrder`, and by
  // an operator — and a claimed row is retired without anyone being able to see whether the remote
  // call already landed, because the processors post BEFORE persisting SYNCED.
  //
  // WORKED. A2 debits £40 under journal a2-log-1 and it reaches Xero; the row is later marked
  // CANCELLED. This allocation edit then runs:
  //   r4  the stamp and the £40 are nulled. Group A2 selects on `inventoryAllocatedDate: null`, so
  //       the next run re-values the order at its new pins — 3 units now, say £52 — and raises a
  //       SECOND debit. Allocated Inventory holds £92 with £52 on record; the eventual refund
  //       reverses the £52 it can see and the original £40 stands for ever, with the only evidence
  //       of it deleted by the very write that made the second debit possible.
  //   r5  the record is KEPT, A2 never re-posts, and `recreateMissingDailyBatchLogs` re-raises the
  //       journal if it genuinely never landed (a CANCELLED log does not count as live there).
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
      allocationBatchAmount: 40,
      allocationBatchSyncLogId: 'a2-log-1',
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })
  state.accountingSyncLogs = [{ id: 'a2-log-1', status: 'CANCELLED' }]

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.allocations?.[0].qty, 3, 'the allocation change itself still happens')
  assert.equal(
    state.order.inventoryAllocatedDate?.toISOString(),
    '2026-01-01T00:00:00.000Z',
    'the stamp SURVIVES, so Group A2 cannot raise a second debit at the new pins',
  )
  assert.equal(state.order.allocationBatchAmount, 40, 'and the only record of the £40 survives with it')
  const retained = activityLogWrites.filter((entry) => (entry as { action: string }).action === 'allocation_accounting_stage_retained')
  assert.equal(retained.length, 1)
  assert.match(
    String((retained[0] as { description: string }).description),
    /recorded CANCELLED, which says the row was abandoned and not that the ledger was never reached/,
  )
})

test('an allocation change DOES clear the A2 stamp when A2 recorded a debit of exactly £0.00 (o3d-o97 r5)', async () => {
  // The proof the retention above is a gate rather than a blanket refusal — and that the gate now
  // opens only on a record A2 WROTE ABOUT ITSELF rather than on a status some later sweep imposed.
  // A recorded £0.00 is A2 saying it valued this order at nothing: a KNOWN debit of zero, so there
  // is no record worth keeping and no second debit to worry about.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
      allocationBatchAmount: 0,
      allocationBatchSyncLogId: 'a2-log-1',
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })
  state.accountingSyncLogs = [{ id: 'a2-log-1', status: 'SYNCED' }]

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.order.inventoryAllocatedDate, null, 'a known debit of zero leaves nothing to keep')
  assert.equal(state.order.allocationBatchAmount, null)
  assert.equal(
    activityLogWrites.filter((entry) => (entry as { action: string }).action === 'allocation_accounting_stage_retained').length,
    0,
  )
})

/**
 * o3d-0i5y r8 — THE POSTED RECORD FOLLOWS THE UNITS, NOT THE ROW.
 *
 * `costLayerSnapshot` on an allocation row is the record that Group A2 has already debited
 * Allocated Inventory for those units. The rewrite used to destroy it in the ordinary course of
 * business: move a residual to another warehouse and the old scope's row is deleted, the new one
 * created blank, and A2 — which decides what it owes by reading the record — pins and posts every
 * unit a second time. Nothing reverses the first posting.
 *
 * 10 units posted at £5 = £50 in Allocated Inventory. The stock moves to warehouse-1 and 4 more
 * units are allocated there. The money half of this is asserted on the real Group A2 writer in
 * tests/accounting/daily-batch-a2-mixed-shipment.test.ts, on the row shape these two tests prove
 * the allocator now writes.
 */
function movedState(lineQty: number): ReturnType<typeof baseState> {
  const product = { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false }
  return baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      // A2 has run: these rows are POSTED, which is exactly what the stamp means.
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
      allocationBatchAmount: 50,
      lines: [{ id: 'line-1', productId: 'product-1', qty: lineQty, sku: 'SKU-1', description: 'Product 1', product }],
    },
    warehouses: [
      { id: 'warehouse-1', code: 'MAIN', name: 'Main', active: true, availableForSale: true, isDefault: true, syncToStore: false },
      { id: 'warehouse-2', code: 'SEC', name: 'Second', active: true, availableForSale: true, isDefault: false, syncToStore: false },
    ],
    stockLevels: [
      { productId: 'product-1', warehouseId: 'warehouse-1', quantity: lineQty, reservedQty: 0 },
      { productId: 'product-1', warehouseId: 'warehouse-2', quantity: 10, reservedQty: 10 },
    ],
    allocations: [{
      id: 'alloc-w2',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-2',
      qty: 10,
      costLayerSnapshot: [{ costLayerId: 'layer-w2', qty: '10.000000', unitCostBase: '5.000000' }],
    }],
  })
}

test('o3d-0i5y r8: a warehouse MOVE carries the posted A2 record onto the row that inherits the units', async () => {
  // 10 posted at warehouse-2, 14 now wanted and warehouse-1 (the default) can cover all of them.
  const state = movedState(14)

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const rows = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(
    rows.map((row) => `${row.warehouseId}:${Number(row.qty)}`),
    ['warehouse-1:14'],
    'the whole claim moved to warehouse-1',
  )
  const record = parseCostLayerSnapshot(rows[0].costLayerSnapshot)
  assert.equal(
    sumCostLayerSnapshotQty(record).toString(),
    '10',
    'the 10 units A2 already posted are still recorded — on the row that now holds them',
  )
  assert.equal(
    sumCostLayerSnapshot(record).toString(),
    '50',
    'at the £50 that is actually in Allocated Inventory, so A2 owes the 4 new units and nothing else',
  )
  assert.equal(
    state.order.inventoryAllocatedDate,
    null,
    'and the order does go back to A2, because 4 units genuinely are unaccounted',
  )
})

test('o3d-0i5y r8: a move with nothing new to account keeps the A2 stamp — the order is not handed back to post again', async () => {
  // The same move without the residual. Every unit is already accounted, so there is nothing for a
  // second A2 pass to do and the order must not be selected for one.
  const state = movedState(10)

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const rows = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(
    rows.map((row) => `${row.warehouseId}:${Number(row.qty)}`),
    ['warehouse-1:10'],
  )
  assert.equal(
    sumCostLayerSnapshot(parseCostLayerSnapshot(rows[0].costLayerSnapshot)).toString(),
    '50',
    'the record moved with the units',
  )
  assert.deepEqual(
    state.order.inventoryAllocatedDate,
    new Date('2026-01-01T00:00:00Z'),
    'the stamp stands: a move is not new quantity, and clearing it is what invited the second posting',
  )
  assert.equal(state.order.allocationBatchAmount, 50, 'and so does the amount A2 recorded posting')
})

/**
 * o3d-0i5y r9 — A SHRUNK RECORD IS A DEBIT TO REVERSE, NOT A FLOOR TO TOLERATE.
 *
 * WORKED, and this is the whole finding. Line L is allocated 10 units at warehouse-1. Group A2
 * pins them and posts DR Allocated Inventory / CR Inventory £40 — 10 x £4 — and records the pin and
 * the £4 a unit it posted on the row. The customer then drops the line to 6, and the re-allocation
 * leaves the row holding 6.
 *
 *   BEFORE (r8)  the row still records 10 units, which the accounted-quantity floor tolerates. The
 *                floor's job is to stop those units being posted a SECOND time and it does that
 *                perfectly. It says nothing about the money: Group B credits Allocated Inventory
 *                6 x £4 = £24 when the 6 ship, no refund exists to credit the other 4, and £16 of a
 *                real debit stays in Allocated Inventory for ever with Inventory £16 understated.
 *                Nothing in IMS ever names that £16 again.
 *   AFTER  (r9)  the record is trimmed to the 6 units the row will hold, and the 4 orphaned units
 *                are reversed at the £4 a unit A2 RECORDED posting — DR Inventory £16 /
 *                CR Allocated Inventory £16, in the same transaction as the rewrite. Allocated
 *                Inventory is left holding exactly the £24 Group B will relieve.
 */
function shrunkState(options: {
  lineQty: number
  record: Array<Record<string, string>> | null
}): ReturnType<typeof baseState> {
  const product = { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false }
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      // A2 has run and posted: 10 units, £40.
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
      allocationBatchAmount: 40,
      // o3d-i0o6: "A2 has run and POSTED" is not a thing an amount can say on its own, and the
      // reversal no longer takes it on trust — so the fixture states the whole fact A2 records with
      // the amount: the journal it staged this order into, the ledger that journal was raised on,
      // and the account it debited. Without these the tests below would be asserting the amount of a
      // reversal that (rightly) never happens.
      allocationBatchSyncLogId: 'a2-log-1',
      allocationBatchConnector: 'xero',
      allocationBatchAccountCode: '631',
      lines: [{ id: 'line-1', productId: 'product-1', qty: options.lineQty, sku: 'SKU-1', description: 'Product 1', product }],
    },
    warehouses: [
      { id: 'warehouse-1', code: 'MAIN', name: 'Main', active: true, availableForSale: true, isDefault: true, syncToStore: false },
    ],
    stockLevels: [
      { productId: 'product-1', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 10 },
    ],
    allocations: [{
      id: 'alloc-w1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 10,
      costLayerSnapshot: options.record,
    }],
  })
  // The A2 journal itself: SETTLED, on xero, and its own lines really do debit 631 — the whole
  // day's window, of which this order's £40 is one member.
  state.accountingSyncLogs = [{
    id: 'a2-log-1',
    status: 'SYNCED',
    connector: 'xero',
    payload: { lines: [{ accountCode: '631', debit: 500 }, { accountCode: '630', credit: 500 }] },
  }]
  return state
}

/** What A2 wrote when it posted: the pin, AND the amount it posted for each unit. */
const POSTED_TEN_AT_FOUR = [{
  costLayerId: 'layer-1',
  qty: '10.000000',
  unitCostBase: '4.000000',
  postedUnitCostBase: '4.000000',
}]

test('o3d-0i5y r9: shrinking a recorded allocation REVERSES the part of the A2 debit nothing will relieve', async () => {
  const state = shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const rows = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(rows.map((row) => `${row.warehouseId}:${Number(row.qty)}`), ['warehouse-1:6'])
  assert.equal(
    sumCostLayerSnapshotQty(parseCostLayerSnapshot(rows[0].costLayerSnapshot)).toString(),
    '6',
    'the record is trimmed to the units the row will actually hold',
  )

  assert.equal(queuedAccountingSyncs.length, 1, 'a reversal journal is raised for the 4 units that left')
  const reversal = queuedAccountingSyncs[0]
  assert.equal(reversal.type, 'ALLOCATION_REVERSAL')
  assert.equal(reversal.referenceType, 'SalesOrder')
  assert.equal(reversal.referenceId, 'order-1')
  assert.deepEqual(
    reversal.payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [
      ['630', 16, null],
      ['631', null, 16],
    ],
    'CR Allocated Inventory £16, DR Inventory £16 — 4 units at the £4 A2 recorded posting',
  )
})

test('o3d-0i5y r9: the reversal is valued at what A2 POSTED, never at the pin a revaluation rewrote', async () => {
  // The same 4 orphaned units, but a landed cost has since arrived and
  // `updateSnapshotsForCostLayerChange` has rewritten `unitCostBase` on this very row from £4 to
  // £9. That revaluation posted to COGS/Inventory and never touched Allocated Inventory, so the
  // debit standing against these units is still £4 a unit. Reversing the live pin would move £36
  // out of an account that only ever received £40 for ten units — and £12 out of it had the layers
  // fallen instead.
  const state = shrunkState({
    lineQty: 6,
    record: [{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '9.000000', postedUnitCostBase: '4.000000' }],
  })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1)
  assert.deepEqual(
    queuedAccountingSyncs[0].payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [
      ['630', 16, null],
      ['631', null, 16],
    ],
    'still £16 — the recorded amount, not 4 x the revalued £9',
  )
})

test('o3d-0i5y r9: a record that cannot say what was posted for it reverses NOTHING, and is reported', async () => {
  // Every entry written before r9 is this shape, and so is any entry a future path forgets to
  // stamp. A reversal posted wrongly is as bad as the original, so this path needs POSITIVE
  // evidence of the original — and the pin is not it, because a revaluation rewrites the pin
  // without ever touching Allocated Inventory. Fail closed and tell someone.
  const state = shrunkState({
    lineQty: 6,
    record: [{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '4.000000' }],
  })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs, [], 'no journal is invented from the live pin')
  const reported = activityLogWrites.filter((row) => row.action === 'allocation_reversal_unevidenced')
  assert.equal(reported.length, 1, 'and the units that left are named for a human to settle by hand')
  assert.match(String(reported[0].description), /4 recorded unit\(s\)/)
  assert.match(String(reported[0].description), /layer-1/)
})

test('o3d-0i5y r9: a rewrite that orphans NOTHING raises no reversal at all', async () => {
  // The guard against the opposite failure: a reversal fired on an ordinary re-allocation would
  // credit Allocated Inventory for units that are still on the order and still going to ship.
  const state = shrunkState({ lineQty: 10, record: POSTED_TEN_AT_FOUR })
  state.stockLevels[0].quantity = 20
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs, [])
})

// ---------------------------------------------------------------------------------------------
// o3d-0i5y r10 (Codex round 10) — THE ENQUEUE THAT DID NOTHING, AND THE TEARDOWN THAT DELETED
// EVERYTHING.
//
// r9 raised the reversal but trusted the queue to have taken it, and left the one path that
// destroys the MOST evidence — the teardown release — out of the fix entirely, flagging it as the
// cancellation path's problem. Both are on the money path and both are asserted on the amount.
// ---------------------------------------------------------------------------------------------

test('MED-1: a refused re-allocation trim on an INVOICE-basis order says no hand-post; on any other order it keeps the hand-post but warns a later reversal would reverse it again', async () => {
  for (const [basis, expectNoHandPost] of [['INVOICE', true], [null, false]] as const) {
    const state = shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR })
    ;(state.order as Record<string, unknown>).revenueDeferralBasis = basis
    resetAccountingQueue('silent-no-op')
    activityLogWrites.length = 0
    await allocateSalesOrder(createClient(state), { orderId: 'order-1' })
    const text = String(activityLogWrites.find((row) => row.action === 'allocation_reversal_unqueued')?.description).replace(/\s+/g, ' ')
    assert.match(text, /cancel, close without refund, refund or revenue-deferral unwind/i, `${basis}: names the later reversal`)
    // The inbox row: an INVOICE-basis trim is raised under the site-named, non-markable kind (no Mark as handled, no hand-post claim); any other trim keeps the manual default.
    assert.equal(queuedAccountingSyncs[0].refusalKindOverride, expectNoHandPost ? 'allocation_reversal_trim' : undefined, `${basis}: the kind the refused trim is recorded under`)
    if (expectNoHandPost) {
      assert.match(text, /Do NOT post this reversal by hand/)
      assert.doesNotMatch(text, /Post DR Inventory \/ CR Allocated Inventory for this amount by hand/)
    } else {
      assert.match(text, /Post DR Inventory \/ CR Allocated Inventory for this amount by hand/)
    }
  }
})

test('MED-3: an ordinary cancel of an INVOICE-basis order whose invoice still stands says no hand-post (a later void runs the unwind); nothing claims a check that does not fire', async () => {
  const description = await cancelInvoiceGoneOrder({ accountingInvoiceId: 'INV-1', revenueDeferralUnwindOwedAt: null, revenueDeferralUnwindInvoiceId: null }, { automated: true })
  assert.match(description, /Do NOT post the reversal by hand/)
  assert.doesNotMatch(description, /Reverse by hand/)
  assert.doesNotMatch(description, /Stranded Allocated check keeps reporting/)
})

test('o3d-0i5y r10: a reversal the queue silently DROPPED is detected, and the amount is reported', async () => {
  // `queueAccountingSyncTx` writes nothing and throws nothing when no active connector posts the
  // type, when the posting is suppressed, or when the order was deleted under it. r9 awaited it and
  // moved on, so all three read as "reversed" — while the rows carrying the evidence had already
  // been trimmed in this same transaction. The debit stranded AND the record gone.
  const state = shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR })
  resetAccountingQueue('silent-no-op')

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1, 'the enqueue was attempted')
  assert.equal(accountingSyncRows.length, 0, 'and it wrote nothing — which is what production has to notice')

  const reported = activityLogWrites.filter((row) => row.action === 'allocation_reversal_unqueued')
  assert.equal(reported.length, 1, 'the dropped reversal is recorded, not assumed')
  assert.equal(reported[0].level, 'ERROR')
  assert.match(
    String(reported[0].description),
    /Allocation reversal of £16\.00 on order order-1 was NOT queued/,
    'and it names the exact amount a human now has to post by hand — £16.00, not "a reversal failed"',
  )
  assert.match(String(reported[0].description), /4 recorded unit\(s\) left the order/)
})

test('o3d-0i5y r10: a reversal the queue DID take is not reported as dropped', async () => {
  // The guard against the opposite failure. The verification asks for the row under the enqueue's
  // own predicate; a predicate that could never match would turn every successful reversal into an
  // ERROR-level false alarm and train whoever reads the log to ignore it.
  const state = shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(accountingSyncRows.length, 1)
  assert.equal(
    typeof accountingSyncRows[0].payload._reversalToken,
    'string',
    'the row carries the token the verification looks it up by',
  )
  assert.deepEqual(activityLogWrites.filter((row) => row.action === 'allocation_reversal_unqueued'), [])
})

/**
 * o3d-0i5y r10 — THE DEALLOCATION TEARDOWN, WHICH DELETES EVERY ROW ON THE ORDER.
 *
 *   line L holds 10 units at warehouse-1. A2 pinned them at £4 and posted DR Allocated /
 *   CR Inventory £40.
 *   the operator presses Deallocate. There is no committed shipment, so nothing refuses it.
 *   BEFORE r10: `deleteMany({ orderId })` takes all ten rows and the record with them. The units
 *     will never ship, so Group B never credits Allocated Inventory; they were never invoiced, so
 *     no refund reversal sees them. £40 sits in Allocated Inventory for ever, Inventory is
 *     understated by £40, and not one row survives that could say how much it was.
 *   AFTER r10: CR Allocated £40 / DR Inventory £40, in the same transaction as the delete.
 */
function deallocatedState(record: Array<Record<string, string>> | null): ReturnType<typeof baseState> {
  const state = shrunkState({ lineQty: 10, record })
  state.stockLevels[0].reservedQty = 10
  return state
}

test('o3d-0i5y r10: the deallocation teardown REVERSES the posted debit of the rows it deletes', async () => {
  const state = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue()

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.deepEqual(state.allocations, [], 'the rows are gone, as this path has always intended')
  assert.equal(queuedAccountingSyncs.length, 1, 'and their posted debit does not go with them')
  assert.deepEqual(
    queuedAccountingSyncs[0].payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [
      ['630', 40, null],
      ['631', null, 40],
    ],
    'CR Allocated Inventory £40, DR Inventory £40 — all ten units, at the £4 A2 recorded posting',
  )
  assert.equal(queuedAccountingSyncs[0].type, 'ALLOCATION_REVERSAL')
  assert.equal(queuedAccountingSyncs[0].referenceId, 'order-1')
})

test('o3d-xlk7: the reversal RECORDS its credit on the order, where the refund\'s open balance looks', async () => {
  // THE OTHER HALF OF THE REVERSAL, and it is not optional. o3d-o97 (merged as PR #635) computes how
  // many pounds of A2's debit are still open as `allocationBatchAmount` less relief it can PROVE,
  // and it knows two relief sources: Group B's per-shipment figure and each prior refund's. An
  // ALLOCATION_REVERSAL is NEITHER, so without a record of it a later full refund's residue credits
  // these same units a SECOND time.
  //
  // The refund proves the figure from the reversal journal's own lines; this column is what survives
  // `retention_sync_logs_months` hard-deleting that journal, which it will long before an order
  // orphaned today is refunded.
  const state = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue()

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.equal(
    Number(state.order.allocationReversalAmount),
    40,
    'the £40 credited back out of Allocated Inventory is recorded on the order',
  )
  assert.equal(
    Number(state.order.allocationBatchAmount),
    40,
    'and A2\'s own record of what it POSTED is left alone — netting the reversal into it would read '
    + 'as "A2 recorded a debit of zero", which is o3d-o97\'s positive proof that no debit stands, and '
    + 'the order would clear its stamp and be posted all over again',
  )
})

test('o3d-xlk7: a reversal the queue silently dropped records NO relief', async () => {
  // `queueAccountingSyncTx` does nothing at all under three ordinary conditions (no active
  // connector, the posting suppressed, the order deleted mid-enqueue) and throws in none of them.
  // Recording relief there would shrink the refund's open balance for a credit that never happened,
  // which strands real pounds in Allocated Inventory — the silent direction of this error. The
  // ERROR-level "post this by hand" record is raised instead, and it already was.
  const state = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue('silent-no-op')

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.equal(accountingSyncRows.length, 0, 'the queue really did drop it — nothing was written')
  assert.equal(
    state.order.allocationReversalAmount ?? null,
    null,
    'so no relief is claimed against a credit that was never raised',
  )
  assert.equal(
    activityLogWrites.filter((entry) => (entry as { action: string }).action === 'allocation_reversal_unqueued').length,
    1,
    'and the un-queued reversal is still reported for a human to post by hand',
  )
})

test('o3d-0i5y r10: the teardown reverses at what A2 RECORDED, never at the revalued pin', async () => {
  // Same ten units, but a landed cost has since rewritten `unitCostBase` on the row from £4 to £9.
  // That revaluation posted to COGS/Inventory and never to Allocated Inventory, so £40 is still
  // what stands there. Reversing the live pin would take £90 out of an account that received £40.
  const state = deallocatedState([{
    costLayerId: 'layer-1',
    qty: '10.000000',
    unitCostBase: '9.000000',
    postedUnitCostBase: '4.000000',
  }])
  resetAccountingQueue()

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.deepEqual(
    queuedAccountingSyncs[0].payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [
      ['630', 40, null],
      ['631', null, 40],
    ],
    'still £40 — the recorded amount, not 10 x the revalued £9',
  )
})

test('o3d-0i5y r10: a teardown of rows with NO record raises no reversal', async () => {
  // The guard against the opposite failure: an order A2 never posted for has no debit to credit
  // back, and a journal raised for it would move £40 out of an account that never received it.
  const state = deallocatedState(null)
  resetAccountingQueue()

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.deepEqual(state.allocations, [])
  assert.deepEqual(queuedAccountingSyncs, [])
})

test('o3d-0i5y r10: a HARD DELETE of an order carrying a posted debit is refused, not silently reversed', async () => {
  // The delete path cannot take the reversal: a journal enqueued as `referenceType: 'SalesOrder'`
  // against an order that ceases to exist a few statements later resolves to nothing, which is the
  // o3d-hrak orphan the enqueue lock exists to prevent. Deleting without one strands the £40. So
  // neither is available, and the refusal names the amount and the remedy.
  const state = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue()

  await assert.rejects(
    () => releaseOrderAllocationsInTx(createClient(state) as never, 'order-1', { orderIsBeingDeleted: true }),
    /Group A2 has already posted £40\.00 of Allocated Inventory/,
  )
  assert.deepEqual(queuedAccountingSyncs, [], 'and no journal is raised against an order about to vanish')
})

test('o3d-0i5y r10: a hard delete of an order with NO posted debit is still allowed', async () => {
  // The guard against the opposite failure — the refusal above must not turn every order delete
  // into an error. Legacy rows carry no `postedUnitCostBase`, so they evidence nothing and cannot
  // be the basis of a refusal either.
  const state = deallocatedState([{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '4.000000' }])
  resetAccountingQueue()

  const released = await releaseOrderAllocationsInTx(createClient(state) as never, 'order-1', { orderIsBeingDeleted: true })

  assert.equal(released.allocations.length, 1)
  assert.deepEqual(state.allocations, [])
  assert.deepEqual(queuedAccountingSyncs, [])
})

test('o3d-0i5y r8: a record moving onto a scope that SURVIVES is added to the record already there', async () => {
  // The in-place half of the carry: warehouse-1 already holds 2 posted units of its own and takes
  // warehouse-2's 10 as well. Adding them is the point — writing only the arrivals would drop the
  // £10 the surviving row was already evidence for, and A2 would post those 2 units again.
  const product = { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false }
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
      allocationBatchAmount: 60,
      lines: [{ id: 'line-1', productId: 'product-1', qty: 12, sku: 'SKU-1', description: 'Product 1', product }],
    },
    warehouses: [
      { id: 'warehouse-1', code: 'MAIN', name: 'Main', active: true, availableForSale: true, isDefault: true, syncToStore: false },
      { id: 'warehouse-2', code: 'SEC', name: 'Second', active: true, availableForSale: true, isDefault: false, syncToStore: false },
    ],
    stockLevels: [
      { productId: 'product-1', warehouseId: 'warehouse-1', quantity: 12, reservedQty: 2 },
      { productId: 'product-1', warehouseId: 'warehouse-2', quantity: 10, reservedQty: 10 },
    ],
    allocations: [
      {
        id: 'alloc-w1',
        orderId: 'order-1',
        lineId: 'line-1',
        productId: 'product-1',
        warehouseId: 'warehouse-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-w1', qty: '2.000000', unitCostBase: '5.000000' }],
      },
      {
        id: 'alloc-w2',
        orderId: 'order-1',
        lineId: 'line-1',
        productId: 'product-1',
        warehouseId: 'warehouse-2',
        qty: 10,
        costLayerSnapshot: [{ costLayerId: 'layer-w2', qty: '10.000000', unitCostBase: '5.000000' }],
      },
    ],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const rows = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(rows.map((row) => `${row.id}:${row.warehouseId}:${Number(row.qty)}`), ['alloc-w1:warehouse-1:12'])
  const record = parseCostLayerSnapshot(rows[0].costLayerSnapshot)
  assert.equal(sumCostLayerSnapshotQty(record).toString(), '12', 'both records are on the row, not just the arriving one')
  assert.equal(sumCostLayerSnapshot(record).toString(), '60', 'the whole £60 already in Allocated Inventory')
  assert.deepEqual(
    state.order.inventoryAllocatedDate,
    new Date('2026-01-01T00:00:00Z'),
    'and with all 12 units accounted there is nothing to hand back to A2',
  )
})

test('an unchanged set is not refused even when a shipment has been journaled (o3d-i5it)', async () => {
  // resetAllocationAccountingIfStaged throws once a shipment is posted to accounting. That guard
  // exists to refuse MODIFYING allocations — so with nothing to modify there is nothing to refuse.
  // Previously the sweep hit this on every rotation and counted it as an error forever.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
    shipments: [{ id: 'shipment-1', orderId: 'order-1', shipmentJournalDate: new Date('2026-01-02T00:00:00Z') }],
  })

  await assert.doesNotReject(() => allocateSalesOrder(createClient(state), { orderId: 'order-1' }))
  assert.equal(state.order.inventoryAllocatedDate?.toISOString(), '2026-01-01T00:00:00.000Z')
})

test('allocationSetsMatch compares EXACTLY and absorbs no scale mismatch (o3d-i4qd)', () => {
  // The helper must not paper over a value the column cannot represent. Comparing at one scale
  // while reservations move at another is what made an earlier version of this check unreliable.
  // The consequence is deliberate: a nested-KIT quantity reports as a CHANGE and the short-circuit
  // does not fire for it, which is the pre-existing behaviour tracked as o3d-i4qd — the fix
  // belongs in how the set is canonicalised, not in loosening this comparison.
  const persisted = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal('0.1110') }]

  assert.equal(
    allocationSetsMatch(persisted, [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal('0.1110') }]),
    true,
    'equal canonical values match',
  )
  assert.equal(
    allocationSetsMatch(persisted, [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal('0.11102224') }]),
    false,
    'a value the column cannot represent exactly is NOT silently treated as equal',
  )
  assert.equal(
    allocationSetsMatch(persisted, [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: toDecimal('0.1112') }]),
    false,
    'and a real difference at the persisted scale is still a change',
  )
})

test('the persisted allocation and the reservation move by the same amount', async () => {
  // Reserve and release must agree, or reservedQty drifts. NOTE this double does not model the
  // column's 4dp rounding, so it cannot reproduce the real o3d-i4qd drift (reserve writes the
  // unrounded value, the row stores 4dp, and the later release reads the ROW). It pins the
  // in-memory symmetry only; the persisted-scale half needs a real database.
  const state = baseState({
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 0 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  const allocatedTotal = (state.allocations ?? []).reduce((sum, row) => sum + Number(row.qty), 0)
  assert.equal(
    state.stockLevels[0].reservedQty,
    allocatedTotal,
    'reservedQty must equal the sum of the persisted allocation rows, not an unrounded intermediate',
  )
})

test('re-running that same allocation is a no-op and does not move reservedQty (o3d-i4qd)', async () => {
  const state = baseState({
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 0 }],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })
  const afterFirst = state.stockLevels[0].reservedQty
  const rowsAfterFirst = (state.allocations ?? []).map((row) => ({ ...row }))

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.stockLevels[0].reservedQty, afterFirst, 'no reservation drift across cycles')
  assert.deepEqual(state.allocations, rowsAfterFirst, 'same rows')
  assert.equal(writeCounts.allocationDeletes, 0, 'and genuinely no rewrite — not a delete+recreate')
  assert.equal(writeCounts.allocationCreates, 0)
})

test('o3d-aqke: the persisted quantity NEVER exceeds the stock it was checked against', async () => {
  // WAS "KNOWN DEFECT o3d-i4qd", pinned as a characterisation with the instruction that whoever
  // fixed it should replace it with the invariant. This is that replacement (Codex r1 finding 2).
  //
  // The defect: feasibility was decided against the UNROUNDED 6dp availability while
  // `OrderAllocation.qty` is `Decimal(12,4)` rounded HALF-UP on write, so with 0.999960 available
  // the allocator accepted 0.999960 and the column stored 1.0000 — more stock than was proven, and
  // against the real database a violation of the VALIDATED `reservedQty <= quantity` constraint,
  // which aborts the transaction rather than over-booking.
  //
  // The three earlier attempts the old note refers to all tried to change the ROUNDING, and each
  // broke something worse (over-claiming, then KIT proportionality). The rounding was never the
  // problem: half-up, once, after the whole multiplication is right. What was wrong was the CEILING
  // it was measured against, and flooring that ceiling to the canonical scale costs at most one ulp
  // of a column no allocation row could have held.
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 1,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false },
      }],
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 0.99996, reservedQty: 0 }],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  const persisted = (state.allocations ?? []).reduce((sum, row) => sum + Number(row.qty), 0)
  assert.equal(persisted, 0.9999, 'floor4(0.999960) = 0.9999, and half-up leaves it there')
  assert.ok(persisted <= 0.99996, 'and it fits inside the 0.99996 the allocator checked against')
  assert.equal(state.stockLevels[0].reservedQty, 0.9999)
})

// ---------------------------------------------------------------------------
// o3d-4kfh — allocation-row equality is not evidence the RESERVATIONS are right.
// ---------------------------------------------------------------------------

test('findUnderReservedScopes flags a scope whose reservedQty is below the order own rows (o3d-4kfh)', () => {
  const scopes = findUnderReservedScopes(
    [{ productId: 'p1', warehouseId: 'w1', reservedQty: 0 }],
    [{ productId: 'p1', warehouseId: 'w1', qty: 2 }],
  )
  assert.deepEqual(scopes, [{ productId: 'p1', warehouseId: 'w1' }])
})

test('findUnderReservedScopes ignores a consistent scope, and one this order does not touch (o3d-4kfh)', () => {
  assert.deepEqual(
    findUnderReservedScopes(
      [{ productId: 'p1', warehouseId: 'w1', reservedQty: 2 }],
      [{ productId: 'p1', warehouseId: 'w1', qty: 2 }],
    ),
    [],
    'reserved exactly covers the rows',
  )
  assert.deepEqual(
    findUnderReservedScopes(
      [{ productId: 'p9', warehouseId: 'w1', reservedQty: 0 }],
      [{ productId: 'p1', warehouseId: 'w1', qty: 2 }],
    ),
    [],
    'a scope with none of this order\'s allocations is not its problem',
  )
})

test('findUnderReservedScopes tolerates float noise rather than flagging it (o3d-4kfh)', () => {
  // reservedQty carries 6dp; a sub-epsilon difference is representation, not a real shortfall,
  // and flagging it would force a rewrite on every cycle — reintroducing the churn o3d-i5it fixed.
  assert.deepEqual(
    findUnderReservedScopes(
      [{ productId: 'p1', warehouseId: 'w1', reservedQty: 1.999999 }],
      [{ productId: 'p1', warehouseId: 'w1', qty: 2 }],
    ),
    [],
  )
})

test('an UNDER-RESERVED order is REPORTED, and the rewrite would not have repaired it (o3d-4kfh)', async () => {
  // I first assumed the unconditional cycle repaired this as a side effect, so skipping it was a
  // regression. It does not. The cycle releases this order's own quantity and reserves the same
  // quantity back — release 2 from a reservedQty of 0, re-reserve 2, and you are exactly where
  // you started. Forcing a rewrite here would reintroduce the churn o3d-i5it removed and fix
  // nothing, so the condition is reported loudly instead.
  //
  // Line 2, stock 2, allocated 2 — the computed set is IDENTICAL, so only reservedQty is wrong.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: 2,
        sku: 'SKU-1',
        description: 'Product 1',
        product: { id: 'product-1', sku: 'SKU-1', type: 'SIMPLE' as const, oversellAllowed: false },
      }],
    },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
    }],
  })

  const errors: string[] = []
  const realError = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
  try {
    await allocateSalesOrder(createClient(state), { orderId: 'order-1' })
  } finally {
    console.error = realError
  }

  assert.equal(errors.length, 1, 'the shortfall is reported')
  assert.match(errors[0], /reservedQty is BELOW/)
  assert.match(errors[0], /needs reservation reconciliation/)
  assert.equal(writeCounts.allocationDeletes, 0, 'and it does NOT trigger a pointless rewrite')
  assert.equal(
    state.stockLevels[0].reservedQty,
    0,
    'the shortfall persists — this documents that neither path repairs it, which is why o3d-4kfh stays open',
  )
})

// ---------------------------------------------------------------------------
// o3d-754w — a zeroDemand deallocation is a SUCCESS, not a backorder failure.
// ---------------------------------------------------------------------------

test('a CANCELLED order deallocates and reports success, not "No stock available" (o3d-754w)', async () => {
  // zeroDemand empties the allocation input, but the report used to reconstruct demand from
  // order qty minus only QUANTITY-linked refund lines. A cancelled order therefore kept its
  // original demand after a perfectly successful deallocation: every line read as unallocated,
  // and for a non-oversell product that made the whole call return success:false.
  const state = baseState({
    order: { ...baseState().order, status: 'CANCELLED' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 3,
    }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true, 'deallocating a cancelled order is a success')
  assert.equal(result.error, undefined, 'and carries no error for callers to log')
  assert.deepEqual(result.unallocatedLines, [], 'nothing is outstanding on a cancelled order')
  assert.equal(result.unallocatedQty, 0)
  assert.deepEqual(state.allocations, [], 'the allocations were released')
  assert.equal(state.stockLevels[0].reservedQty, 0, 'and so was the reservation')
})

test('a FULL MONETARY refund deallocates and reports success too (o3d-754w)', async () => {
  // The harder half: refundStatus FULL with NO quantity-linked refund lines, so per-line netting
  // subtracts nothing. Only the zeroDemand short-circuit makes this report honestly.
  const state = baseState({
    order: { ...baseState().order, status: 'PROCESSING', refundStatus: 'FULL' },
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 5, reservedQty: 3 }],
    allocations: [{
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 3,
    }],
    refundLines: [],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.notEqual(result.error, 'No stock available for allocation')
  assert.equal(result.unallocatedQty, 0)
  assert.deepEqual(state.allocations, [])
})

// ---------------------------------------------------------------------------
// o3d-0qoo — un-staging must clear the persisted batch reference TOGETHER with
// the stamp it pairs with, in the same update. inventoryAllocatedBatchRef holds
// the exact AccountingSyncLog.referenceId Group A2 staged the order into, and
// findSalesOrderDeleteBlocker matches on it independently of the stamp. A row
// left with a ref but no stamp is therefore blocked forever against a batch it
// is no longer part of, which is strictly worse than clearing both.
// ---------------------------------------------------------------------------

/** Minimal transaction double: records every salesOrder.update payload verbatim. */
function createResetTx(options: {
  inventoryAllocatedDate: Date | null
  journaledShipmentId?: string | null
  // o3d-o97 r4: what A2 recorded, and the fate of the journal it named. Together these decide
  // whether the un-stage may clear the stamp at all.
  allocationBatchAmount?: number | null
  allocationBatchSyncLogId?: string | null
  a2JournalStatus?: string | null
  /**
   * o3d-0i5y r4: the lines the journaled shipment posted, at allocation-row grain. These ARE the
   * floors the journal-safe permit is checked against — a double that returned none would make
   * every permit assertion vacuous, because an empty floor set is trivially satisfied by any
   * proposed allocation, including one that drops every row.
   */
  journaledShipmentLines?: Array<{ lineId: string; productId: string; warehouseId: string; qty: number }>
  /**
   * o3d-0i5y r5: every SHIPPED line on the order, journaled or not. Defaults to the journaled set,
   * because a journaled shipment is SHIPPED by construction — but the two questions are asked
   * SEPARATELY now (the floors read journaled lines; the accounted-quantity read wants all shipped
   * ones), so the double answers each with its own set rather than conflating them.
   */
  shippedShipmentLines?: Array<{ lineId: string; productId: string; warehouseId: string; qty: number }>
  /**
   * o3d-0i5y r5: the rows as they stand, with the layers a previous A2 pass pinned. Without these
   * the accounted quantity is zero for every scope, so EVERY declared set would look like new
   * quantity and the "no new quantity keeps the stamp" assertion could not fail.
   */
  persistedAllocations?: Array<{ lineId: string; productId: string; warehouseId: string; costLayerSnapshot?: unknown }>
}) {
  const salesOrderUpdates: Array<Record<string, unknown>> = []
  const allocationUpdates: Array<Record<string, unknown>> = []
  const activityLogs: Array<Record<string, unknown>> = []
  const tx = {
    salesOrder: {
      findUnique: async () => (
        options.inventoryAllocatedDate === null
          ? { inventoryAllocatedDate: null, allocationBatchAmount: null, allocationBatchSyncLogId: null }
          : {
              inventoryAllocatedDate: options.inventoryAllocatedDate,
              allocationBatchAmount: options.allocationBatchAmount ?? null,
              allocationBatchSyncLogId: options.allocationBatchSyncLogId ?? null,
            }
      ),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        salesOrderUpdates.push(data)
        return {}
      },
    },
    // The open-balance reads of the stamp test: no refund and no journaled shipment in these fixtures.
    shipment: {
      findFirst: async () => (options.journaledShipmentId ? { id: options.journaledShipmentId } : null),
      findMany: async () => [],
      count: async () => 0,
    },
    salesOrderRefund: { findMany: async () => [], count: async () => 0 },
    accountingSyncLog: {
      count: async () => 0,
      findUnique: async () => (options.a2JournalStatus ? { status: options.a2JournalStatus, settlementBasis: null, abandonedBeforeRemoteCall: null, externalTransactionId: null } : null),
    },
    activityLog: {
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        activityLogs.push(data)
        return data
      },
    },
    shipmentLine: {
      // The predicate is HONOURED: `shipmentJournalDate: { not: null }` is the floor read and
      // `status: 'SHIPPED'` is the accounted-quantity read. A double that answered both with the
      // journaled set would hide a fix that read the wrong one.
      findMany: async ({ where }: {
        where: { shipment: { orderId: string; status?: string; shipmentJournalDate?: { not: null } } }
      }) => {
        const rows = where.shipment.shipmentJournalDate?.not === null
          ? (options.journaledShipmentLines ?? [])
          : (options.shippedShipmentLines ?? options.journaledShipmentLines ?? [])
        return rows.map((line) => ({
          lineId: line.lineId,
          productId: line.productId,
          qty: line.qty,
          shipment: { warehouseId: line.warehouseId },
        }))
      },
    },
    salesOrderRefundLine: { findMany: async () => [] },
    orderAllocation: {
      findMany: async () => (options.persistedAllocations ?? []).map((row) => ({
        lineId: row.lineId,
        productId: row.productId,
        warehouseId: row.warehouseId,
        costLayerSnapshot: row.costLayerSnapshot ?? null,
      })),
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        allocationUpdates.push(data)
        return { count: 1 }
      },
    },
  }
  return { tx, salesOrderUpdates, allocationUpdates, activityLogs }
}

test('resetAllocationAccountingIfStaged clears inventoryAllocatedBatchRef in the same update as the stamp (o3d-0qoo)', async () => {
  // o3d-o97 r4: the clear only happens where the A2 debit is positively known NOT to stand, so the
  // fixture says so. o3d-o97 r5: and it says so with A2's OWN RECORD — a recorded debit of exactly
  // £0.00 — rather than with a journal STATUS. r4 used a CANCELLED journal here, which is an
  // abandonment written by a sweep or an operator and proves nothing about whether pounds moved.
  const { tx, salesOrderUpdates, allocationUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 0,
    allocationBatchSyncLogId: 'a2-log-1',
    a2JournalStatus: 'CANCELLED',
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
  )

  assert.equal(salesOrderUpdates.length, 1, 'the un-stage is a single write, not a stamp write plus a ref write')
  // deepEqual, not a per-key lookup: it proves the key is PRESENT and null rather than merely
  // absent-and-therefore-undefined, which is what an omitted Prisma field would look like.
  assert.deepEqual(salesOrderUpdates[0], {
    inventoryAllocatedDate: null,
    inventoryAllocatedBatchRef: null,
    allocationBatchAmount: null,
    allocationBatchPasses: Prisma.DbNull,
    // o3d-o97 r3: the journal ATTRIBUTION goes in the same update as the amount it describes —
    // which journal row carried the debit, on which ledger, to which account.
    allocationBatchSyncLogId: null,
    allocationBatchConnector: null,
    allocationBatchAccountCode: null,
  })
  // o3d-0i5y r9 asserted `allocationUpdates.length === 0` here — "the posted records are LEFT
  // ALONE" — on the reasoning that erasing them makes the next A2 pass post the whole order again.
  // SUPERSEDED on the rebase onto o3d-o97 / PR #635, and this fixture is precisely the case where
  // the reasoning does not apply: A2 recorded a debit of exactly £0.00, which is positive evidence
  // that NOTHING was posted for this order. There is no record to preserve and no second debit to
  // fear, and the pins are being replaced by the caller in any case. Where a debit DOES stand the
  // merged rule keeps the STAMP instead, and A2 — which selects on `inventoryAllocatedDate: null` —
  // never looks at the order again, so the re-post r9 was defending against is unreachable there.
  assert.equal(allocationUpdates.length, 1, 'the pins go with the debit that is provably not standing')
})

test('resetAllocationAccountingIfStaged KEEPS the stamp and the recorded debit when A2 posted (o3d-o97 r4)', async () => {
  // THE FINDING. r3 nulled the stamp, the amount and the attribution here unconditionally, on an
  // order that is not being refunded. Two harms in one write: the ONLY record of the pounds A2 put
  // into Allocated Inventory is destroyed, and Group A2 — which selects on
  // `inventoryAllocatedDate: null` — re-values the order at its new pins and raises a SECOND debit
  // that nothing will ever relieve, because the residue arithmetic can only see the latest one.
  const { tx, salesOrderUpdates, allocationUpdates, activityLogs } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 40,
    allocationBatchSyncLogId: 'a2-log-1',
    a2JournalStatus: 'SYNCED',
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
  )

  assert.deepEqual(salesOrderUpdates, [], 'no un-stage write at all — the £40 record stays exactly where it is')
  assert.equal(allocationUpdates.length, 1, 'the pins the caller is replacing are still cleared')
  assert.equal(allocationUpdates[0].costLayerSnapshot, Prisma.DbNull)
  assert.equal(allocationUpdates[0].allocationBatchAmount, null)
  assert.equal(activityLogs.length, 1)
  assert.equal((activityLogs[0] as { action: string }).action, 'allocation_accounting_stage_retained')
  assert.match(
    String((activityLogs[0] as { description: string }).description),
    /Group A2 debited Allocated Inventory £40\.00 in total for this order; its latest pass is under journal a2-log-1 \(SYNCED\), and any earlier pass may be under another journal/,
  )
})

test('resetAllocationAccountingIfStaged KEEPS the stamp when the A2 journal is merely QUEUED (o3d-o97 r4)', async () => {
  // A PENDING journal is the sharpest version: the debit has not landed yet, so "nothing is
  // standing" looks true — but the outbox is about to post it. Clearing the stamp now lets A2 pick
  // the order up again and raise a second debit while the first is still in flight.
  const { tx, salesOrderUpdates, activityLogs } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 40,
    allocationBatchSyncLogId: 'a2-log-1',
    a2JournalStatus: 'PENDING',
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
  )

  assert.deepEqual(salesOrderUpdates, [])
  assert.equal((activityLogs[0] as { action: string }).action, 'allocation_accounting_stage_retained')
})

test('resetAllocationAccountingIfStaged clears the stamp when A2 recorded a debit of ZERO (o3d-o97 r4)', async () => {
  // NULL and ZERO are different facts. A recorded £0 is A2 saying it staged the order and valued it
  // at nothing — a KNOWN debit of zero, with nothing to strand — so the un-stage proceeds and the
  // order goes back into the A2 window to be valued afresh.
  const { tx, salesOrderUpdates, activityLogs } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 0,
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
  )

  assert.equal(salesOrderUpdates.length, 1)
  assert.equal(salesOrderUpdates[0].inventoryAllocatedDate, null)
  assert.equal(activityLogs.length, 0)
})

test('resetAllocationAccountingIfStaged writes nothing when A2 never staged the order (o3d-0qoo)', async () => {
  // The no-op path must stay a no-op: an unstaged order has no ref to clear, and touching it
  // would be a write the surrounding allocation transaction does not expect.
  const { tx, salesOrderUpdates } = createResetTx({ inventoryAllocatedDate: null })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
  )

  assert.deepEqual(salesOrderUpdates, [])
})

// ---------------------------------------------------------------------------
// o3d-0i5y r5 — THE PERMITTED CHANGE HAS TO SAY WHETHER ANYTHING NEW NEEDS ACCOUNTING.
//
// r4 permitted the journal-safe rebuild and then KEPT the A2 stamp unconditionally, on the reasoning
// that a re-stage would re-post the shipped value and blank the pinned snapshots. Both were true of
// the A2 pass r4 was looking at; neither is true of the one that runs now. What r4's choice did do is
// leave the residual — the quantity the rebuild exists to add — outside accounting for good: A2 never
// looks at a stamped order again, and Group B still credits Allocated Inventory when it ships.
//
// The stamp is now released exactly when the declared set holds quantity nothing has accounted, and
// the snapshots are never cleared on this path either way.
// ---------------------------------------------------------------------------

const ACCOUNTED_SCOPE = { lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1' }

test('o3d-0i5y r5: a permitted rebuild that ADDS allocated quantity releases the A2 stamp, keeping the snapshots', async () => {
  // 2 units allocated, pinned by an earlier A2 pass, dispatched and journaled. The rebuild declares 3
  // — the residual unit stock has since arrived for. Under r4 the stamp stayed and that unit was
  // never reclassified.
  const { tx, salesOrderUpdates, allocationUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ ...ACCOUNTED_SCOPE, qty: 2 }],
    persistedAllocations: [{
      ...ACCOUNTED_SCOPE,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4 }],
    }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(3) }] },
  )

  // o3d-0i5y r12 (rebase onto o3d-o97 / PR #635): `allocationBatchAmount: null` was in this
  // expected payload and is deliberately gone. A2 is being handed the order back to post the
  // INCREMENT — it reads the records this test asserts survive and posts the residual alone — so
  // the pounds it has ALREADY debited are still standing, and o3d-o97 made that figure the basis of
  // the refund's open balance. Nulling it here would leave the order recording only the increment
  // and strand the first posting for ever.
  assert.deepEqual(salesOrderUpdates, [{
    inventoryAllocatedDate: null,
    inventoryAllocatedBatchRef: null,
  }], 'the order goes back to A2 so the residual unit is reclassified — with its posted record intact')
  assert.deepEqual(
    allocationUpdates,
    [],
    'and the pinned layers are NOT cleared — they are the basis Group B and the refund reversal resolve through',
  )
})

test('o3d-0i5y r5: a permitted rebuild that adds NO new quantity keeps the stamp exactly where r4 put it', async () => {
  // The common case: the residual reconciler re-declaring the committed rows unchanged. Releasing the
  // stamp here would send the order back to A2 with nothing to post, and r4's objection would apply.
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ ...ACCOUNTED_SCOPE, qty: 2 }],
    persistedAllocations: [{
      ...ACCOUNTED_SCOPE,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4 }],
    }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(2) }] },
  )

  assert.deepEqual(salesOrderUpdates, [], 'nothing new to account, so nothing is un-staged')
})

test('o3d-xlk7: a rebuild that adds quantity to a row RECORDING NOTHING keeps the stamp, and says why', async () => {
  // THE HOLE THE MERGED RULE CLOSES, and the reason the release is gated rather than unconditional.
  //
  // r5 released the stamp whenever the declared set held quantity nothing had accounted. That is
  // safe while the ROWS say what A2 already accounted, because A2's next pass reads those records
  // and posts the DIFFERENCE. It is not safe here: the order is stamped (A2 ran) and recorded a £40
  // debit, and yet no row records accounting for a single unit — the legacy shape, and the shape a
  // blanket un-stage leaves behind. Hand this order back and A2 finds an empty record, concludes
  // nothing has been reclassified, and posts ALL THREE units a second time on top of the £40. That
  // is o3d-o97 r4's worked failure reached from the other direction, and nothing reverses the first
  // debit.
  //
  // So the stamp stays and the refusal is REPORTED. It costs the new unit a pass, not a posting.
  const { tx, salesOrderUpdates, activityLogs } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 40,
    persistedAllocations: [{ ...ACCOUNTED_SCOPE, costLayerSnapshot: null }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(3) }] },
  )

  assert.deepEqual(salesOrderUpdates, [], 'the stamp is NOT released against a record that accounts for nothing')
  assert.equal(activityLogs.length, 1)
  assert.equal((activityLogs[0] as { action: string }).action, 'allocation_accounting_stage_retained')
  assert.match(
    String((activityLogs[0] as { description: string }).description),
    /NO allocation row records what A2 already accounted, so handing this order back would cause every unit on it to be re-valued and re-posted/,
  )
})

test('o3d-xlk7: the same rebuild DOES release the stamp once A2 recorded a debit of exactly £0.00', async () => {
  // The proof the gate above is a gate and not a blanket refusal, on o3d-o97's own positive
  // evidence: a recorded £0.00 is A2 saying it staged this order and valued it at nothing. There is
  // no debit to double and no record worth keeping, so the whole attribution goes with the stamp
  // and A2 values the order afresh.
  const { tx, salesOrderUpdates, activityLogs } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    allocationBatchAmount: 0,
    persistedAllocations: [{ ...ACCOUNTED_SCOPE, costLayerSnapshot: null }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(3) }] },
  )

  assert.deepEqual(salesOrderUpdates, [{
    inventoryAllocatedDate: null,
    inventoryAllocatedBatchRef: null,
    allocationBatchAmount: null,
    allocationBatchPasses: Prisma.DbNull,
    allocationBatchSyncLogId: null,
    allocationBatchConnector: null,
    allocationBatchAccountCode: null,
  }], 'a known debit of zero leaves nothing to preserve, so the attribution goes too')
  assert.deepEqual(activityLogs, [])
})

test('o3d-0i5y r5: quantity accounted through a SHIPMENT rather than a pinned snapshot still counts as accounted', async () => {
  // The order shipped before A2 ever ran, so A2 took the value from the shipment and stamped the row
  // with an EMPTY snapshot. Reading only the snapshot would call those 2 units unaccounted and
  // re-stage an order that owes nothing.
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ ...ACCOUNTED_SCOPE, qty: 2 }],
    persistedAllocations: [{ ...ACCOUNTED_SCOPE, costLayerSnapshot: [] }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(2) }] },
  )

  assert.deepEqual(salesOrderUpdates, [])
})

test('o3d-0i5y r6: a residual pinned BESIDE a pre-A2 shipment is accounted, so an unchanged rebuild keeps the stamp', async () => {
  // 10 allocated, 6 dispatched before A2 ever ran and since journaled, 4 pinned on the shelf. Those
  // are DISJOINT units — a dispatch cannot consume a pin written after it — so 10 are accounted, and
  // A2 now says so on the row: the 6 are recorded as shipment-source entries carrying the layers the
  // dispatch consumed. Reading the row's entries as one pinned quantity (r5 read them as a bare total
  // and maxed it against the shipped 6) called this order 4 short and handed it back to A2, which
  // pinned and POSTED those 4 a second time — the double post this guard exists to prevent.
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ ...ACCOUNTED_SCOPE, qty: 6 }],
    persistedAllocations: [{
      ...ACCOUNTED_SCOPE,
      costLayerSnapshot: [
        { costLayerId: 'layer-dispatched', qty: 6, unitCostBase: 3, shipmentLineId: 'shipment-line-1', source: 'shipment' },
        { costLayerId: 'layer-on-the-shelf', qty: 4, unitCostBase: 5 },
      ],
    }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(10) }] },
  )

  assert.deepEqual(salesOrderUpdates, [], 'all 10 are accounted, so there is nothing to send back to A2')
})

test('o3d-0i5y r6: and one more unit than the row records still releases the stamp', async () => {
  // The counter-guard, on the same state: the record must not become a blanket "this row is done".
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
    journaledShipmentLines: [{ ...ACCOUNTED_SCOPE, qty: 6 }],
    persistedAllocations: [{
      ...ACCOUNTED_SCOPE,
      costLayerSnapshot: [
        { costLayerId: 'layer-dispatched', qty: 6, unitCostBase: 3, shipmentLineId: 'shipment-line-1', source: 'shipment' },
        { costLayerId: 'layer-on-the-shelf', qty: 4, unitCostBase: 5 },
      ],
    }],
  })

  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    { nextAllocations: [{ ...ACCOUNTED_SCOPE, qty: toDecimal(11) }] },
  )

  // o3d-0i5y r12: `allocationBatchAmount: null` removed for the reason given at the r5 test above —
  // A2 comes back for the INCREMENT, so what it already debited stays on record.
  assert.deepEqual(salesOrderUpdates, [{
    inventoryAllocatedDate: null,
    inventoryAllocatedBatchRef: null,
  }], 'the eleventh unit is genuinely unaccounted')
})

test('resetAllocationAccountingIfStaged refuses (and clears no ref) once a shipment is journaled (o3d-0qoo)', async () => {
  // The Group B guard runs BEFORE the un-stage, so a posted shipment leaves both the stamp and
  // the ref intact — the order stays findable against its A2 batch instead of silently losing it.
  const { tx, salesOrderUpdates } = createResetTx({
    inventoryAllocatedDate: new Date('2026-01-01T00:00:00Z'),
    journaledShipmentId: 'shipment-1',
  })

  await assert.rejects(
    () => resetAllocationAccountingIfStaged(
      tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
      'order-1',
    ),
    /posted to accounting/,
  )
  assert.deepEqual(salesOrderUpdates, [])
})

// ---------------------------------------------------------------------------
// o3d-4kfh — a release must give back the RESIDUAL, and must fail closed.
//
// StockLevel.reservedQty is a per-(product, warehouse) AGGREGATE shared by every sales order and
// every production order. Dispatch decrements it but RETAINS the OrderAllocation row, so an
// order's live reservation is (row qty - already-dispatched qty). Releasing the raw retained
// quantity asks the aggregate for units this order no longer holds; the guarded decrement then
// matches nothing, and the branch that used to run floored the WHOLE scope to zero — annihilating
// every other order's reservation in it.
//
// The fixtures below all model the same shape: one scope, two orders, one partial dispatch.
// ---------------------------------------------------------------------------

/**
 * Order A (the order under test) allocated `allocatedQty` of product-1 @ warehouse-1 and has
 * dispatched `dispatchedQty` of it. Order B — a bystander this code path never reads — holds
 * `otherOrderQty` in the SAME scope. reservedQty is the shared aggregate of both live claims.
 */
function partiallyDispatchedScope(options: {
  lineQty: number
  allocatedQty: number
  dispatchedQty: number
  otherOrderQty: number
  quantity: number
  reservedQty: number
  oversellAllowed?: boolean
  refundedQty?: number
  /**
   * The shipment's status. SHIPPED (the default) is the only one that has released reservation;
   * PICKING/PACKED are committed demand whose reservation is still LIVE, which is a different
   * fixture entirely even though `dispatchedQty` is the knob for both.
   */
  shipmentStatus?: 'SHIPPED' | 'PICKING' | 'PACKED' | 'PENDING'
}): MemoryState {
  const product = {
    id: 'product-1',
    sku: 'SKU-1',
    type: 'SIMPLE' as const,
    oversellAllowed: options.oversellAllowed ?? false,
  }
  return baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      lines: [{
        id: 'line-1',
        productId: 'product-1',
        qty: options.lineQty,
        sku: 'SKU-1',
        description: 'Product 1',
        product,
      }],
    },
    products: [product],
    stockLevels: [{
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      quantity: options.quantity,
      reservedQty: options.reservedQty,
    }],
    allocations: [
      { orderId: 'order-1', lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: options.allocatedQty },
      // Order B. Nothing in the allocation path for order-1 reads this row — which is exactly why
      // the old floor could destroy its reservation without leaving a trace naming it.
      { orderId: 'order-2', lineId: 'line-2', productId: 'product-1', warehouseId: 'warehouse-1', qty: options.otherOrderQty },
    ],
    shipments: options.dispatchedQty > 0
      ? [{
        id: 'shipment-1',
        orderId: 'order-1',
        status: options.shipmentStatus ?? 'SHIPPED',
        warehouseId: 'warehouse-1',
        shipmentJournalDate: null,
      }]
      : [],
    shipmentLines: options.dispatchedQty > 0
      ? [{ shipmentId: 'shipment-1', lineId: 'line-1', productId: 'product-1', qty: options.dispatchedQty }]
      : [],
    refundLines: options.refundedQty
      ? [{ orderId: 'order-1', salesOrderLineId: 'line-1', qty: options.refundedQty }]
      : [],
  })
}

function otherOrderReservation(state: MemoryState): number | undefined {
  return (state.allocations ?? []).find((row) => row.orderId === 'order-2')?.qty
}

function ownAllocation(state: MemoryState): number | undefined {
  return (state.allocations ?? []).find((row) => row.orderId === 'order-1')?.qty
}

test('o3d-4kfh: re-allocating a partially dispatched order is a NO-OP and cannot touch the other order', async () => {
  // THE bug, end to end. P@W holds 13 units and reservedQty 13; order A allocated 10, order B 3.
  // Dispatch 5 of A: quantity 8, reservedQty 8, A's row still says 10 (correct — (10-5) + 3 = 8).
  //
  // Re-allocating A recomputed demand net of the dispatch, decided the set had changed, released
  // A's RAW 10 against a reservedQty of 8, matched nothing, and floored the WHOLE scope to zero.
  // B's 3 units vanished without B ever being touched, and the re-reserve of 5 left reservedQty at
  // 5 against a canonical 8 — a shortfall of exactly B's reservation, which is why no order-scoped
  // repair could ever find it: the victim is a DIFFERENT order from the one being written.
  //
  // Now the persisted set retains the dispatched 5, so the recomputed set is IDENTICAL and the
  // whole cycle short-circuits. Nothing is released, nothing is reserved, nobody is robbed.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 5,
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 8,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(
    state.stockLevels[0].reservedQty,
    8,
    'reservedQty still covers A\'s live 5 AND B\'s 3 — the floor used to leave 5 here',
  )
  assert.equal(otherOrderReservation(state), 3, 'B\'s allocation row is untouched')
  assert.equal(ownAllocation(state), 10, 'A keeps its row: 5 live + 5 dispatched-and-retained')
  assert.equal(writeCounts.allocationDeletes, 0, 'and the destructive cycle did not run at all')
  assert.equal(writeCounts.allocationCreates, 0)
})

test('o3d-4kfh: a refund after a partial dispatch releases the RESIDUAL, not the retained quantity', async () => {
  // The same fixture, with the unshipped remainder refunded so demand really does change and the
  // release branch really does run. A holds 5 live of the 10 its row records; releasing 10 against
  // a reservedQty of 8 is what used to floor the scope and delete B's reservation.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 5,
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 8,
    refundedQty: 5,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(
    state.stockLevels[0].reservedQty,
    3,
    'exactly A\'s live 5 was released, leaving B\'s 3 — the floor used to leave 0 here',
  )
  assert.equal(otherOrderReservation(state), 3, 'B\'s allocation row is untouched')
  assert.equal(ownAllocation(state), 5, 'A\'s row retains its dispatched 5 for the accounting trail')
})

test('o3d-4kfh: releasing a FULLY dispatched allocation releases nothing and cannot rob another order', async () => {
  // Every allocated unit has already left, so dispatch has already given the whole reservation
  // back. The retained rows are accounting evidence, not a live claim: the only correct release is
  // zero. Releasing the raw 3 against a reservedQty of 2 that belongs entirely to order B used to
  // floor the scope and delete B's reservation.
  const state = partiallyDispatchedScope({
    lineQty: 3,
    allocatedQty: 3,
    dispatchedQty: 3,
    otherOrderQty: 2,
    quantity: 0,
    reservedQty: 2,
  })
  const client = createClient(state)

  const released = await releaseOrderAllocationsInTx(client as never, 'order-1')

  assert.equal(released.allocations.length, 1, 'the order\'s rows are still reported as released')
  assert.equal(state.stockLevels[0].reservedQty, 2, 'order B keeps its reservation')
  assert.equal(ownAllocation(state), undefined, 'and order-1\'s rows are deleted')
  assert.equal(otherOrderReservation(state), 2)
})

// ---------------------------------------------------------------------------
// o3d-4kfh — user deallocation vs teardown release
//
// The test directly above asserts that the TEARDOWN helper deletes a fully dispatched row, and that
// expectation is still correct for what that helper is now for: `deleteSalesOrder` (the order row,
// its lines and — by cascade — its shipments are all about to be destroyed, so there is no
// surviving entity for the allocation to be evidence FOR) and the cancellation shape, which deletes
// the PENDING/PICKING/PACKED shipments in the same transaction and refuses outright if anything has
// dispatched. What was wrong was that USER deallocation reached the same helper on a LIVE order.
// ---------------------------------------------------------------------------

/** The order under test, with an allocation row carrying the identity + cost snapshot Group B uses. */
function deallocationScope(options: {
  allocatedQty: number
  committedQty: number
  shipmentStatus: 'PENDING' | 'PICKING' | 'PACKED' | 'SHIPPED'
  reservedQty: number
}): MemoryState {
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: options.allocatedQty,
    // The fixture's knob for "there is a shipment of this size"; its STATUS decides whether it has
    // dispatched. Only SHIPPED has released reservation.
    dispatchedQty: options.committedQty,
    otherOrderQty: 3,
    quantity: 20,
    reservedQty: options.reservedQty,
    shipmentStatus: options.shipmentStatus,
  })
  const own = (state.allocations ?? []).find((row) => row.orderId === 'order-1')!
  own.id = 'alloc-a'
  own.costLayerSnapshot = [{ costLayerId: 'layer-1', qty: options.committedQty, unitCost: 4 }]
  return state
}

test('o3d-4kfh: user deallocation is ALLOWED while the only shipment is still PENDING, and TAKES THE DRAFT WITH IT', async () => {
  // A PENDING shipment is a draft the warehouse has not acted on — confirmSalesOrderShipments
  // rewrites it freely and cancellation deletes it. It is not a commitment, so it must not block
  // the ordinary "I allocated the wrong thing, undo it" flow.
  //
  // o3d-4kfh r3 — but "does not block" was as far as this test went, and that was the defect it
  // documented rather than caught. Deallocation deleted the allocation rows and left the draft
  // sitting there: nothing on this branch objects to a PENDING shipment, so the draft survived
  // a Re-Allocate to a different warehouse and then `PENDING -> PICKING` turned it into a
  // commitment with no allocation, no reservation and no way back. The draft must die with the
  // rows it was generated from, in the same transaction.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PENDING', reservedQty: 13,
  })
  assert.equal(state.shipments?.length, 1, 'fixture really does start with a draft shipment')
  assert.ok((state.shipmentLines?.length ?? 0) > 0, 'and the draft really does have lines')

  const released = await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.equal(released.allocations.length, 1)
  assert.equal(ownAllocation(state), undefined, 'the order\'s rows are released and deleted')
  assert.equal(state.stockLevels[0].reservedQty, 3, 'its whole 10 went back, leaving order B\'s 3')
  assert.equal(released.deletedPendingShipmentCount, 1)
  assert.equal(
    state.shipments?.filter((shipment) => shipment.orderId === 'order-1').length,
    0,
    'the draft shipment is gone — leaving it behind is what later becomes an unbacked commitment',
  )
  assert.equal(state.shipmentLines?.length, 0, 'and so are its lines')
})

test('o3d-4kfh r4: deallocation reports the retired draft\'s identity and tracking number', async () => {
  // The teardown used to `deleteMany({ orderId, status: 'PENDING' })` and return only a COUNT. It
  // now goes through the shared reconciliation, which returns what it deleted — so the caller can
  // log something an operator could use to cancel an externally purchased label.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PENDING', reservedQty: 13,
  })
  state.shipments![0].trackingNumber = 'TRACK-DEALLOC'
  state.shipments![0].shippingService = 'DPD Next Day'
  // Captured BEFORE the call: the double really deletes the row, so reading it afterwards would
  // yield undefined and quietly turn the id assertion into a comparison against a fallback.
  const draftId = state.shipments![0].id

  const released = await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.equal(released.deletedPendingShipmentCount, 1)
  assert.deepEqual(released.retiredPendingShipments.map((row) => ({
    id: row.id,
    trackingNumber: row.trackingNumber,
    shippingService: row.shippingService,
    lineCount: row.lineCount,
  })), [{
    id: draftId,
    trackingNumber: 'TRACK-DEALLOC',
    shippingService: 'DPD Next Day',
    lineCount: 1,
  }])
})

test('o3d-4kfh: user deallocation is REFUSED while a PICKING shipment exists', async () => {
  // The reservation would go back while the shipment stayed dispatchable, and dispatch checks only
  // the shared per-(product, warehouse) reservedQty — so it would either fail outright or take its
  // units out of order B's 3.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 5, shipmentStatus: 'PICKING', reservedQty: 13,
  })

  await assert.rejects(
    () => releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1'),
    /Cannot deallocate this order while it has committed shipments \(1 picking\)/,
  )
  assert.equal(ownAllocation(state), 10, 'the allocation row survives intact')
  assert.equal(state.stockLevels[0].reservedQty, 13, 'and no reservation was given back')
})

test('o3d-4kfh: user deallocation is REFUSED while a PACKED shipment exists', async () => {
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 5, shipmentStatus: 'PACKED', reservedQty: 13,
  })

  await assert.rejects(
    () => releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1'),
    /Cannot deallocate this order while it has committed shipments \(1 packed\)/,
  )
  // o3d-2k5: the refusal names a route that exists. Reopening reverts the shipment to a PENDING
  // draft, and a PENDING draft is not a commitment and never reaches this refusal.
  await assert.rejects(
    () => releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1'),
    /"Reopen for repack"/,
  )
  assert.equal(ownAllocation(state), 10)
  assert.equal(state.stockLevels[0].reservedQty, 13)
})

test('o3d-4kfh: user deallocation is REFUSED on a PARTIALLY dispatched order', async () => {
  // 10 allocated, 5 already shipped, 5 still live. The teardown helper would have released the
  // residual 5 correctly — and then deleted the row that is the only record of the 5 that shipped.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 5, shipmentStatus: 'SHIPPED', reservedQty: 8,
  })

  await assert.rejects(
    () => releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1'),
    /Cannot deallocate this order while it has committed shipments \(1 shipped\)/,
  )
  assert.equal(ownAllocation(state), 10, 'the retained row — 5 live + 5 dispatched — is intact')
  assert.equal(state.stockLevels[0].reservedQty, 8)
})

test('o3d-4kfh: the refusal preserves the allocation IDENTITY and cost snapshot Group B resolves through', async () => {
  // The accounting reason, distinct from the stock reason. The Group B shipment journal and the
  // refund cost reversal both resolve a cost-layer entry back to its allocation through
  // `orderAllocationId`, and the pinned layers live in `costLayerSnapshot` on that same row. A
  // SHIPPED-but-UNJOURNALED shipment passes resetAllocationAccountingIfStaged (it only refuses on
  // shipmentJournalDate), so deallocation used to delete both — silently, and by exactly the route
  // updateAllocation now refuses to take one row at a time.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'SHIPPED', reservedQty: 3,
  })
  state.shipments![0].shipmentJournalDate = null

  await assert.rejects(
    () => releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1'),
    /Cannot deallocate this order/,
  )

  const own = (state.allocations ?? []).find((row) => row.orderId === 'order-1')
  assert.equal(own?.id, 'alloc-a', 'the allocation identity survives')
  assert.deepEqual(
    own?.costLayerSnapshot,
    [{ costLayerId: 'layer-1', qty: 10, unitCost: 4 }],
    'and so does the pinned cost snapshot the reversal reads',
  )
})

test('o3d-4kfh: a release bigger than the whole aggregate FAILS CLOSED instead of zeroing the scope', async () => {
  // Genuine drift, with no dispatch to explain it: order A's row claims 5 while the scope only
  // holds 3, all of it order B's. There is no honest way to give 5 back. Refusing rolls the
  // caller's transaction back and leaves every reservation exactly as it was; the old behaviour
  // silently set the scope to 0 and logged about "upstream drift" without naming its victim.
  //
  // lineQty 4 (not 5) so the recomputed set DIFFERS and the release branch is actually reached.
  const state = partiallyDispatchedScope({
    lineQty: 4,
    allocatedQty: 5,
    dispatchedQty: 0,
    otherOrderQty: 3,
    quantity: 10,
    reservedQty: 3,
  })

  await assert.rejects(
    () => allocateSalesOrder(createClient(state), { orderId: 'order-1' }),
    /Cannot release 5 reserved unit\(s\) of product product-1 @ warehouse-1/,
  )
  assert.equal(state.stockLevels[0].reservedQty, 3, 'order B\'s 3 units survive the refusal')
})

test('o3d-4kfh: findUnderReservedScopes does NOT fire on a healthy partially dispatched order', async () => {
  // ownQty > reservedQty is the CORRECT steady state once units have shipped, because the rows are
  // retained and the reservation is not. Feeding raw rows to the detector made it report an
  // integrity ERROR on perfectly healthy data — noise that would have buried the real leak.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 5,
    otherOrderQty: 0,
    quantity: 5,
    reservedQty: 5,
  })

  const errors: string[] = []
  const realError = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
  try {
    await allocateSalesOrder(createClient(state), { orderId: 'order-1' })
  } finally {
    console.error = realError
  }

  assert.deepEqual(
    errors.filter((message) => /reservedQty is BELOW/.test(message)),
    [],
    'a dispatched order is not an under-reserved order',
  )
  assert.equal(state.stockLevels[0].reservedQty, 5, 'and its live reservation is preserved exactly')
})

test('o3d-4kfh: a dispatched order cannot allocate into another order\'s live reservation', async () => {
  // The second over-allocation bug from the same root. buildAvailableStockMapIncludingOwnReservations
  // adds this order's own claim back into availability; given RAW rows it added back 10 where only 5
  // was live, so otherReservedQty came out 0 instead of 3 and all 8 physical units looked free.
  // Demand here (20 ordered, 5 shipped -> 15 outstanding) is deliberately larger than the scope, so
  // the allocator takes everything availability offers.
  const state = partiallyDispatchedScope({
    lineQty: 20,
    allocatedQty: 10,
    dispatchedQty: 5,
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 8,
    oversellAllowed: true,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  // Row 10 = 5 live + 5 retained dispatch, i.e. a LIVE allocation of 5 — the only 5 units order B
  // does not hold. With raw rows the allocator saw 8 free and took all of them, over-allocating
  // straight into B's live reservation.
  assert.equal(ownAllocation(state), 10, 'the live allocation stays at 5, not 8')
  assert.equal(state.stockLevels[0].reservedQty, 8, 'and the aggregate still covers both orders')
  assert.equal(otherOrderReservation(state), 3)
})

test('o3d-4kfh: the unchanged short-circuit still short-circuits after a dispatch', async () => {
  // o3d-i5it must survive the netting. A 10-unit line with 5 dispatched and its 5-unit remainder
  // still allocated recomputes to the same PERSISTED set (5 live + 5 retained), so the sweep must
  // write nothing at all — no release, no delete/recreate, no reservation movement. Before this
  // change the sweep rewrote such an order on every 15-minute rotation, forever.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 5,
    otherOrderQty: 0,
    quantity: 5,
    reservedQty: 5,
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.allocationCount, 1)
  assert.equal(writeCounts.allocationDeletes, 0, 'no deleteMany')
  assert.equal(writeCounts.allocationCreates, 0, 'no re-create')
  assert.equal(state.stockLevels[0].reservedQty, 5, 'no reservation churn')
  assert.deepEqual(result.syncProductIds, [], 'and nothing to push to the storefront')
})

test('o3d-4kfh: buildAvailableStockMapIncludingOwnReservations over-states availability on RAW rows', () => {
  // The unit-level statement of the same defect. 10 physical units, reservedQty 8 = this order's
  // live 5 plus another order's 3, and a retained allocation row of 10.
  const stockRows = [{ productId: 'p1', warehouseId: 'w1', quantity: 10, reservedQty: 8 }]
  const rawRows = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: 10 }]
  const dispatched = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: 5 }]

  assert.equal(
    buildAvailableStockMapIncludingOwnReservations(stockRows, rawRows).get('p1')?.get('w1')?.toNumber(),
    10,
    'raw rows make the other order\'s 3 reserved units look free',
  )
  assert.equal(
    buildAvailableStockMapIncludingOwnReservations(
      stockRows,
      residualAllocationRows(rawRows, dispatched),
    ).get('p1')?.get('w1')?.toNumber(),
    7,
    'residual rows leave the other order\'s 3 units alone',
  )
})

test('o3d-4kfh: findUnderReservedScopes on residual rows separates a real shortfall from a dispatch', () => {
  const stockRows = [{ productId: 'p1', warehouseId: 'w1', reservedQty: 5 }]
  const rows = [{ lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: 10 }]

  assert.deepEqual(
    findUnderReservedScopes(stockRows, residualAllocationRows(rows, [
      { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: 5 },
    ])),
    [],
    '10 allocated, 5 dispatched, 5 reserved is healthy',
  )
  assert.deepEqual(
    findUnderReservedScopes(stockRows, residualAllocationRows(rows, [
      { lineId: 'l1', productId: 'p1', warehouseId: 'w1', qty: 2 },
    ])),
    [{ productId: 'p1', warehouseId: 'w1' }],
    '10 allocated, only 2 dispatched, 5 reserved is a genuine 3-unit shortfall',
  )
})

test('o3d-4kfh: reallocation KEEPS a PICKING commitment covered instead of dropping it', async () => {
  // The mirror image of the dispatch bug, one status earlier. Demand netting excludes every
  // NON-PENDING shipment, but a PICKING shipment has released NO reservation — reservedQty is
  // decremented only on the transition to SHIPPED.
  //
  // Retaining only DISPATCHED quantity therefore rewrote a 10-unit row (5 picked, 5 outstanding)
  // down to the 5 outstanding, released the residual 10 and reserved 5 — leaving the picked 5
  // unbacked and free for another order to take, while the dispatch that follows still decrements
  // reservedQty for them. Retaining the whole COMMITTED set is what makes the row cover both.
  //
  // Fixture: A holds 7 (5 picked + 2), B holds 3, scope has 13 units and reservedQty 10. The
  // outstanding 5 fits, so the set really does change and the release/reserve branch really runs.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 7,
    dispatchedQty: 5,
    shipmentStatus: 'PICKING',
    otherOrderQty: 3,
    quantity: 13,
    reservedQty: 10,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(ownAllocation(state), 10, 'A\'s row covers its 5 picked units AND its 5 outstanding')
  assert.equal(
    state.stockLevels[0].reservedQty,
    13,
    'A holds 10 live (nothing has shipped yet) and B still holds 3',
  )
  assert.equal(otherOrderReservation(state), 3)
})

test('o3d-4kfh: a PICKED order that is already fully covered short-circuits (no churn)', async () => {
  // Same shape, but the row already covers the commitment: the recomputed PERSISTED set is
  // identical, so o3d-i5it's short-circuit must still fire. If retention and demand netting used
  // different shipment sets, this order would be rewritten on every 15-minute sweep rotation.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 5,
    shipmentStatus: 'PICKING',
    otherOrderQty: 3,
    quantity: 13,
    reservedQty: 13,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(writeCounts.allocationDeletes, 0, 'no deleteMany')
  assert.equal(writeCounts.allocationCreates, 0, 'no re-create')
  assert.equal(state.stockLevels[0].reservedQty, 13, 'no reservation movement')
  assert.equal(ownAllocation(state), 10)
})

test('o3d-4kfh: a PACKED commitment is retained on the same footing as a PICKED one', async () => {
  // PACKED is the other pre-dispatch committed status. Nothing about the reservation differs, and
  // the retention must not be written against a single status name.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 6,
    dispatchedQty: 4,
    shipmentStatus: 'PACKED',
    otherOrderQty: 0,
    quantity: 10,
    reservedQty: 6,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(ownAllocation(state), 10, '4 packed + 6 outstanding')
  assert.equal(state.stockLevels[0].reservedQty, 10, 'all ten are live — none of them has shipped')
})

test('o3d-4kfh: a zero-demand (cancelled) order keeps a PICKED commitment reserved', async () => {
  // Deliberate consequence of retaining COMMITTED quantity. A cancelled / fully-refunded order has
  // zero demand, so the whole outstanding reservation goes back — but a PICKING shipment is a
  // commitment that still exists and whose dispatch will decrement reservedQty. Releasing its units
  // here would leave that decrement to come out of some other order's reservation.
  //
  // Cancelling the order properly (cancelSalesOrderFulfillmentState) DELETES its PICKING/PACKED
  // shipments and then releases everything; this path is only the allocator's view.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 4,
    shipmentStatus: 'PICKING',
    otherOrderQty: 0,
    quantity: 10,
    reservedQty: 10,
  })
  state.order.status = 'CANCELLED'

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(ownAllocation(state), 4, 'only the picked commitment survives')
  assert.equal(state.stockLevels[0].reservedQty, 4, 'and only its 4 units stay reserved')
})

// ---------------------------------------------------------------------------
// o3d-4kfh r3 — a rewrite must not leave PENDING drafts it has invalidated behind.
// ---------------------------------------------------------------------------

test('o3d-4kfh r3: a rewrite DELETES the PENDING draft it no longer backs', async () => {
  // 10 allocated with a matching 10-unit draft; stock has since fallen, so the recompute can only
  // place 5. The draft still says 10 — and `PENDING -> PICKING` would have committed all ten of
  // them against a row of five. Nothing else on this branch objects to it: a PENDING shipment is
  // not a commitment, so demand netting ignores it and the retention set does not cover it.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 10,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 13,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(ownAllocation(state), 5, 'the rewrite really did shrink the row (so the branch ran)')
  assert.equal(
    (state.shipments ?? []).filter((shipment) => shipment.orderId === 'order-1').length,
    0,
    'the 10-unit draft the new set cannot cover is gone',
  )
  assert.equal((state.shipmentLines ?? []).length, 0, 'and so are its lines')
})

test('o3d-4kfh r3: a rewrite KEEPS a PENDING draft the new set still covers', async () => {
  // The complement, and the reason the sweep is selective rather than a blanket delete: the
  // 15-minute reallocation sweep and every stock-event re-run reach this branch on perfectly
  // ordinary orders, and a draft can already carry a tracking number and shipping service the
  // operator typed onto it. Growing 7 -> 10 leaves the 7-unit draft fully backed, so it survives.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 7,
    dispatchedQty: 7,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 13,
    reservedQty: 10,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(ownAllocation(state), 10, 'the row grew, so the rewrite branch really ran')
  assert.equal(
    (state.shipments ?? []).filter((shipment) => shipment.orderId === 'order-1').length,
    1,
    'the draft is still backed by the new set and must not be thrown away',
  )
  assert.equal((state.shipmentLines ?? []).length, 1)
})

// ---------------------------------------------------------------------------
// o3d-4kfh r5 (Codex finding 3) — the reconciler must judge drafts against the PERSISTED rows.
// ---------------------------------------------------------------------------

/**
 * o3d-4kfh r6 (Codex finding 2) — a fractional-KIT fixture whose expanded component quantity
 * (0.33338) is NOT representable in `OrderAllocation.qty`'s `Decimal(12,4)`.
 *
 * Shared so the survival test and the reservation-drift tests below cannot drift apart about what
 * "the same order" is; `otherOrderReservedQty` seeds a co-tenant's reservation in the SAME
 * (product, warehouse) aggregate, which is the only way to observe the theft rather than the
 * fail-closed throw that hides it.
 */
function fractionalKitState(options: {
  allocatedQty?: number
  reservedQty?: number
  draftQty?: number | null
  otherOrderReservedQty?: number
} = {}) {
  const allocatedQty = options.allocatedQty ?? 0.3334
  const otherOrderReservedQty = options.otherOrderReservedQty ?? 0
  return baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 1,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      productComponents: [{ componentId: 'component-1', qty: 0.33338, componentType: 'SIMPLE' }],
    }],
    stockLevels: [{
      productId: 'component-1',
      warehouseId: 'warehouse-1',
      quantity: 10,
      reservedQty: (options.reservedQty ?? allocatedQty) + otherOrderReservedQty,
    }],
    allocations: [{
      orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1', qty: allocatedQty,
    }],
    ...(options.draftQty == null ? {} : {
      shipments: [{
        id: 'draft-1', orderId: 'order-1', status: 'PENDING', warehouseId: 'warehouse-1',
        trackingNumber: 'TRACK-FRACTIONAL', shippingService: 'DPD', createdAt: '2026-01-01T00:00:00Z',
        shipmentJournalDate: null,
      }],
      shipmentLines: [{ shipmentId: 'draft-1', lineId: 'line-1', productId: 'component-1', qty: options.draftQty }],
    }),
  })
}

/** The sum of this order's persisted allocation rows — the figure `reservedQty` must equal. */
function ownAllocatedTotal(state: MemoryState): number {
  return (state.allocations ?? [])
    .filter((row) => row.orderId === 'order-1')
    .reduce((sum, row) => sum + Number(row.qty), 0)
}

test('o3d-4kfh r6 (finding 2): a fractional KIT run leaves reservedQty EQUAL to the persisted rows', async () => {
  // THE ASSERTION r5's version omitted, which is why the defect survived a passing suite. It
  // checked only that the draft was still there.
  //
  // The computed component quantity is 0.33338 and the column holds 0.3334. r5 derived the reserve
  // delta from the UNROUNDED in-memory set, so `reservedQty` received 0.333380 while the row stored
  // 0.3334 — two books for the same units, differing by 0.00002. r6 derives it from the rows as
  // re-read through the transaction, so there is one book.
  const state = fractionalKitState({ allocatedQty: 0.3334, reservedQty: 0 })
  state.allocations = []

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.allocations?.length, 1, 'the row was written')
  assert.equal(state.allocations?.[0].qty, 0.3334, 'at the precision the column can hold')
  assert.equal(
    state.stockLevels[0].reservedQty,
    ownAllocatedTotal(state),
    'reservedQty must equal the PERSISTED total, not an unrounded intermediate',
  )
})

test('o3d-4kfh r6 (finding 2): repeated fractional runs cannot drift, and cannot consume a co-tenant\'s reservation', async () => {
  // The consequence r5 left open. With reservedQty at 0.333380 and the row at 0.3334, the exact
  // `allocationSetsMatch` reported a change on the NEXT run too; that rewrite released the
  // persisted 0.3334 from a reservedQty this order had only funded to 0.333380, so the guarded
  // decrement either failed closed (hiding the drift as an error) or — with another order sharing
  // the (product, warehouse) aggregate, as here — succeeded by taking 0.00002 out of that order.
  // That is the theft the whole branch exists to stop.
  const state = fractionalKitState({ allocatedQty: 0.3334, reservedQty: 0, otherOrderReservedQty: 5 })
  state.allocations = []

  for (let run = 0; run < 4; run += 1) {
    await allocateSalesOrder(createClient(state), { orderId: 'order-1' })
    assert.equal(
      state.stockLevels[0].reservedQty,
      ownAllocatedTotal(state) + 5,
      `run ${run + 1}: reservedQty must stay this order's persisted total plus the co-tenant's untouched 5`,
    )
  }

  assert.equal(state.stockLevels[0].reservedQty, 5.3334, 'no accumulated drift across four runs')
})

test('o3d-4kfh r6 (finding 2): a fractional KIT set that rounds to the persisted rows SHORT-CIRCUITS', async () => {
  // The equality half of "one canonical representation". Comparing a persisted 0.3334 against an
  // unrounded computed 0.33338 reported a change forever, so this order was destructively rewritten
  // on every stock event and every 15-minute sweep — and each rewrite was the drift above. Rounding
  // the computed set to the scale the column will store it at is not loosening the comparison; it
  // is asking the question the comparison is for: WOULD REWRITING CHANGE WHAT IS STORED?
  const state = fractionalKitState({ allocatedQty: 0.3334 })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(writeCounts.allocationDeletes, 0, 'no destructive rewrite')
  assert.equal(writeCounts.allocationCreates, 0)
  assert.equal(state.allocations?.[0].qty, 0.3334)
  assert.equal(state.stockLevels[0].reservedQty, 0.3334, 'and no reservation movement')
})

test('o3d-4kfh r5/r6: a fractional KIT draft backed by its ROUNDED row survives', async () => {
  // The defect: `allocateSalesOrder` handed `reconcilePendingShipments` its in-memory
  // `persistedAllocations` on the grounds that it had just written them. It had not written THOSE
  // values — OrderAllocation.qty is Decimal(12,4), so a computed 0.33338 lands as 0.3334. The draft
  // holds what the ROW holds (0.3334, because confirmSalesOrderShipments builds it from the row);
  // reconciled against the unrounded 0.33338 it showed a 0.00002 shortage, twenty times the
  // 0.000001 epsilon, and the whole draft — tracking number included — was deleted.
  //
  // The double rounds on write exactly as numeric(12,4) does (`persistAllocationQty`), so this is
  // the production arithmetic and not a fixture convenience.
  //
  // r6: the draft is now reconciled on BOTH branches (finding 3), so this fixture no longer proves
  // the reconciler was reached by proving a rewrite happened — it is reached either way. What it
  // still pins is the r5 property: the reconciler judges the draft against the STORED 0.3334 and
  // not against the in-memory 0.33338, so an exactly-backed draft and its label survive.
  const state = fractionalKitState({ allocatedQty: 0.3334, draftQty: 0.3334 })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(result.retiredPendingShipments, [], 'nothing may be retired: the stored row backs the draft exactly')
  assert.equal(state.allocations?.[0]?.qty, 0.3334, 'the row is at the column precision')
  assert.deepEqual(
    (state.shipments ?? []).map((shipment) => shipment.id),
    ['draft-1'],
    'the draft is exactly backed by the stored row and must survive',
  )
  assert.equal((state.shipmentLines ?? []).length, 1, 'with its lines intact')
  assert.equal(state.shipments?.[0].trackingNumber, 'TRACK-FRACTIONAL', 'and its label metadata')
  assert.equal(
    state.stockLevels[0].reservedQty,
    ownAllocatedTotal(state),
    'and reservedQty still equals the persisted rows',
  )
})

// ---------------------------------------------------------------------------
// o3d-4kfh r5 (Codex finding 7) — the retirement audit row is durable with the deletion.
// ---------------------------------------------------------------------------

test('o3d-4kfh r5: the retirement audit row is written through the SAME client, BEFORE the delete', async () => {
  // Every caller used to log this after the transaction committed, through `logActivity`, which
  // swallows persistence failures. A crash in that window permanently destroyed the shipment id and
  // tracking number an operator needs to cancel a purchased label.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 10,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 13,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(activityLogWrites.length, 1, 'exactly one retirement record, written on the tx client')
  const entry = activityLogWrites[0] as {
    action: string
    entityId: string
    metadata: { cause: string; retiredShipments: Array<{ shipmentId: string }> }
  }
  assert.equal(entry.action, 'pending_shipments_retired')
  assert.equal(entry.entityId, 'order-1')
  assert.equal(entry.metadata.cause, 'a re-allocation of the order')
  assert.equal(entry.metadata.retiredShipments.length, 1, 'carrying the identity, not a bare count')
  assert.deepEqual(
    txWriteOrder,
    ['activityLog.create', 'shipment.deleteMany'],
    'the evidence is persisted BEFORE the rows it describes are destroyed',
  )
})

test('o3d-6zr2: the retirement record carries the acting user when the caller has one', async () => {
  // The record used to be written after the commit by logActivity, which resolved the session for
  // itself. Written through the transaction client it cannot, so the identity has to be threaded
  // down from the action boundary — otherwise a draft shipment (and the tracking number an operator
  // must cancel with the carrier) retired by a user-triggered re-allocation is attributed to nobody.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 10,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 13,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1', userId: 'user-7' })

  assert.equal(activityLogWrites.length, 1)
  assert.equal((activityLogWrites[0] as { userId: string | null }).userId, 'user-7')
})

test('o3d-6zr2: a cron/batch caller with no session records no user, rather than a wrong one', async () => {
  // The reallocation sweep and the overallocation rebalancer genuinely have no acting user. Null is
  // the honest answer there; the shipment identity and tracking number are recorded either way.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 10,
    dispatchedQty: 10,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 8,
    reservedQty: 13,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(activityLogWrites.length, 1)
  assert.equal((activityLogWrites[0] as { userId: string | null }).userId, null)
})

test('o3d-4kfh r5: a rewrite that retires nothing writes no audit row', async () => {
  // The o3d-i5it property, restated for the audit trail: a run that changed nothing must say
  // nothing. An unconditional record would drown the real ones every 15 minutes.
  const state = partiallyDispatchedScope({
    lineQty: 10,
    allocatedQty: 7,
    dispatchedQty: 7,
    shipmentStatus: 'PENDING',
    otherOrderQty: 3,
    quantity: 13,
    reservedQty: 10,
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(activityLogWrites.length, 0)
  assert.deepEqual(txWriteOrder, [])
})

// ---------------------------------------------------------------------------
// o3d-4kfh r5 (Codex finding 4) — refuseIfCommittedShipmentsExist.
// ---------------------------------------------------------------------------

test('o3d-4kfh r5: refuseIfCommittedShipmentsExist ALLOWS an order whose only shipment is a PENDING draft', async () => {
  // The rebalancer's repair path. Its post-release FIFO pass sets this flag; under the old blanket
  // `refuseIfShipmentsExist` a RETAINED, still-backed draft (which the selective reconciler now
  // deliberately keeps) made the repair refuse, stranding the disproportionate sibling leaf.
  const state = baseState({
    shipments: [{
      id: 'draft-1', orderId: 'order-1', status: 'PENDING', warehouseId: 'warehouse-1',
      trackingNumber: 'TRACK-RETAINED', createdAt: '2026-01-01T00:00:00Z', shipmentJournalDate: null,
    }],
    // A draft the rebuilt rows still back completely — the case the rebalancer strands.
    shipmentLines: [{ shipmentId: 'draft-1', lineId: 'line-1', productId: 'product-1', qty: 3 }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfCommittedShipmentsExist: true,
  })

  assert.equal(result.refused, undefined, 'a draft is not a commitment and must not refuse the rebuild')
  assert.equal(result.allocationCount, 1, 'the order really was allocated (3 units on one row)')
  assert.deepEqual(
    (state.shipments ?? []).map((shipment) => shipment.id),
    ['draft-1'],
    'and the still-backed draft is kept, tracking number and all',
  )
})

test('o3d-4kfh r5: refuseIfCommittedShipmentsExist still REFUSES on a PICKING shipment', async () => {
  const state = baseState({
    shipments: [{
      id: 'ship-1', orderId: 'order-1', status: 'PICKING', warehouseId: 'warehouse-1',
      createdAt: '2026-01-01T00:00:00Z', shipmentJournalDate: null,
    }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfCommittedShipmentsExist: true,
  })

  assert.equal(result.refused, true, 'rebuilding rows underneath a commitment is the original hazard')
  assert.equal(result.error, 'Order has existing shipments; reallocation refused')
})

test('o3d-4kfh r5: the strict refuseIfShipmentsExist still refuses on a PENDING draft', async () => {
  // The narrow flag is additive. Every existing caller (the sweep, pre-fulfilment reallocation, the
  // refund release outbox) keeps the blanket behaviour it was written against.
  const state = baseState({
    shipments: [{
      id: 'draft-1', orderId: 'order-1', status: 'PENDING', warehouseId: 'warehouse-1',
      createdAt: '2026-01-01T00:00:00Z', shipmentJournalDate: null,
    }],
  })

  const result = await allocateSalesOrder(createClient(state), {
    orderId: 'order-1',
    refuseIfShipmentsExist: true,
  })

  assert.equal(result.refused, true)
})

// ---------------------------------------------------------------------------
// o3d-4kfh r6 (Codex finding 1) — the graph-version stamp and the CAS that reads it.
// ---------------------------------------------------------------------------

test('o3d-4kfh r6: findStaleFulfillmentGraphAllocation accepts a matched stamp and refuses a moved one', () => {
  const lines = [{ id: 'line-1', sku: 'KIT-1', description: 'Kit 1', graphVersion: 3 }]

  assert.equal(
    findStaleFulfillmentGraphAllocation(lines, [{ lineId: 'line-1', fulfillmentGraphVersion: 3 }]),
    null,
    'a row expanded from the current recipe is fine',
  )
  const stale = findStaleFulfillmentGraphAllocation(lines, [{ lineId: 'line-1', fulfillmentGraphVersion: 2 }])
  assert.match(String(stale), /KIT-1/, 'the message names the line')
  assert.match(String(stale), /allocation 2, product 3/, 'and both versions, so the operator can see the drift')
  assert.match(String(stale), /Re-allocate this order/)
  // A stamp AHEAD of the product is just as wrong as one behind: it means the rows and the product
  // disagree, and "which is newer" is not a question the row can answer.
  assert.notEqual(
    findStaleFulfillmentGraphAllocation(lines, [{ lineId: 'line-1', fulfillmentGraphVersion: 4 }]),
    null,
  )
})

test('o3d-4kfh r6: a stale row on a line OUTSIDE the validated set is not this check\'s business', () => {
  // The dispatch call is scoped to the transitioning shipment's own sales lines, so an unrelated
  // pre-existing problem elsewhere on the order must not wedge a correct dispatch — the same
  // scoping rule the coverage check already follows.
  assert.equal(
    findStaleFulfillmentGraphAllocation(
      [{ id: 'line-1', sku: 'SKU-1', description: 'Product 1', graphVersion: 1 }],
      [{ lineId: 'line-2', fulfillmentGraphVersion: 0 }],
    ),
    null,
  )
})

test('o3d-4kfh r6: allocateSalesOrder stamps every row with the version it expanded', async () => {
  // Read out of the graph node, i.e. out of the SAME statement as the component list. A separate
  // query under READ COMMITTED could see a version the loaded components do not belong to, and the
  // stamp would then certify a recipe that was never read.
  const state = baseState({
    order: {
      ...baseState().order,
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 1,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: 9,
      productComponents: [
        { componentId: 'component-1', qty: 2, componentType: 'SIMPLE' },
        { componentId: 'component-2', qty: 1, componentType: 'SIMPLE' },
      ],
    }],
    stockLevels: [
      { productId: 'component-1', warehouseId: 'warehouse-1', quantity: 4, reservedQty: 0 },
      { productId: 'component-2', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 0 },
    ],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(
    (state.allocations ?? []).map((row) => row.fulfillmentGraphVersion),
    [9, 9],
    'every component row of the line carries the LINE PRODUCT\'s version',
  )
})

test('o3d-4kfh r6: a re-allocation RE-STAMPS, which is what makes it the advertised repair', async () => {
  // The refusal tells the operator to re-allocate. If the rewrite kept the old stamp that advice
  // would send them round a loop that can never succeed — the r4 failure mode, in a new place.
  const state = baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 1,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: 4,
      // The kit now needs 4; the stale row below holds 2, written against the old recipe.
      productComponents: [{ componentId: 'component-1', qty: 4, componentType: 'SIMPLE' }],
    }],
    stockLevels: [{ productId: 'component-1', warehouseId: 'warehouse-1', quantity: 4, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1',
      qty: 2, fulfillmentGraphVersion: 1,
    }],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.allocations?.[0].qty, 4, 'rebuilt against the current recipe')
  assert.equal(state.allocations?.[0].fulfillmentGraphVersion, 4, 'and re-stamped, so the CAS now passes')
  assert.equal(state.stockLevels[0].reservedQty, 4, 'with the reservation moved to match the persisted row')
})

// ---------------------------------------------------------------------------
// o3d-4kfh r7 (Codex finding 3) — the re-stamp on the UNCHANGED path.
//
// The r6 re-stamp test above only covers a recipe whose QUANTITIES moved, which takes the rewrite
// branch. A recipe change can leave the expanded set numerically identical — components reordered,
// an equivalent rewrite, a sub-kit inlined at the same factors, or simply a rescale the order has
// no stock to follow — and then `allocationSetsMatch` (scope + quantity, by design) reports no
// change and r6 left the stale stamp in place forever. Every later confirmation and shipment
// transition refused the order while telling the operator to re-allocate it, and re-allocating did
// nothing: an advertised exit that silently no-ops.
// ---------------------------------------------------------------------------

/** Line of 1 KIT needing 2 x component-1, already allocated exactly that, stamped `stamp`. */
function equivalentRecipeState(productVersion: number, stamp: number): MemoryState {
  return baseState({
    order: {
      ...baseState().order,
      status: 'ALLOCATED',
      inventoryAllocatedDate: new Date('2026-02-01T00:00:00Z'),
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 1,
        sku: 'KIT-1',
        description: 'Kit 1',
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: productVersion,
      // Same factor as the rows were built from: the edit that moved the version did not move the
      // numbers this order expands to.
      productComponents: [{ componentId: 'component-1', qty: 2, componentType: 'SIMPLE' }],
    }],
    stockLevels: [{ productId: 'component-1', warehouseId: 'warehouse-1', quantity: 2, reservedQty: 2 }],
    allocations: [{
      orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1',
      qty: 2, fulfillmentGraphVersion: stamp,
    }],
  })
}

test('o3d-4kfh r7: a re-allocation whose QUANTITIES are unchanged still repairs the stale stamp', async () => {
  const state = equivalentRecipeState(7, 1)
  const client = createClient(state)
  const before = {
    qty: state.allocations![0].qty,
    reservedQty: state.stockLevels[0].reservedQty,
    inventoryAllocatedDate: state.order.inventoryAllocatedDate,
  }

  const result = await allocateSalesOrder(client, { orderId: 'order-1' })

  assert.equal(state.allocations?.[0].fulfillmentGraphVersion, 7, 'the stamp is repaired')
  // The point of the repair: the refusal that sent the operator here can now actually clear.
  assert.equal(
    findStaleFulfillmentGraphAllocation(
      [{ id: 'line-1', sku: 'KIT-1', description: 'Kit 1', graphVersion: 7 }],
      (state.allocations ?? []).map((row) => ({
        lineId: row.lineId,
        fulfillmentGraphVersion: row.fulfillmentGraphVersion ?? 0,
      })),
    ),
    null,
    'so the CAS the operator was refused by now passes — the advertised exit is a real exit',
  )
  // ...and NOTHING ELSE moved. A re-stamp is not a licence to run the destructive cycle.
  assert.equal(state.allocations?.[0].qty, before.qty, 'the quantity is untouched')
  assert.equal(writeCounts.allocationDeletes, 0, 'no delete/recreate')
  assert.equal(writeCounts.allocationCreates, 0)
  assert.equal(state.stockLevels[0].reservedQty, before.reservedQty, 'no reservation movement')
  assert.equal(
    state.order.inventoryAllocatedDate,
    before.inventoryAllocatedDate,
    'and no accounting reset — clearing this would let the daily batch re-post the same A2 journal',
  )
  assert.deepEqual(result.syncProductIds, [], 'the stock position did not move, so nothing to push')
  assert.equal(writeCounts.allocationUpdateManys, 1, 'exactly one write: the re-stamp itself')
})

test('o3d-4kfh r7: an unchanged run whose stamp is ALREADY current writes nothing at all', async () => {
  // The o3d-i5it churn property, restated for the write the re-stamp adds. The 15-minute sweep
  // rotates over permanent partial backorders; if the re-stamp fired unconditionally it would
  // reintroduce a per-rotation write on every one of them.
  const state = equivalentRecipeState(7, 7)
  const client = createClient(state)
  const before = (state.allocations ?? []).map((row) => ({ ...row }))

  const result = await allocateSalesOrder(client, { orderId: 'order-1' })

  assert.deepEqual(state.allocations, before, 'rows untouched')
  assert.equal(writeCounts.allocationDeletes, 0)
  assert.equal(writeCounts.allocationCreates, 0)
  assert.equal(
    writeCounts.allocationUpdateManys,
    0,
    'and not even a no-op updateMany — an unchanged, current, fully-backed order performs NO write',
  )
  assert.equal(state.stockLevels[0].reservedQty, 2)
  assert.deepEqual(result.syncProductIds, [])
})

// ---------------------------------------------------------------------------
// o3d-kouj — THE IMMUTABLE PER-LINE FULFILMENT-REQUIREMENT SNAPSHOT, END TO END.
//
// The pure halves (capture, parse, resolve, the capturable rule) are in
// tests/products/fulfillment-requirement-snapshot.test.ts. These are the ones that need the
// allocator's transaction: WHEN the pin is written, when it is deliberately NOT written, and what
// stops being true about the graph-version CAS once a line carries one.
// ---------------------------------------------------------------------------

/** A line of 1 KIT that needs `componentQty` x component-1, with stock for `stockQty` of them. */
function pinnableKitState(options: {
  componentQty: number
  graphVersion?: number
  stockQty?: number
  allocations?: AllocationRow[]
  shipments?: ShipmentRow[]
  shipmentLines?: ShipmentLineRow[]
  pinnedRequirements?: unknown
  reservedQty?: number
}): MemoryState {
  return baseState({
    order: {
      ...baseState().order,
      status: 'PROCESSING',
      lines: [{
        id: 'line-1',
        productId: 'kit-1',
        qty: 1,
        sku: 'KIT-1',
        description: 'Kit 1',
        fulfillmentRequirements: options.pinnedRequirements,
        product: { id: 'kit-1', sku: 'KIT-1', type: 'KIT', oversellAllowed: false },
      }],
    },
    products: [{
      id: 'kit-1',
      type: 'KIT',
      fulfillmentGraphVersion: options.graphVersion ?? 3,
      productComponents: [{ componentId: 'component-1', qty: options.componentQty, componentType: 'SIMPLE' }],
    }],
    stockLevels: [{
      productId: 'component-1',
      warehouseId: 'warehouse-1',
      quantity: options.stockQty ?? 10,
      reservedQty: options.reservedQty ?? 0,
    }],
    allocations: options.allocations ?? [],
    shipments: options.shipments ?? [],
    shipmentLines: options.shipmentLines ?? [],
  })
}

test('o3d-kouj: allocating a line PINS the recipe it expanded, in the same run that writes the rows', async () => {
  const state = pinnableKitState({ componentQty: 2, graphVersion: 3 })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(state.allocations?.[0].qty, 2, 'the rows are the current graph\'s expansion')
  assert.deepEqual(
    salesOrderLineSnapshotWrites.map((write) => write.lineId),
    ['line-1'],
    'exactly one pin, for the one line that acquired rows',
  )
  assert.deepEqual(state.order.lines[0].fulfillmentRequirements, {
    version: 1,
    productId: 'kit-1',
    graphVersion: 3,
    capturedAt: (state.order.lines[0].fulfillmentRequirements as { capturedAt: string }).capturedAt,
    requirements: [{ productId: 'component-1', factor: '2' }],
  })
  assert.equal(
    state.allocations?.[0].fulfillmentGraphVersion,
    3,
    'and the row records the version its recipe came from',
  )
})

test('o3d-kouj: a line that already holds an allocation row is NEVER re-pinned', async () => {
  // The kit has since been re-composed 2 -> 5 and the version bumped. The line is mid-flight, so
  // the pin must not move — and because the pin is what the run expands, the rows must not either.
  const pinned = {
    version: 1,
    productId: 'kit-1',
    graphVersion: 3,
    capturedAt: '2026-08-01T00:00:00.000Z',
    requirements: [{ productId: 'component-1', factor: '2' }],
  }
  const state = pinnableKitState({
    componentQty: 5,
    graphVersion: 9,
    reservedQty: 2,
    pinnedRequirements: pinned,
    allocations: [{
      orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1',
      qty: 2, fulfillmentGraphVersion: 3,
    }],
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(salesOrderLineSnapshotWrites, [], 'no pin write at all')
  assert.deepEqual(state.order.lines[0].fulfillmentRequirements, pinned, 'the pin is byte-for-byte unchanged')
  assert.equal(state.allocations?.[0].qty, 2, 'the rebuilt set is the PIN\'s expansion, not 5')
  assert.equal(writeCounts.allocationCreates, 0, 'and the set is unchanged, so nothing is rewritten')
  assert.equal(writeCounts.allocationDeletes, 0)
  assert.equal(state.stockLevels[0].reservedQty, 2, 'the reservation is untouched')
})

test('o3d-kouj: a line holding NOTHING re-pins, which is what keeps "re-allocate" a real remedy', async () => {
  // Same re-composed kit, but this line has been deallocated — it holds no row and no committed
  // shipment, so nothing is committed against the old recipe and adopting the new one costs nothing.
  const state = pinnableKitState({
    componentQty: 5,
    graphVersion: 9,
    pinnedRequirements: {
      version: 1,
      productId: 'kit-1',
      graphVersion: 3,
      capturedAt: '2026-08-01T00:00:00.000Z',
      requirements: [{ productId: 'component-1', factor: '2' }],
    },
  })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(salesOrderLineSnapshotWrites.map((write) => write.lineId), ['line-1'])
  assert.deepEqual(
    (state.order.lines[0].fulfillmentRequirements as { requirements: unknown }).requirements,
    [{ productId: 'component-1', factor: '5' }],
    'the pin is refreshed to the current recipe',
  )
  assert.equal(state.allocations?.[0].qty, 5, 'and the rows follow it')
})

test('o3d-kouj: a line that got NO row is not pinned, so the 15-minute sweep still writes nothing', async () => {
  // A permanent backorder: no stock, so the run places nothing. Pinning here would be a write on
  // every rotation forever, for a line that has committed to nothing (o3d-i5it).
  const state = pinnableKitState({ componentQty: 2, stockQty: 0 })

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(state.allocations, [])
  assert.deepEqual(salesOrderLineSnapshotWrites, [], 'no pin, and therefore no write at all')
  assert.equal(state.order.lines[0].fulfillmentRequirements, undefined)
})

test('o3d-kouj: a UNIFORM rescale of the kit cannot move what a pinned, part-committed order requires', async () => {
  // THE ESCAPE THE CAS EXISTS FOR, replayed with the pin in place. 2xA/kit, one kit allocated and
  // PICKING; the kit is then rescaled to 4xA — uniform, so every proportionality check is blind to
  // it, and the CAS was the only thing that caught it. With the pin, the order simply keeps
  // requiring 2, so there is nothing left to catch.
  const pinned = {
    version: 1,
    productId: 'kit-1',
    graphVersion: 3,
    capturedAt: '2026-08-01T00:00:00.000Z',
    requirements: [{ productId: 'component-1', factor: '2' }],
  }
  const state = pinnableKitState({
    componentQty: 4,
    graphVersion: 9,
    reservedQty: 2,
    pinnedRequirements: pinned,
    allocations: [{
      orderId: 'order-1', lineId: 'line-1', productId: 'component-1', warehouseId: 'warehouse-1',
      qty: 2, fulfillmentGraphVersion: 3,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'PICKING', warehouseId: 'warehouse-1',
      shipmentJournalDate: null,
    }],
    shipmentLines: [{ shipmentId: 'shipment-1', lineId: 'line-1', productId: 'component-1', qty: 2 }],
  })
  const client = createClient(state)

  // THE COMMITMENT CHECK PASSES. Before the pin this same state was refused at every transition
  // including dispatch, with "re-allocate this order" — advice that could not clear it, because the
  // pin deliberately refuses to move while the line holds rows.
  assert.equal(
    await validateCommittedShipmentCoverage(client, 'order-1'),
    null,
    'a pinned line is judged against its own recipe, so the picked set is complete and proportional',
  )
  // The upward half too: one kit ordered still means TWO components, so the retained row of 2 is
  // exactly the whole claim and nothing is outstanding. Judged against the rescaled recipe the same
  // rows read as half a kit's worth of a four-component kit.
  assert.equal(await validateAllocationIntegrity(client, 'order-1'), null)

  // And the same state WITHOUT the pin is refused, which is the behaviour that must survive for
  // every line that has never been allocated since this column shipped.
  state.order.lines[0].fulfillmentRequirements = undefined
  const unpinnedError = await validateCommittedShipmentCoverage(createClient(state), 'order-1')
  assert.match(String(unpinnedError), /computed against an older version of that product's component graph/)
  assert.match(String(unpinnedError), /allocation 3, product 9/)
})

test('o3d-kouj: the CAS is skipped per LINE, not switched off', () => {
  const lines = [
    { id: 'pinned', sku: 'KIT-1', description: 'Kit 1', graphVersion: 9, snapshotBacked: true },
    { id: 'unpinned', sku: 'KIT-2', description: 'Kit 2', graphVersion: 9, snapshotBacked: false },
  ]

  assert.equal(
    findStaleFulfillmentGraphAllocation(lines, [{ lineId: 'pinned', fulfillmentGraphVersion: 1 }]),
    null,
    'the product moved, but the pinned line was never judged against the product',
  )
  assert.match(
    String(findStaleFulfillmentGraphAllocation(lines, [{ lineId: 'unpinned', fulfillmentGraphVersion: 1 }])),
    /Allocation for sales line KIT-2 was computed against an older version/,
  )
})

// ---------------------------------------------------------------------------
// o3d-kouj — DORMANT PINS
//
// The capture rule reads correctly forwards (a line pins while it holds nothing in flight, and is
// untouchable once it holds an allocation row or a committed shipment line) and leaves a gap
// backwards. When a line's last allocation row goes away the line becomes capturable again, so the
// NEXT allocation will expand the CURRENT graph — but the OLD pin is still on the row until that
// happens, and every reader goes through `lineFulfillmentRequirements`, which uses a pin whenever
// one is present. Between the deallocation and the re-allocation, readers and the next allocation
// therefore answer from different recipes.
// ---------------------------------------------------------------------------

/** The pin a line carries after a real capture: one unit of `kit-1` = 2 x `component-1`. */
function stalePin(productId: string, graphVersion: number) {
  return {
    version: 1,
    productId,
    graphVersion,
    capturedAt: '2026-08-01T00:00:00.000Z',
    requirements: [{ productId: 'component-1', factor: '2' }],
  }
}

test('o3d-kouj: deallocation retires the pin it just made dormant', async () => {
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PENDING', reservedQty: 13,
  })
  const line = state.order.lines[0]
  line.fulfillmentRequirements = stalePin(line.productId!, 4)

  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')

  assert.equal(ownAllocation(state), undefined, 'the rows really are gone')
  assert.equal(
    state.order.lines[0].fulfillmentRequirements,
    null,
    'so the pin is retired — a reader must not keep answering from a recipe nothing is committed to',
  )
})

test('o3d-kouj: a line whose pin still backs a COMMITTED shipment keeps it', async () => {
  // The frozen-forever half of the rule. `releaseOrderAllocationsInTx` is the unconditional teardown
  // and deletes allocation rows even for a line holding a picked shipment, so "no allocation rows"
  // is NOT on its own evidence that the pin is dormant — the shipment is what still stands against
  // it, and that is the case this asserts rather than assumes.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PICKING', reservedQty: 13,
  })
  const line = state.order.lines[0]
  const pin = stalePin(line.productId!, 4)
  line.fulfillmentRequirements = pin

  await releaseOrderAllocationsInTx(createClient(state) as never, 'order-1')

  assert.equal(ownAllocation(state), undefined, 'the teardown deleted the rows regardless')
  assert.deepEqual(
    state.order.lines[0].fulfillmentRequirements,
    pin,
    'but the committed shipment still stands against that recipe, so the pin survives',
  )
})

test('o3d-kouj: cancelling an order retires its pins, AFTER the picked shipments are destroyed', async () => {
  // Ordering matters and is easy to get backwards: cancellation deletes the PENDING/PICKING/PACKED
  // shipments, so a clear run BEFORE that delete would see the picked shipment, decide the line was
  // untouchable, and leave a pin behind with nothing at all still standing against it.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PICKING', reservedQty: 13,
  })
  state.order.status = 'PROCESSING'
  const line = state.order.lines[0]
  line.fulfillmentRequirements = stalePin(line.productId!, 4)

  await cancelSalesOrderFulfillmentState(createClient(state) as never, { orderId: 'order-1' })

  assert.equal(
    state.shipments?.filter((shipment) => shipment.orderId === 'order-1' && shipment.status === 'PICKING').length,
    0,
    'the picked shipment was destroyed by the cancel',
  )
  assert.equal(
    state.order.lines[0].fulfillmentRequirements,
    null,
    'and the pin went with it — nothing is left for that recipe to certify',
  )
})

test('o3d-kouj: a line that never carried a pin is not written to at all', async () => {
  // The sweep selects on "carries a pin". Without that filter it would rewrite every line of every
  // order on every deallocation, which is a write per line per rotation of the reallocation sweep.
  const state = deallocationScope({
    allocatedQty: 10, committedQty: 10, shipmentStatus: 'PENDING', reservedQty: 13,
  })
  // The client factory resets the recorder, so it has to be built BEFORE the baseline is read —
  // otherwise the baseline is another test's leftovers and the assertion compares nothing.
  const client = createClient(state)
  const writesBefore = salesOrderLineSnapshotWrites.length
  assert.equal(writesBefore, 0)

  await releaseOrderAllocationsForDeallocationInTx(client as never, 'order-1')

  assert.equal(
    salesOrderLineSnapshotWrites.length,
    writesBefore,
    'no snapshot write of any kind for a line that had nothing pinned',
  )
})

// ---------------------------------------------------------------------------------------------
// o3d-0i5y r11 (Codex round 11, finding 3) — A CANCELLATION KEEPS THE EVIDENCE OF WHAT A2 POSTED,
// AND STILL RAISES NO REVERSAL.
//
// The cancel path un-stages the order (clearing `inventoryAllocatedDate`, its batch ref and
// `allocationBatchAmount`) and then `deleteMany`s every allocation row — so both copies of the
// record die in one committed transaction and nothing anywhere says the pounds standing in
// Allocated Inventory for this order exist.
//
// It does NOT reverse, deliberately: `o3d-batch-cancelrb` owns this contra on the refund side, its
// open balance is `SalesOrder.allocationBatchAmount` less relief it can prove from Group B's and
// earlier refunds' own journal lines, and an ALLOCATION_REVERSAL raised here is neither of those —
// so a cancelled-then-refunded order would credit Allocated Inventory twice for the same units.
// A record cannot double-count; a journal can.
// ---------------------------------------------------------------------------------------------

test('o3d-0i5y r11: cancelling an order RECORDS the Group A2 debit its deleted rows were the only evidence of', async () => {
  resetAccountingQueue()
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    stockLevels: [{ productId: 'product-a', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 10 }],
    allocations: [{
      id: 'alloc-a',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-a',
      warehouseId: 'warehouse-1',
      qty: 10,
      // 10 units A2 pinned and posted at £4 — £40 of DR Allocated Inventory / CR Inventory.
      costLayerSnapshot: [{
        costLayerId: 'layer-1',
        qty: '10.000000',
        unitCostBase: '4.000000',
        postedUnitCostBase: '4.000000',
      }],
    }],
  })
  const client = createClient(state)

  const result = await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })

  assert.equal(result.previousStatus, 'ALLOCATED')
  assert.deepEqual(state.allocations, [], 'the rows are gone, as cancellation requires')
  const recorded = activityLogWrites.filter((row) => row.action === 'allocation_debit_standing_on_cancel')
  assert.equal(recorded.length, 1, 'and what they recorded is not gone with them')
  assert.equal(recorded[0].level, 'WARNING')
  assert.equal(recorded[0].tag, 'accounting')
  assert.match(
    String(recorded[0].description),
    /£40\.00 of DR Allocated Inventory \/ CR Inventory stands against this order/,
    'the exact amount A2 recorded posting — 10 units at £4 — which nothing else can now say',
  )
  assert.equal(
    (recorded[0].metadata as { postedAmountBase: number }).postedAmountBase,
    40,
    'and machine-readable, so a later repair does not have to parse prose',
  )
  // MED-3: a non-INVOICE-basis order can never have an unwind run, so its ordinary advice is unchanged: reverse through a refund, or by hand if none is coming.
  assert.match(String(recorded[0].description), /Reverse by hand, or through a refund, if the debit is real and no refund is coming/)
  assert.doesNotMatch(String(recorded[0].description), /Stranded Allocated check keeps reporting/, 'no claim about a check that does not fire here')
  assert.deepEqual(
    queuedAccountingSyncs,
    [],
    'and NO reversal journal is raised here: the refund side of this contra owns it, and its open '
    + 'balance cannot see an ALLOCATION_REVERSAL, so one raised here would be credited a second time',
  )
  const recordIndex = txWriteOrder.indexOf('activityLog.create')
  const deleteIndex = txWriteOrder.indexOf('orderAllocation.deleteMany')
  assert.ok(recordIndex >= 0 && deleteIndex >= 0)
  assert.ok(
    recordIndex < deleteIndex,
    'written BEFORE the delete — after it there is nothing left to read the amount from',
  )
})

test('o3d-0i5y r11: a cancellation whose record cannot say what was posted names those units instead of valuing them', async () => {
  // The bound on the rule, and the same one the reversal path applies: an entry with no
  // `postedUnitCostBase` — every entry written before r9 — is not evidence of £0, it is evidence of
  // nothing. Valuing it from the pin would report an amount a landed-cost revaluation has rewritten.
  resetAccountingQueue()
  const state = baseState({
    order: { ...baseState().order, status: 'ALLOCATED' },
    stockLevels: [{ productId: 'product-a', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 10 }],
    allocations: [{
      id: 'alloc-a',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-a',
      warehouseId: 'warehouse-1',
      qty: 10,
      costLayerSnapshot: [
        { costLayerId: 'layer-1', qty: '6.000000', unitCostBase: '4.000000', postedUnitCostBase: '4.000000' },
        // Pinned by a pre-r9 pass: the pin says £9 today, and says nothing about what was posted.
        { costLayerId: 'layer-2', qty: '4.000000', unitCostBase: '9.000000' },
      ],
    }],
  })
  const client = createClient(state)

  await cancelSalesOrderFulfillmentState(client as never, { orderId: 'order-1' })

  const recorded = activityLogWrites.filter((row) => row.action === 'allocation_debit_standing_on_cancel')
  assert.equal(recorded.length, 1)
  assert.match(
    String(recorded[0].description),
    /£24\.00 of DR Allocated Inventory/,
    'only the 6 evidenced units are valued — 6 x £4 — and emphatically not 6 x £4 + 4 x £9 = £60',
  )
  assert.match(
    String(recorded[0].description),
    /4 of those unit\(s\) carry no record of what was posted for them \(cost layer\(s\) layer-2\)/,
    'the rest are NAMED, with their layer, so a human can decide rather than a guess being filed',
  )
  assert.equal((recorded[0].metadata as { unevidencedQty: string }).unevidencedQty, '4')
  assert.deepEqual(queuedAccountingSyncs, [])
})

async function cancelInvoiceGoneOrder(deferral: Record<string, unknown>, cancel: { automated?: boolean } = {}): Promise<string> {
  resetAccountingQueue()
  const base = baseState()
  const state = baseState({
    order: {
      ...base.order,
      status: 'ALLOCATED',
      revenueDeferralBasis: 'INVOICE',
      revenueDeferredDate: new Date('2026-11-01T12:00:00Z'),
      accountingInvoiceId: null,
      revenueDeferralUnwindInvoiceId: null,
      revenueDeferralUnwindOwedAt: new Date('2026-11-20T12:00:00Z'),
      revenueDeferralUnwoundAmount: null,
      inventoryAllocatedDate: new Date('2026-11-01T12:00:00Z'),
      allocationBatchAmount: 40,
      ...deferral,
    } as never,
    stockLevels: [{ productId: 'product-a', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 10 }],
    allocations: [{
      id: 'alloc-a', orderId: 'order-1', lineId: 'line-1', productId: 'product-a', warehouseId: 'warehouse-1', qty: 10,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '4.000000', postedUnitCostBase: '4.000000' }],
    }],
  })
  await cancelSalesOrderFulfillmentState(createClient(state) as never, { orderId: 'order-1', automated: cancel.automated })
  const recorded = activityLogWrites.filter((row) => row.action === 'allocation_debit_standing_on_cancel')
  assert.equal(recorded.length, 1, 'the refused reversal files the standing-debit record')
  return String(recorded[0].description)
}

test('invoice-gone cancel, reversal refused, unwind STILL OWED: the record says the nightly unwind retries and to post nothing by hand', async () => {
  const description = await cancelInvoiceGoneOrder({})
  assert.match(description, /the nightly unwind is the only path for this reversal and it retries it every night/i)
  assert.match(description, /do NOT post the reversal by hand/)
  assert.match(description, /the nightly unwind is the only path for it/)
  assert.match(description, /fix the cause/)
  assert.doesNotMatch(description, /no refund will reverse this debit\. Post DR Inventory/)
  assert.doesNotMatch(description, /only if it has run and the order still reports/, 'no "then post it by hand" escape hatch')
})

type CancelScenario = {
  deferral?: Record<string, unknown>
  connector?: { id: string } | null
  journal?: boolean
  pendingShipment?: boolean
  enqueue?: 'writes' | 'silent-no-op' | 'shadowed' | 'asserted-only' | 'not-configured'
  snapshot?: Array<Record<string, string>>
}

/** Cancels an invoice-gone order and returns EVERY activity row the cancel wrote, whichever refusal it hit. */
async function cancelInvoiceGoneOrderRows(scenario: CancelScenario): Promise<Array<{ action: string; description: string }>> {
  resetAccountingQueue(scenario.enqueue ?? 'writes')
  if (scenario.connector !== undefined) activeAccountingConnector = scenario.connector
  const base = baseState()
  const state = baseState({
    order: {
      ...base.order,
      status: 'ALLOCATED',
      revenueDeferralBasis: 'INVOICE',
      revenueDeferredDate: new Date('2026-11-01T12:00:00Z'),
      accountingInvoiceId: null,
      revenueDeferralUnwindInvoiceId: null,
      revenueDeferralUnwindOwedAt: new Date('2026-11-20T12:00:00Z'),
      revenueDeferralUnwoundAmount: null,
      inventoryAllocatedDate: new Date('2026-11-01T12:00:00Z'),
      allocationBatchAmount: 40,
      ...scenario.deferral,
    } as never,
    stockLevels: [{ productId: 'product-a', warehouseId: 'warehouse-1', quantity: 20, reservedQty: 10 }],
    allocations: [{
      id: 'alloc-a', orderId: 'order-1', lineId: 'line-1', productId: 'product-a', warehouseId: 'warehouse-1', qty: 10,
      costLayerSnapshot: scenario.snapshot ?? [{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '4.000000', postedUnitCostBase: '4.000000' }],
    }],
    shipments: scenario.pendingShipment ? [{ id: 'ship-1', orderId: 'order-1', status: 'PENDING' }] as never : undefined,
  })
  if (scenario.journal) withA2Journal(state, { status: 'SYNCED', journalDebit: 40 })
  await cancelSalesOrderFulfillmentState(createClient(state) as never, { orderId: 'order-1' })
  return activityLogWrites.map((row) => ({ action: String(row.action), description: String(row.description) }))
}

const OWED_SCENARIOS: Array<[string, string, CancelScenario]> = [
  ['no ledger can be established', 'allocation_reversal_unproved', { connector: null }],
  ['the A2 debit cannot be proved posted', 'allocation_reversal_unproved', {}],
  ['the accounts are not mapped', 'allocation_reversal_unpostable', { connector: { id: 'unmapped-ledger' } }],
  ['a relief cannot be read', 'allocation_reversal_unproved', { journal: true, pendingShipment: true }],
  ['the reversal was not queued', 'allocation_reversal_unqueued', { journal: true, enqueue: 'silent-no-op' }],
  ['a unit carries no record of what was posted', 'allocation_reversal_unevidenced', { snapshot: [
    { costLayerId: 'layer-1', qty: '6.000000', unitCostBase: '4.000000', postedUnitCostBase: '4.000000' },
    { costLayerId: 'layer-2', qty: '4.000000', unitCostBase: '9.000000' },
  ] }],
]

for (const [name, action, scenario] of OWED_SCENARIOS) {
  test(`invoice-gone cancel, unwind OWED, ${name}: EVERY activity row the cancel writes says the unwind retries, none advises a hand-post`, async () => {
    const rows = await cancelInvoiceGoneOrderRows(scenario)
    const refusal = rows.filter((row) => row.action === action)
    assert.ok(refusal.length >= 1, `the ${action} record is written`)
    assert.ok(rows.some((row) => row.action === 'allocation_debit_standing_on_cancel'), 'and the standing-debit record')
    const handPost = /Post (CR|DR) [^.]* by hand|Post the DR Inventory \/ CR Allocated Inventory reversal by hand|Reverse by hand|post the journal by hand/
    for (const row of rows) assert.doesNotMatch(row.description, handPost, `${row.action}: no hand-post instruction`)
    for (const row of rows.filter((entry) => /^allocation_(reversal|debit_standing)/.test(entry.action))) {
      assert.match(row.description, /retries it every night|retries this reversal every night/, `${row.action}: names the nightly run as the retry`)
      assert.match(row.description, /do NOT post the reversal by hand/, `${row.action}: says not to hand-post`)
    }
  })

  test(`invoice-gone cancel, deferral ALREADY unwound, ${name}: still no hand-post advice (the nightly Allocated reversal retry owns it)`, async () => {
    const rows = await cancelInvoiceGoneOrderRows({ ...scenario, deferral: { revenueDeferralUnwoundAmount: '400' } })
    const refusal = rows.filter((row) => row.action === action)
    assert.ok(refusal.length >= 1)
    const handPost = /Post (CR|DR) [^.]* by hand|Post the DR Inventory \/ CR Allocated Inventory reversal by hand|Reverse by hand|post the journal by hand/
    for (const row of rows) assert.doesNotMatch(row.description, handPost, `${row.action}: no hand-post instruction`)
    for (const row of refusal) assert.match(row.description, /do NOT post/i, `${row.action}: says not to hand-post`)
  })
}

test('invoice-gone cancel, unwind OWED, the connector does not post this journal type: the record does not promise a retry that is futile, and still rules out the hand-post', async () => {
  const rows = await cancelInvoiceGoneOrderRows({ journal: true, enqueue: 'not-configured' })
  const unqueued = rows.filter((row) => row.action === 'allocation_reversal_unqueued')
  assert.equal(unqueued.length, 1)
  const text = unqueued[0].description.replace(/\s+/g, ' ')
  assert.match(text, /will be refused again until the accounting connector posts this journal type/)
  assert.match(text, /Do NOT post the reversal by hand/)
  assert.doesNotMatch(text, /nightly unwind retries this reversal for whatever is still open/, 'the generic "it retries" note would send the operator to wait')
  assert.doesNotMatch(text, /Post DR Inventory \/ CR Allocated Inventory for this amount by hand/)
})

test('invoice-gone cancel with the order still naming the voided invoice (voided in Xero), unwind owed: the records say the unwind retries', async () => {
  const rows = await cancelInvoiceGoneOrderRows({ connector: null, deferral: { accountingInvoiceId: 'INV-1', revenueDeferralUnwindInvoiceId: 'INV-1', revenueDeferralUnwindReason: 'INVOICE_VOIDED' } })
  const refusal = rows.filter((row) => row.action === 'allocation_reversal_unproved')
  assert.equal(refusal.length, 1, 'the cancel took the invoice-gone path: no refund was demanded and the reversal was attempted')
  assert.match(refusal[0].description, /retries it every night/)
  assert.doesNotMatch(refusal[0].description, /Post the DR Inventory/)
  const standing = rows.filter((row) => row.action === 'allocation_debit_standing_on_cancel')
  assert.equal(standing.length, 1)
  assert.match(standing[0].description, /do NOT post the reversal by hand/)
})

test('invoice-gone cancel, reversal refused, deferral ALREADY unwound: the nightly retry owns it, so no hand-post advice either', async () => {
  const description = await cancelInvoiceGoneOrder({ revenueDeferralUnwoundAmount: '400' })
  assert.match(description, /do NOT post the reversal by hand/)
  assert.doesNotMatch(description, /Post DR Inventory \/ CR Allocated Inventory by hand/)
})

test('o3d-0i5y r11: a warehouse move KEEPS a landed-cost correction that lands between the plan and the rewrite', async () => {
  // The fourth caller of the carry-over rule, and the same defect r10 fixed in Group A2 and r11
  // fixed in the manual editor: the plan was drawn from `existingAllocs`, read at the top of the
  // transaction, and the rewrite serialized it back out. `updateSnapshotsForCostLayerChange` takes
  // no sales-order lock, so it commits freely in that window.
  //
  // 10 units posted at warehouse-2 and pinned at £5 a unit; while the re-allocation runs, a landed
  // cost reprices that layer £5 -> £7 (the correction posts the £20 to COGS/Inventory and never to
  // Allocated Inventory). The whole claim then moves to warehouse-1.
  resetAccountingQueue()
  const state = movedState(10)
  const client = createClient(state)
  lockedAllocationRecords = {
    'line-1|warehouse-2|product-1': [{ costLayerId: 'layer-w2', qty: '10.000000', unitCostBase: '7.000000' }],
  }

  await allocateSalesOrder(client, { orderId: 'order-1' })

  const rows = (state.allocations ?? []).filter((row) => row.orderId === 'order-1')
  assert.deepEqual(rows.map((row) => `${row.warehouseId}:${Number(row.qty)}`), ['warehouse-1:10'])
  const record = parseCostLayerSnapshot(rows[0].costLayerSnapshot)
  assert.equal(sumCostLayerSnapshotQty(record).toString(), '10', 'the 10 posted units still move with the units')
  assert.equal(
    sumCostLayerSnapshot(record).toString(),
    '70',
    'and they arrive at the CORRECTED £7 a unit. Carried off the plan they would land at £5 = £50, the '
    + 'correction would be gone, and Group B would relieve those ten at £5 — £20 of real cost never '
    + 'reaching cost of sales',
  )
  assert.deepEqual(queuedAccountingSyncs, [], 'nothing left the order, so nothing is reversed')
})

// o3d-aqke (Codex r1 finding 2) — THE ALLOCATOR MUST NOT PLAN A ROW ITS OWN STORAGE REFUSES.
//
// `StockLevel.quantity` is `Decimal(14,6)`; `OrderAllocation.qty` is `Decimal(12,4)`. Feasibility
// used to be decided against the RAW 6dp availability, and `canonicalAllocationQty` then rounded
// the requirement half-up — correctly, once, after the whole multiplication — which can land the
// persisted row up to half an ulp ABOVE the stock the plan was drawn from. The reserve follows the
// row, and `stock_levels_reserved_qty_lte_quantity` is a VALIDATED check constraint (migration
// 20260624120000), so the outcome is not an over-booking that a census can see later: it is a
// Postgres check violation that rolls the whole allocation transaction back, leaving the operator a
// constraint name and no statement of what IMS was attempting.

test('o3d-aqke: a 6dp availability is allocated at the scale the row can hold, not half an ulp above it', async () => {
  // 1.000050 of stock. Raw: allocQty = min(3, 1.00005) -> canonical 1.0001, i.e. 0.00005 MORE than
  // exists. Floored: allocQty = min(3, 1.0000) -> canonical 1.0000, which fits exactly.
  const state = baseState({
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 1.00005, reservedQty: 0 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal((state.allocations ?? [])[0]?.qty, 1, 'the row is 1.0000, the largest Decimal(12,4) inside 1.000050')
  assert.equal(state.stockLevels[0].reservedQty, 1)
  assert.equal(
    state.stockLevels[0].reservedQty <= state.stockLevels[0].quantity,
    true,
    'reservedQty <= quantity is a VALIDATED check constraint — breaching it aborts the transaction, it does not over-book',
  )
  // The sub-ulp remainder is not lost stock, it is stock no allocation row could ever have held.
  assert.equal(result.unallocatedLines.length, 1)
})

test('o3d-aqke: an exact availability is still allocated in full', async () => {
  // The guard against the floor becoming a tax. Nothing below the fourth decimal means nothing to
  // give up, and a whole-unit warehouse — every real one — must be unaffected.
  const state = baseState({
    stockLevels: [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: 3, reservedQty: 0 }],
  })

  const result = await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(result.success, true)
  assert.equal((state.allocations ?? [])[0]?.qty, 3)
  assert.equal(state.stockLevels[0].reservedQty, 3)
})

// ---------------------------------------------------------------------------------------------
// o3d-i0o6 — A REVERSAL MAY ONLY BE RAISED ON PROOF THAT THE DEBIT POSTED, WHERE THIS CREDIT LANDS.
//
// `postedUnitCostBase` is an amount A2 WROTE onto the entry. o3d-o97 r3 established, on this exact
// contra and about the per-order twin of that field, that an amount written beside a stamp proves
// NEITHER POSTING NOR DESTINATION: the batch log is created only when the window's rounded total is
// positive while the amounts are stamped unconditionally; the log is created PENDING and the remote
// call is a different transaction that can end FAILED or CANCELLED; and the amount names no ledger
// and no account.
//
// These tests are about the direction of that error that MOVES MONEY THAT WAS NEVER THERE.
// ---------------------------------------------------------------------------------------------

/** A2 staged this order into journal `a2-log-1` on xero, account 631, and the journal did X. */
function withA2Journal(
  state: ReturnType<typeof baseState>,
  options: { status?: string | null; connector?: string; accountCode?: string; journalDebit?: number } = {},
): ReturnType<typeof baseState> {
  const connector = options.connector ?? 'xero'
  const accountCode = options.accountCode ?? '631'
  state.order.allocationBatchSyncLogId = 'a2-log-1'
  state.order.allocationBatchConnector = connector
  state.order.allocationBatchAccountCode = accountCode
  state.accountingSyncLogs = options.status == null ? [] : [{
    id: 'a2-log-1',
    status: options.status,
    connector,
    // The WINDOW's debit — this order's £40 is one member of a whole day's batch.
    payload: { lines: [{ accountCode, debit: options.journalDebit ?? 500 }, { accountCode: '630', credit: options.journalDebit ?? 500 }] },
  }]
  return state
}

function reversalRefusals(): Array<Record<string, unknown>> {
  return activityLogWrites.filter((row) => row.action === 'allocation_reversal_unproved')
}

test('o3d-i0o6: the CONTROL — a proved A2 journal still gets its £16 reversal', async () => {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1, 'the reversal is raised where the debit is proved')
  assert.deepEqual(
    queuedAccountingSyncs[0].payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [['630', 16, null], ['631', null, 16]],
  )
  assert.deepEqual(reversalRefusals(), [], 'and nothing is refused')
  assert.equal(state.order.allocationReversalAmount, 16, 'the relief is recorded for the refund to net off')
})

test('o3d-i0o6: NOTHING is credited when the A2 journal never posted (FAILED)', async () => {
  // A2 valued 10 units at £4 and stamped `postedUnitCostBase` inside the batch transaction. The
  // remote call is a DIFFERENT transaction and it failed — a locked period, an archived account, an
  // expired token. Allocated Inventory holds NOTHING for this order.
  //
  // MONEY: shrinking the row to 6 units orphans 4. On the old rule that is CR Allocated Inventory
  // £16 / DR Inventory £16 against a £0 debit — £16 taken out of an account that never received it,
  // and Inventory overstated by the same £16, permanently, with no refund able to notice.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'FAILED' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(
    queuedAccountingSyncs.map((sync) => sync.type),
    [],
    'no journal at all — a credit against a debit that never posted moves money that was never there',
  )
  const refused = reversalRefusals()
  assert.equal(refused.length, 1, 'and it is REPORTED, loudly, rather than dropped')
  assert.equal(refused[0].level, 'ERROR')
  assert.match(String(refused[0].description), /£16\.00/, 'the amount an operator would have to post by hand')
  assert.match(String(refused[0].description), /is FAILED, not SYNCED/)
  assert.equal(state.order.allocationReversalAmount ?? null, null, 'and NO relief is claimed for a journal nobody raised')
})

test('o3d-i0o6: NOTHING is credited when the A2 journal is still PENDING', async () => {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'PENDING' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /is PENDING, not SYNCED/)
})

test('o3d-i0o6: NOTHING is credited when the A2 journal was CANCELLED', async () => {
  // o3d-o97 r5: CANCELLED is an abandonment written by a sweep or an operator who cannot see whether
  // the call had already landed. It is not proof the debit posted, and it is not proof it did not —
  // so a reversal may not be raised on it either way, and a human decides.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'CANCELLED' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /is CANCELLED, not SYNCED/)
})

test('o3d-i0o6: NOTHING is credited on a connector that never held the debit', async () => {
  // A2 debited Allocated Inventory on XERO. The connector has since been switched to another connector, and
  // `queueAccountingSyncTx` raises on whatever is active NOW. The old rule would credit the other connector
  // £16 for a debit that is sitting in Xero — TWO errors in one journal: £16 moved in books that
  // never held it, and the Xero £16 left standing for ever.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED', connector: 'xero' })
  resetAccountingQueue()
  activeAccountingConnector = { id: 'retired-ledger' }

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /A2 debited Allocated Inventory on xero, but this reversal would be raised on retired-ledger/)
})

test('o3d-i0o6: NOTHING is credited against an account A2 never debited', async () => {
  // The Allocated Inventory setting was re-mapped from 632 to 631 after A2 ran. The credit would land
  // on 631; the debit is on 632.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED', accountCode: '632' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /A2 debited account 632, but Allocated Inventory is configured as 631 today/)
})

test('o3d-i0o6: NOTHING is credited when retention has swept the A2 journal', async () => {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: null })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /no longer on record \(retention\)/)
})

test('o3d-i0o6: NOTHING is credited when the settled journal debited that account nothing', async () => {
  // SYNCED says the ROW settled, never what it credited. A journal whose own lines put nothing into
  // Allocated Inventory cannot be what put £40 there.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED', journalDebit: 0 })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /its lines debit nothing to Allocated Inventory/)
})

test('o3d-i0o6: NOTHING is credited when the order claims a bigger share than its batch carried', async () => {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED', journalDebit: 25 })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /a share cannot exceed its batch/)
})

test('o3d-i0o6: NOTHING is credited when the ledger this credit would land in is unknown', async () => {
  // An OPTIONAL connector reads as the permissive answer when absent. It is not optional here: a
  // caller that cannot say which books it is about to post into has not established the fact.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  resetAccountingQueue()
  activeAccountingConnector = null

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /cannot be established/)
})

// ---------------------------------------------------------------------------------------------
// o3d-i0o6 r2 — AND THE LEDGER CANNOT MOVE BETWEEN THE PROOF AND THE ENQUEUE.
//
// The proof above establishes "A2's debit posted on THIS connector". r1 then handed the credit to
// `queueAccountingSyncTx`, which resolved the active connector AGAIN, for itself, from a setting
// nothing had locked. Two reads, no serialisation: the proof could pass for one ledger and the
// credit be written for another — and the post-enqueue check asked for the row by token alone, so
// it found the foreign row, answered "queued", and the caller recorded those pounds as relief
// against the refund's open balance. The reversal is now PINNED to the connector the verdict names.
// ---------------------------------------------------------------------------------------------

test('o3d-i0o6 r7: a connector that switches after the proof queues NOTHING — and claims no relief', async () => {
  // r2 WROTE THIS TEST THE OTHER WAY ROUND, and r7 (Codex round 6, HIGH 1) reverses its assertion.
  //
  // r2's finding was real and is unchanged: an UNPINNED enqueue here writes a credit on the other connector
  // against a Xero debit — money out of an account that never held it. The pin fixed that. What r2
  // then asserted was that the pinned row IS WRITTEN, to Xero, and that £16 of relief is recorded
  // against it. Both halves are the defect r7 closes:
  //
  //   `xero_sync_enabled` is a different setting from `plugin_xero_enabled`, and a switch moves only
  //   the second. So the pinned enqueue passed its own gate and wrote a PENDING Xero row, while
  //   `app/api/cron/accounting-sync` had already taken the other connector's branch and returned. Nothing
  //   SCHEDULED drains it. `assertAllocationReversalQueued` then asked the database for the row —
  //   the right question — found it, and the caller added £16 to `allocationReversalAmount`, which
  //   is what a later refund nets its open Allocated Inventory balance against. Unposted pounds read
  //   as relief; every later refund under-credits Allocated Inventory by that much.
  //
  // The pin still does the job r2 gave it — it is what stops the credit landing on the other connector — but
  // it may not also license a write to a ledger nothing scheduled is servicing. See
  // `pinnedLedgerIsServiced` in lib/accounting.ts for why this refuses rather than queueing and
  // declining to count it (the manual Sync button can still drain such a row, so not counting it
  // would create the symmetric double-credit).
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  resetAccountingQueue()
  // The setting moves to another connector the instant the proof has read it — the window nothing closes.
  activeConnectorSwitchesAfterNextReadTo = { id: 'retired-ledger' }

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1, 'the enqueue was attempted, pinned to the proved ledger')
  assert.equal(queuedAccountingSyncs[0].connector, 'xero', 'and to xero — never to whichever connector is active now')
  assert.deepEqual(
    accountingSyncRows,
    [],
    'but NOTHING was written: xero is no longer the active connector, so no scheduled drain services '
    + 'the queue this row would sit in',
  )
  assert.equal(
    state.order.allocationReversalAmount ?? 0,
    0,
    'and no relief is claimed. £16 recorded here against an unposted row is £16 a later refund nets '
    + 'off its open Allocated Inventory balance and never credits back',
  )
  const dropped = activityLogWrites.filter((row) => row.action === 'allocation_reversal_unqueued')
  assert.equal(dropped.length, 1, 'the amount is reported for a human to post by hand instead')
  assert.match(String(dropped[0].description), /£16\.00/)
})

test('o3d-i0o6 r7: THE CONTROL — no switch, and the reversal is queued and its relief recorded', async () => {
  // The guard must be a narrowing, not a blanket refusal: the same order, the same proof, with the
  // connector left where it was, still raises the credit on xero and still records the £16 of relief.
  // Without this the test above would pass for a fix that simply stopped raising reversals.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(accountingSyncRows.length, 1, 'the reversal IS raised when the proved ledger is still the active one')
  assert.equal(accountingSyncRows[0].connector, 'xero')
  assert.equal(state.order.allocationReversalAmount, 16, 'and the relief recorded matches the row that was written')
  assert.deepEqual(
    activityLogWrites.filter((row) => row.action === 'allocation_reversal_unqueued'),
    [],
    'and nothing is reported as un-queued',
  )
})

test('o3d-i0o6 r2: a switch AWAY from the proved ledger queues nothing and claims NO relief', async () => {
  // The switch that took xero out of service altogether. There is now no connector that both posts
  // this type and holds the debit, so the only honest outcome is to raise nothing and report it —
  // never to credit the ledger that happens to be switched on.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  resetAccountingQueue()
  activeConnectorSwitchesAfterNextReadTo = { id: 'retired-ledger' }
  accountingConnectorsThatPost = new Set(['retired-ledger'])

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1, 'the enqueue was attempted')
  assert.deepEqual(accountingSyncRows, [], 'and wrote nothing — the pinned ledger does not post this type')
  assert.equal(
    state.order.allocationReversalAmount ?? 0,
    0,
    'so NO relief is claimed. Unpinned, £16 lands in retired-ledger and is recorded as relief against a '
    + 'xero debit — which then shrinks the refund\'s open balance and strands the real £16 for ever',
  )
  const dropped = activityLogWrites.filter((row) => row.action === 'allocation_reversal_unqueued')
  assert.equal(dropped.length, 1, 'and the amount is reported for a human to post by hand')
  assert.match(String(dropped[0].description), /£16\.00/)
})

test('o3d-i0o6: repeated shrinks together cannot credit more than A2 debited', async () => {
  // £40 debited; £30 of it already credited back by an earlier orphaning. Only £10 is open, and this
  // shrink's own snapshot arithmetic says £16. Uncapped, the two reversals credit £46 against a £40
  // debit — £6 of an account that never held it.
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  state.order.allocationReversalAmount = 30
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.equal(queuedAccountingSyncs.length, 1)
  assert.deepEqual(
    queuedAccountingSyncs[0].payload.lines?.map((line) => [line.accountCode, line.debit ?? null, line.credit ?? null]),
    [['630', 10, null], ['631', null, 10]],
    'capped at the £10 still open, not the £16 the snapshot alone would have credited',
  )
  assert.equal(state.order.allocationReversalAmount, 40, 'and the running total lands exactly on what A2 debited')
})

test('o3d-i0o6: a shrink on a fully-reversed order credits nothing at all', async () => {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'SYNCED' })
  state.order.allocationReversalAmount = 40
  resetAccountingQueue()

  await allocateSalesOrder(createClient(state), { orderId: 'order-1' })

  assert.deepEqual(queuedAccountingSyncs.map((sync) => sync.type), [])
  assert.match(String(reversalRefusals()[0]?.description), /already been credited back/)
  assert.equal(state.order.allocationReversalAmount, 40, 'the running total does not move')
})

// ---------------------------------------------------------------------------------------------
// A SHADOWED REVERSAL IS NOT RELIEF. Under the producer-side hold the enqueue writes a CANCELLED / HELD_SHADOW row carrying the
// reversal token and answers "not queued". The verification used to find that row and say "queued", so the order recorded
// `allocationReversalAmount` for a credit nobody will send; a later refund treated it as relief and left a real Allocated
// Inventory balance unreversed with no record at all.
// ---------------------------------------------------------------------------------------------

test('a SHADOWED reversal records NO relief and IS reported with its amount; the same reallocation under a live queue records the relief', async () => {
  // THE FINDING
  const shadowed = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue('shadowed')
  await releaseOrderAllocationsForDeallocationInTx(createClient(shadowed) as never, 'order-1')
  assert.equal(accountingSyncRows.length, 1, 'PRECONDITION: the hold DID write a row carrying the token, so existence alone would have said "queued"')
  assert.equal(accountingSyncRows[0].settlementBasis, 'HELD_SHADOW')
  assert.equal(shadowed.order.allocationReversalAmount ?? null, null, 'no relief is claimed for a credit that will never be sent')
  const reported = activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_unqueued') as Array<{ level: string; description: string; metadata: Record<string, unknown> }>
  assert.equal(reported.length, 1, 'the unreversed amount is recorded for a human, as the non-queued path always did')
  assert.equal(reported[0].level, 'ERROR')
  assert.match(reported[0].description, /Allocation reversal of £40\.00 on order order-1 was NOT queued/)
  assert.match(reported[0].description, /SHADOW/)
  assert.equal(reported[0].metadata.rowSettlementBasis, 'HELD_SHADOW')

  // THE SAME REALLOCATION ONCE THE POSTING GOES LIVE: the balance is reversed and recorded correctly
  const live = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue()
  await releaseOrderAllocationsForDeallocationInTx(createClient(live) as never, 'order-1')
  assert.equal(Number(live.order.allocationReversalAmount), 40, 'a LIVE reversal records its relief')
  assert.deepEqual(activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_unqueued'), [])
})

test('an OPERATOR-ASSERTED row (the work slot occupied on a typed id) is not relief either', async () => {
  const state = deallocatedState(POSTED_TEN_AT_FOUR)
  resetAccountingQueue('asserted-only')
  await releaseOrderAllocationsForDeallocationInTx(createClient(state) as never, 'order-1')
  assert.equal(accountingSyncRows.length, 1, 'PRECONDITION: a row carrying the token exists')
  assert.equal(state.order.allocationReversalAmount ?? null, null)
  assert.equal(activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_unqueued').length, 1)
})

// ---------------------------------------------------------------------------------------------
// PARALLEL RUN: THE A2 DEBIT WAS A SHADOW (the incumbent accounting system owns it). The proof refuses (nothing is credited) and the
// refusal must not tell the operator to post the reversal by hand: the reversal is the incumbent's too, and IMS records it as a shadow.
// A shadow counts as held only with the durable shadow record that names the A2 journal.
// ---------------------------------------------------------------------------------------------

type ShadowRecordWorld = { a2JournalRecorded: boolean; unreadable?: boolean }

/** A client whose `outbound_shadow_writes` reads answer from the scenario: the A2 journal's record, and a reversal record once the double's enqueue shadowed one. */
function withShadowRecords(client: AllocationServiceClient, world: ShadowRecordWorld): AllocationServiceClient {
  const inner = (client as unknown as { $queryRaw: (...args: unknown[]) => Promise<unknown> }).$queryRaw
  ;(client as unknown as { $queryRaw: unknown }).$queryRaw = async (...args: unknown[]) => {
    const first = args[0] as { sql?: unknown; strings?: string[] } | string[] | undefined
    const text = first && typeof first === 'object' && !Array.isArray(first) && 'sql' in first ? String(first.sql) : Array.isArray(first) ? first.join(' ') : String(first)
    if (text.includes('outbound_shadow_writes')) {
      if (world.unreadable) throw new Error('cannot read')
      if (text.includes('accounting_sync_log_id')) return world.a2JournalRecorded ? [{ id: 'shadow-a2' }] : []
      return accountingSyncRows.some((row) => row.settlementBasis === 'HELD_SHADOW' && row.type === 'ALLOCATION_REVERSAL')
        ? [{ id: 'shadow-rev', operation: 'inventory.journals', subject_type: 'SalesOrder', subject_id: 'order-1', occurrences: 1 }]
        : []
    }
    return inner(...args)
  }
  return client
}

async function withHold<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  try { return await fn() } finally {
    if (saved === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = saved
  }
}

function shadowedA2State(): ReturnType<typeof baseState> {
  const state = withA2Journal(shrunkState({ lineQty: 6, record: POSTED_TEN_AT_FOUR }), { status: 'CANCELLED' })
  ;(state.accountingSyncLogs?.[0] as Record<string, unknown>).settlementBasis = 'HELD_SHADOW'
  return state
}

test('a shadowed A2 journal with its durable record: the reversal is recorded as a SHADOW, no hand-post is advised, no relief and no live credit', async () => {
  const state = shadowedA2State()
  resetAccountingQueue('shadowed')
  const world: ShadowRecordWorld = { a2JournalRecorded: true }
  await withHold(() => allocateSalesOrder(withShadowRecords(createClient(state), world), { orderId: 'order-1' }))

  assert.equal(accountingSyncRows.length, 1, 'the reversal went through the enqueue, where the hold records it as a shadow')
  assert.equal(accountingSyncRows[0].settlementBasis, 'HELD_SHADOW')
  assert.equal(accountingSyncRows.filter((row) => row.status === 'PENDING').length, 0, 'nothing is queued live')
  assert.equal(state.order.allocationReversalAmount ?? null, null, 'IMS reversed nothing, so it records no relief')
  assert.deepEqual(reversalRefusals(), [], 'no "post it by hand" refusal')
  const shadowed = activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_shadowed') as Array<{ description: string }>
  assert.equal(shadowed.length, 1)
  assert.match(shadowed[0].description, /incumbent accounting system owns that debit/)
  assert.doesNotMatch(shadowed[0].description, /Post (CR|DR)/)
})

test('a shadowed A2 journal WITHOUT a durable record, or one that cannot be read, keeps the ordinary refusal and records no shadow', async () => {
  for (const world of [{ a2JournalRecorded: false }, { a2JournalRecorded: true, unreadable: true }] as ShadowRecordWorld[]) {
    const state = shadowedA2State()
    resetAccountingQueue('shadowed')
    await withHold(() => allocateSalesOrder(withShadowRecords(createClient(state), world), { orderId: 'order-1' }))
    assert.deepEqual(accountingSyncRows, [], 'no shadow of the reversal without the durable record of the A2 journal')
    assert.equal(reversalRefusals().length, 1, JSON.stringify(world))
    assert.equal(activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_shadowed').length, 0)
  }
})

test('control: with the hold not enforced the reversal is not recorded as a shadow even for a shadowed A2 journal, and the refusal says the incumbent owns the debit', async () => {
  const state = shadowedA2State()
  resetAccountingQueue()
  await allocateSalesOrder(withShadowRecords(createClient(state), { a2JournalRecorded: true }), { orderId: 'order-1' })
  assert.deepEqual(queuedAccountingSyncs, [], 'nothing is raised: the A2 debit is not proved to be IMS\'s')
  const refused = reversalRefusals()
  assert.equal(refused.length, 1)
  assert.match(String(refused[0].description), /incumbent accounting system owns that debit and the reversal of it/)
  assert.doesNotMatch(String(refused[0].description), /by hand if the debit is real/)
})

test('if the enqueue QUEUES the shadowed-debit reversal live (the hold moved between the verdict and the enqueue) the change is rolled back, not committed', async () => {
  const state = shadowedA2State()
  resetAccountingQueue('writes')
  await assert.rejects(
    () => withHold(() => allocateSalesOrder(withShadowRecords(createClient(state), { a2JournalRecorded: true }), { orderId: 'order-1' })),
    /queued LIVE/,
  )
})

test('a queued answer that WROTE NOTHING (handled-by-hand) does not throw: it is not recorded and falls through to the refusal', async () => {
  const state = shadowedA2State()
  resetAccountingQueue('shadowed')
  const original = accountingEnqueueOutcome
  accountingEnqueueOutcome = 'handled-by-hand' as never
  void original
  await withHold(() => allocateSalesOrder(withShadowRecords(createClient(state), { a2JournalRecorded: true }), { orderId: 'order-1' }))
  assert.equal(activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_shadowed').length, 0)
  assert.equal(reversalRefusals().length, 1)
})

test('the CLOSING sweep of a shadowed A2 debit records the amount swept, not the rounded-to-nothing amount of the units', async () => {
  // Ten units worth £0.004 in all leave a £0.01 debit: by themselves they post nothing, so the closing sweep takes the penny still open.
  const state = withA2Journal(shrunkState({ lineQty: 0, record: [{ costLayerId: 'layer-1', qty: '10.000000', unitCostBase: '0.000400', postedUnitCostBase: '0.000400' }] }), { status: 'CANCELLED' })
  ;(state.accountingSyncLogs?.[0] as Record<string, unknown>).settlementBasis = 'HELD_SHADOW'
  state.order.allocationBatchAmount = 0.01
  resetAccountingQueue('shadowed')

  await withHold(() => allocateSalesOrder(withShadowRecords(createClient(state), { a2JournalRecorded: true }), { orderId: 'order-1' }))

  assert.equal(accountingSyncRows.length, 1, 'the sweep recorded a shadow')
  const lines = (accountingSyncRows[0].payload as { lines: Array<{ debit?: number; credit?: number }> }).lines
  assert.deepEqual(lines.map((line) => line.debit ?? line.credit), [0.01, 0.01])
  const shadowed = activityLogWrites.filter((row) => (row as { action: string }).action === 'allocation_reversal_shadowed') as Array<{ description: string }>
  assert.match(shadowed[0]?.description ?? '', /£0\.01 Allocated Inventory reversal was recorded as a SHADOW/)
})
