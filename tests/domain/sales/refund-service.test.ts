import { WAITING_REFUND_JOURNAL_UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import assert from 'node:assert/strict'
import { numberingFake } from '../../helpers/numbering-fake.ts'
import { shadowEvidenceFake, type FakeShadowRecord } from '../../helpers/shadow-evidence-fake'
import test from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import {
  applyPostedShipmentUnitCosts,
  applyReturnInboundStockTx,
  buildChargebackRefundLines,
  createSalesOrderRefund,
  postedShipmentUnitCostKey,
  recordRefundCogsReversalFromSync,
  recordRefundTransitFromSync,
  returnExpectationTransitLinkFromSyncs,
  resolveRefundCogsReversalBase,
  retrySalesOrderRefundAccounting,
  type RefundAccountingSyncRequest,
  type RefundServiceClient,
} from '@/lib/domain/sales/refund-service'
import {
  REVERSAL_STAGING_NOT_STAGED,
  REVERSAL_STAGING_STAGED,
  reversalRecordVerdict,
} from '@/lib/domain/sales/refund-reversal-record'
import type { AccountingSettings } from '@/lib/accounting'
import { refundSafeguards } from '@/lib/domain/sales/refund-target-balances'
import { buildRefundRequest } from '@/lib/domain/sales/sales-order-money-view'
import { adapterUniqueViolation } from '@/tests/helpers/prisma-unique-error'
import { takeShipmentAccountedEntries } from '@/lib/connectors/xero/daily-sync'
import { toDecimal } from '@/lib/domain/math/decimal'
// o3d-i0o6 r2: the DECLARED allocation rewrite, imported so the cleared-stamp state below is
// PRODUCED by the code that produces it in production rather than written onto a fixture by hand.
// A hand-written row would prove the refund handles a shape; driving the rewrite proves the shape
// is one an ordinary allocation edit actually leaves behind.
import { resetAllocationAccountingIfStaged } from '@/lib/domain/sales/allocation-service'
import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
/**
 * A LEDGER THIS BUILD NO LONGER SERVICES.
 *
 * Three cases below are about a refund raised while the books are on one ledger against a debit that
 * stands in ANOTHER — the cross-ledger refusals of o3d-o97 r3/r4 and the pin-never-crosses rule. With
 * one registered connector they drive a retired id, because that is not a hypothetical state:
 * `AccountingSyncLog.connector` is a plain String column, so "a debit standing in a ledger this build
 * cannot post to" is exactly what an operator can meet. Weaker subject than two live ledgers.
 */
const OTHER_LEDGER = 'retired-ledger' as unknown as AccountingConnectorId


type Order = {
  id: string
  externalOrderNumber: string | null
  orderNumber: string | null
  status: string
  refundStatus?: string
  fxRateToBase: number
  totalBase: number
  taxBase?: number
  taxRatePercent?: number
  /** Whether the order's amounts (its discount) include VAT. */
  pricesIncludeVat?: boolean
  taxRateName?: string | null
  // o3d-w00 (Codex r3 #2): the shipping charge is a refund TARGET with its own remaining balance,
  // enforced under the order lock, so the locked read of the order carries it.
  shippingForeign?: number
  /**
   * o3d-w00 (Codex r7 #1/#2): the order's own money snapshot, in the currency it was taxed in — what
   * the posted-VAT fence checks the credit note against. `currency` fixes the minor unit the check's
   * tolerance is measured in; `taxForeign` is the order's TOTAL VAT, from which shipping's is the
   * residue; `discountAmount` + `shoppingConnectors` say whether that residue is separable.
   */
  currency?: string
  taxForeign?: number
  /** The order's gross total in its own currency; defaults to totalBase. */
  totalForeign?: number
  discountAmount?: number
  shoppingConnectors?: string[]
  revenueDeferredDate: Date | null
  unearnedRevenueAmount: number | null
  inventoryAllocatedDate: Date | null
  allocationBatchAmount: number | null
  // o3d-0qoo: the exact AccountingSyncLog.referenceId each stamp was staged into. Optional
  // here only so the many fixtures that never stage a batch stay unchanged; the un-stage
  // path must null them alongside the stamps they pair with.
  revenueDeferredBatchRef?: string | null
  inventoryAllocatedBatchRef?: string | null
  // o3d-o97 r3: what A2 recorded ABOUT the journal that carried the amount — its DB-minted sync
  // log id, the ledger it was raised on, and the account it debited. Optional so every pre-r3
  // fixture keeps the legacy amount-implies-posting inference unchanged.
  allocationBatchSyncLogId?: string | null
  allocationBatchConnector?: string | null
  allocationBatchAccountCode?: string | null
  /**
   * o3d-i0o6 r3: the PASS HISTORY behind `allocationBatchAmount`, which is cumulative across A2
   * passes while the three columns above describe the latest one. Left unset, `a2PassHistory` below
   * derives the single-pass history the fixture is describing; set it explicitly (including to
   * `null`) for the multi-pass and no-history cases.
   */
  allocationBatchPasses?: unknown
  // o3d-0i5y r12 / o3d-xlk7: the running total of pounds ALLOCATION_REVERSAL journals have already
  // credited back out of Allocated Inventory for this order — units orphaned off it, which neither
  // Group B nor a refund will ever describe. Optional, because it is null on every order until one
  // is raised.
  allocationReversalAmount?: number | null
}

/**
 * o3d-i0o6 r3 — THE PASS HISTORY A FIXTURE IS DESCRIBING WHEN IT DOES NOT DESCRIBE ONE.
 *
 * Production reads `SalesOrder.allocationBatchPasses` — one entry per Group A2 pass — because
 * `allocationBatchAmount` accumulates across passes while the three attribution columns beside it
 * are replaced by the latest. Almost every fixture in this file describes an order A2 staged ONCE,
 * and spelling the one-entry list out at each of them would say the same thing thirty times.
 *
 * So it is derived, and ONLY where the fixture names a journal: an order with an amount and no
 * journal id is the pre-attribution legacy row those fixtures exist to model, and synthesising a
 * pass for it would invent an attribution the row has never had. An explicit
 * `allocationBatchPasses` (including `null`) always wins, which is how the multi-pass cases below
 * say something this default cannot.
 */
function a2PassHistory(order: Order): unknown {
  if (order.allocationBatchPasses !== undefined) return order.allocationBatchPasses
  if (!order.allocationBatchSyncLogId) return null
  return [{
    amount: String(order.allocationBatchAmount ?? 0),
    syncLogId: order.allocationBatchSyncLogId,
    connector: order.allocationBatchConnector ?? null,
    accountCode: order.allocationBatchAccountCode ?? null,
    batchRef: order.inventoryAllocatedBatchRef ?? null,
    at: null,
  }]
}

type LineTaxRate = { accountingTaxType: string | null; reverseCharge: boolean | null }
type SalesLine = {
  id: string
  orderId: string
  productId: string | null
  description: string
  qty: number
  totalBase: number
  /** The line's NET total in the order's currency — what it has to refund against (Codex r3 #2). */
  totalForeign?: number
  /**
   * The VAT this line actually bore, in the order's currency (Codex r7 #1). Defaults to 0 in the
   * projection below — which is a REAL zero, not a missing read: SalesOrderLine.taxForeign is
   * non-nullable with a 0 default, so a line the fixture says nothing about is a line that bore no VAT.
   */
  taxForeign?: number
  taxRate?: LineTaxRate | null
  /**
   * o3d-kouj: the line's PINNED fulfilment recipe. The refund's component factors — how many
   * component units one refunded kit unit reverses — now come from here, and the state double
   * passes the sales-line rows through verbatim, so setting it is all a fixture has to do.
   */
  fulfillmentRequirements?: unknown
}

// o3d-5od: the REAL @prisma/adapter-pg shape (no meta.target, quoted columns).
function uniqueStockMovementError() {
  return adapterUniqueViolation(['idempotencyKey'], {
    modelName: 'StockMovement',
    constraintName: 'stock_movements_idempotencyKey_key',
  })
}

function uniqueStockLevelError() {
  return adapterUniqueViolation(['productId', 'warehouseId'], {
    modelName: 'StockLevel',
    constraintName: 'stock_levels_productId_warehouseId_key',
  })
}

type Refund = {
  id: string
  orderId: string
  creditNoteNumber: string | null
  externalRefundId: number | null
  reason: string | null
  returnReasonId?: string | null
  totalForeign: number
  totalBase: number
  returnWarehouseId: string | null
  returnInTransit?: boolean
  chargeback?: boolean
  reversalStaged?: boolean
  accountingRetryRequired?: boolean
  accountingWarning?: string | null
  // o3d-o97 r3: the CR Allocated Inventory this refund's own reversal raised, and the refusal note
  // when it could not account for the order's A2 debit.
  allocatedReliefAmount?: number | null
  /** The unearned this refund's own reversal debited, recorded durably (its sync row is deleted by retention). */
  unearnedReversedAmount?: number | null
  returnShipmentQty?: unknown
  returnCostSplit?: unknown
  allocationBasisUnresolved?: string | null
  unearnedReversalParkedAmount?: number | null
  accountingRetrySyncs?: unknown
  // o3d-2sm1 (Codex r1): the witness. ABSENT on a fixture means what a NULL column means — the row
  // was written before the column existed, and nothing can say what happened to it.
  reversalStagingState?: string | null
  totalsBasis?: string | null
  source?: string | null
}

type RefundLine = {
  id: string
  refundId: string
  salesOrderLineId?: string | null
  productId: string | null
  description: string
  qty: number
  unitPriceForeign: number
  unitPriceBase: number
  totalForeign: number
  totalBase: number
  costLayerSnapshot?: unknown
  accountingTaxType?: string | null
  reverseCharge?: boolean | null
  lineKind?: string | null
}

type State = {
  /** Durable shadow records (outbound_shadow_writes) the fake `$queryRaw` answers from. Default none. */
  shadowRecords?: FakeShadowRecord[]
  orders: Order[]
  lines: SalesLine[]
  refunds: Refund[]
  refundLines: RefundLine[]
  /** o3d-hqvrp.395: payment removal records (PaymentRemovalReconciliation), so the removal credit note's claim and conflict guard are testable. Default none. */
  paymentRemovals?: Array<{ id: string; orderId: string; kind: string; refundId: string | null; ledgerAction?: string; amountForeign?: string; createdAt?: Date }>
  // o3d-ee9: actionable WooCommerce refund parks, so createSalesOrderRefund's under-lock park check is testable.
  shoppingSyncLogs?: Array<{ id: string; connector: string; direction: string; entityType: string; entityId: string | null; externalId: string; status: string }>

  shipments: Array<{
    id: string
    orderId: string
    status: string
    shipmentJournalDate: Date | null
    revenueRecognizedAmount: number | null
    cogsBatchAmount: number | null
    // o3d-o97 r3: the CR Allocated Inventory Group B raised for this shipment, recorded by Group B
    // itself. Absent = journaled before the column existed, which falls back to the CogsEntry
    // derivation (and refuses when retention has swept it).
    allocatedReliefAmount?: number | null
    // o3d-o97 r4: and the journal that raised it. Absent = Group B raised no CR Allocated line at
    // all; present = resolvable to that row's STATUS, so a queued or cancelled relief is not read
    // as pounds the contra has already received.
    allocatedReliefSyncLogId?: string | null
    allocatedReliefConnector?: string | null
    allocatedReliefAccountCode?: string | null
    lines: Array<{ id: string; lineId: string; productId?: string; qty: number; costLayerSnapshot: unknown }>
  }>
  // o3d-o97 r3: `allocationBatchAmount` is the pounds A2 debited for THIS row — the posted basis a
  // partial refund reverses at, immune to the revaluation that rewrites costLayerSnapshot.
  allocations: Array<{ id: string; orderId: string; lineId: string; productId: string; warehouseId: string; qty: number; costLayerSnapshot: unknown; allocationBatchAmount?: number | null }>
  costLayers: Array<{ id: string; productId: string; poLineId: string | null; receivedQty: number; unitCostBase: number }>
  movements: Array<{
    id?: string
    productId: string
    qty: number
    referenceType: string
    referenceId: string
    toWarehouseId?: string | null
    idempotencyKey?: string | null
  }>
  cogsEntries: Array<{
    movementId: string
    costLayerId: string
    qty: number
    unitCostBase: number
    createdAt: Date
  }>
  stockLevels: Array<{ productId: string; warehouseId: string; quantity: number; reservedQty: number }>
  // scjz.20: kit product graph so loadFulfillmentProductGraph can expand KIT lines to
  // components. Keyed by productId; absent ids default to SIMPLE with no components.
  productGraph?: Record<string, {
    type: string
    productComponents: Array<{ componentId: string; qty: number; component: { sku: string; type: string; oversellAllowed: boolean } }>
  }>
  activityLogs: unknown[]
  cogsSubledgerMovements: unknown[]
  /** Return expectations (goods in transit) the refund service created. Absent until one is. */
  returnExpectations?: Array<{
    id: string
    refundId: string
    orderId: string
    reference: string
    expectedWarehouseId: string | null
    transitJournalKey: string | null
    transitDebitBase: string | null
    valuedAt: Date | null
    lines: Array<{ id: string; refundLineId: string; productId: string; sku: string; qty: string; qtyReceived: string; qtyWrittenOff: string; costSnapshot: unknown; transitValueBase: string }>
  }>
  /** Fault injection: make the named return-expectation write throw. */
  failExpectationWrite?: 'create' | 'settle-line'
  // o3d-o97 r2: the reversal journals ALREADY POSTED (or queued) against this order and its prior
  // refunds. This used to be a hardcoded `[]` in the client below — which asserted "no reversal has
  // ever posted" as a fixture invariant, so no test could observe a posted reversal being READ, and
  // the prior-reversal guards (unearned double-count, and now the Allocated Inventory contra) were
  // structurally unobservable. Backed by state now; tests that post nothing simply leave it empty.
  /** Owner decision C: sync-row ids an operator has confirmed in the ledger (AccountingJournalConfirmation). */
  journalConfirmations?: string[]
  accountingSyncLogs?: Array<{
    id?: string
    connector: string
    type: string
    referenceType: string
    referenceId: string
    status: string
    payload: unknown
    // o3d-3la07: the ledger-standing columns. OMITTED means the connector's own writeback (NULL), so the
    // many fixtures that name none keep meaning a connector-confirmed row; the 1b tests name them.
    externalTransactionId?: string | null
    settlementBasis?: string | null
    abandonedBeforeRemoteCall?: boolean | null
    // o3d-oyur: the per-account summary compaction keeps when it drops `payload`. OMITTED means NULL (a legacy compacted row has none).
    payloadAccountNets?: unknown
  }>
  // HELD sales invoices (the importer parks the built invoice in shoppingSyncLog while WooCommerce has not numbered it); `stamped` is the coupon-discount shape stamp on the parked payload.
  heldInvoices?: Array<{ entityId: string; stamped: boolean }>
  settings: Record<string, string>
  // `rate` and `usedFor` are how a tax code is PRICED (o3d-w00 Codex r4 #2). Optional only because the
  // many fixtures that never fence an identity never read them — the double below REFUSES to answer a
  // pricing query from a row that does not carry a rate, rather than silently pricing it at 0%.
  taxRates?: Array<{ name: string; accountingTaxType: string | null; active?: boolean; rate?: number; usedFor?: string }>
  // o3d-w00 (Codex r10 #3): the org's base currency, which is what decides whether a credit-note line
  // is posted for its BASE column or its foreign one — and therefore what "the net this refund posts"
  // means to the fence. Defaults to GBP, the same fallback production uses when there is no row.
  baseCurrency?: string
  executeRawCalls: number
  nextRefundId: number
  nextRefundLineId: number
  nextCostLayerId: number
  failStockLevelUnique?: boolean
  wrapTransactionErrors?: boolean
}

function cloneTestStateValue<T>(value: T): T {
  if (value instanceof Prisma.Decimal) return new Prisma.Decimal(value) as T
  if (value instanceof Date) return new Date(value.getTime()) as T
  if (Array.isArray(value)) return value.map((entry) => cloneTestStateValue(entry)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneTestStateValue(entry)]),
    ) as T
  }
  return value
}

function restoreTestState(state: State, snapshot: State) {
  for (const key of Object.keys(state) as Array<keyof State>) {
    delete state[key]
  }
  Object.assign(state, cloneTestStateValue(snapshot))
}

const accountingSettings: AccountingSettings = {
  // o3d-j625: the chart names its own connector, so a fixture has to say which one it is.
  connector: 'xero',
  syncEnabled: true,
  salesAccount: '4000',
  shippingAccount: '4010',
  discountAccount: '',
  cogsAccount: '5000',
  inventoryRevaluationAccount: '',
  inventoryAccount: '1200',
  allocatedInventoryAccount: '1210',
  unearnedRevenueAccount: '2100',
  transitAccount: '',
  accountsReceivableAccount: '',
  accountsPayableAccount: '',
  realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '',
  manufacturingOverheadAccount: '',
  euVatIossAccount: '',
  euVatDdpAccount: '',
  euFeeAccount: '',
  roundingDifferenceAccount: '',
  paymentAccountMap: '{}',
  invoiceUrlTemplate: '',
  billUrlTemplate: '',
  reverseChargeSalesTaxType: '',
  reverseChargePurchaseTaxType: '',
}

function baseState(overrides: Partial<State> = {}): State {
  const state: State = {
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      totalBase: 100,
    }],
    refunds: [],
    refundLines: [],
    shipments: [],
    allocations: [],
    costLayers: [],
    movements: [],
    cogsEntries: [],
    stockLevels: [],
    activityLogs: [],
    cogsSubledgerMovements: [],
    accountingSyncLogs: [],
    settings: {},
    taxRates: [],
    executeRawCalls: 0,
    nextRefundId: 1,
    nextRefundLineId: 1,
    nextCostLayerId: 1,
    ...overrides,
  }
  // Default seeded existing refunds to NET basis (the post-o3d-n8p norm); a test that exercises the
  // legacy/unknown-basis block pushes a refund with totalsBasis omitted AFTER baseState().
  state.refunds = state.refunds.map((refund) => ({ totalsBasis: 'NET' as const, ...refund }))
  return state
}

function createClient(state: State): RefundServiceClient {
  const numbering = numberingFake()
  // This in-memory Prisma mock is intentionally scoped to refund-service unit
  // tests. It models transaction rollback and the two shipment read shapes used
  // by refund creation: physical SHIPPED rows for restocking and journaled rows
  // for accounting reversal snapshots.
  const client = {
    $queryRaw: (query: unknown, ...rest: unknown[]) => numbering.isNumbering(query, ...rest) ? numbering.queryRaw(query, ...rest) : shadowEvidenceFake(state.shadowRecords ?? []).queryRaw(query),
    $executeRaw: async (query: unknown, ...rest: unknown[]) => {
      // The credit note counter's statements are the numbering module's own; only the refund service's locks are counted.
      if (numbering.isNumbering(query, ...rest)) return numbering.executeRaw(query, ...rest)
      state.executeRawCalls += 1
      return 0
    },
    shoppingSyncLog: {
      // o3d-ee9: the under-lock park queries in createSalesOrderRefund.
      // The coupon-discount shape reader's two HELD-invoice reads (a stamped hold parked for a missing invoice number): by recordKind, for one order.
      findMany: async ({ where }: { where: { entityId?: string } }) => (state.heldInvoices ?? []).filter((hold) => hold.entityId === where.entityId).map((hold) => ({ id: 'hold', payload: { reason: 'missing_wc_invoice_number', accountingPayload: { lines: [], ...(hold.stamped ? { _couponDiscountToAccount: true } : {}), discountAccountCode: '220' } } })),
      findFirst: async ({ where }: { where: { externalId?: string; entityId?: { not?: string } | string; status?: { in?: string[] }; payload?: { path?: string[] } } }) => {
        if (where.payload?.path?.[0] === 'accountingPayload') return (state.heldInvoices ?? []).find((hold) => hold.entityId === where.entityId && hold.stamped) ? { id: 'hold' } : null
        const notOrder = (where.entityId as { not?: string } | undefined)?.not
        const statuses = where.status?.in
        const match = (state.shoppingSyncLogs ?? []).find((log) =>
          log.connector === 'woocommerce' &&
          log.direction === 'FROM_CONNECTOR' &&
          log.entityType === 'SalesOrder' &&
          (where.externalId == null || log.externalId === where.externalId) &&
          // Prisma `not` excludes NULL too, so a "different order" match requires a non-null, non-`notOrder` id.
          (notOrder == null || (log.entityId != null && log.entityId !== notOrder)) &&
          (statuses == null || statuses.includes(log.status)))
        return match ? { entityId: match.entityId } : null
      },
      updateMany: async ({ where, data }: { where: { externalId?: string; entityId?: string; status?: { in?: string[] } }; data: { status?: string } }) => {
        const statuses = where.status?.in
        let count = 0
        for (const log of state.shoppingSyncLogs ?? []) {
          if (
            log.connector === 'woocommerce' && log.direction === 'FROM_CONNECTOR' && log.entityType === 'SalesOrder' &&
            (where.externalId == null || log.externalId === where.externalId) &&
            (where.entityId == null || log.entityId === where.entityId) &&
            (statuses == null || statuses.includes(log.status))
          ) {
            if (data.status != null) log.status = data.status
            count += 1
          }
        }
        return { count }
      },
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      const snapshot = cloneTestStateValue(state)
      try {
        return await callback(client)
      } catch (error) {
        restoreTestState(state, snapshot)
        if (state.wrapTransactionErrors) {
          throw new Error('Wrapped transaction error', { cause: error })
        }
        throw error
      }
    },
    // The manual-refund status gate counts the order's recorded payments; the fixture orders are SHIPPED, which the gate never refuses, so none is needed.
    payment: { count: async () => 0 },
    // o3d-iil0b: an in-transit refund first looks for an already-restocked returns-inbox arrival to adopt; these fixtures have none, so it adopts nothing.
    wmsReturnsInbox: { findMany: async () => [] },
    // No return case holds goods of these fixture orders.
    organisation: {
      findFirst: async () => ({ baseCurrency: state.baseCurrency ?? 'GBP' }),
    },
    taxRate: {
      findFirst: async ({ where }: { where: { name?: string; active?: boolean } }) => {
        const match = (state.taxRates ?? []).find((rate) =>
          rate.name === where.name && (where.active ? rate.active !== false : true))
        return match ? { accountingTaxType: match.accountingTaxType } : null
      },
      // o3d-w00 (Codex r4 #2): what each SALES tax code is worth, re-read under the order lock so the
      // posting identity can be fenced to the one the caller converted at. A row with no `rate` is a
      // fixture that has not said what it is worth, and answering 0% for it would let the fence "pass"
      // on a number nobody chose — so it throws instead.
      findMany: async ({ where }: { where?: { usedFor?: { not?: string } } }) => (state.taxRates ?? [])
        .filter((taxRate) => where?.usedFor?.not == null || (taxRate.usedFor ?? 'BOTH') !== where.usedFor.not)
        .map((taxRate) => {
          if (taxRate.rate == null) {
            throw new Error(`tax rate fixture ${taxRate.name} has no rate, so it cannot price ${taxRate.accountingTaxType}`)
          }
          return { accountingTaxType: taxRate.accountingTaxType, rate: taxRate.rate }
        }),
    },
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        const value = state.settings[where.key]
        return value == null ? null : { value }
      },
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: string }; update: { value: string } }) => {
        state.settings[where.key] = state.settings[where.key] == null ? create.value : update.value
      },
    },
    orderAllocation: {
      // o3d-67y: refund-release eligibility is residual reserved qty = allocated − shipped, under the lock.
      aggregate: async ({ where }: { where: { orderId: string } }) => ({
        _sum: { qty: state.allocations.filter((row) => row.orderId === where.orderId).reduce((sum, row) => sum + row.qty, 0) },
      }),
    },
    shipmentLine: {
      aggregate: async ({ where }: { where: { shipment: { orderId: string; status: string } } }) => ({
        _sum: {
          qty: state.shipments
            .filter((s) => s.orderId === where.shipment.orderId && s.status === where.shipment.status)
            .reduce((sum, s) => sum + s.lines.reduce((lineSum, line) => lineSum + line.qty, 0), 0),
        },
      }),
    },
    // ACC-H12: an order with no deferral stamp asks whether any of its shipments were costed straight out of Inventory; these have none.
    shipment: {
      count: async () => 0,
      // Staging's read of the dispatched shipments Group B has not journaled yet.
      findMany: async ({ where }: { where: { orderId: string } }) => state.shipments
        .filter((shipment) => shipment.orderId === where.orderId && shipment.status === 'SHIPPED' && !shipment.shipmentJournalDate)
        .map((shipment) => ({ warehouseId: null, cogsRelievedFromInventoryAt: null, ...shipment })),
    },
    // The refund of an order pushed to a warehouse records its operator task in this transaction; these orders have no warehouse link.
    wmsOrderPushLink: { findUnique: async () => null },
    integrationOutbox: {
      // o3d-67y: the durable reservation-release backstop is enqueued inside the refund tx when the order holds
      // allocations. These unit tests don't assert on the outbox, so this is a sink.
      create: async ({ data }: { data: Record<string, unknown> }) => data,
      findUnique: async () => null,
    },
    salesOrder: {
      findUnique: async ({ where, select }: { where: { id: string }; select: Record<string, unknown> }) => {
        const order = state.orders.find((row) => row.id === where.id)
        if (!order) return null
        // The removal credit note's free-shortfall read: only the recorded shortfall is selected.
        if (Object.keys(select).length === 1 && select.paymentRemovedForeign) return { paymentRemovedForeign: (order as { paymentRemovedForeign?: string }).paymentRemovedForeign ?? '25' }
        if (select.fxRateToBase) {
          return {
            ...order,
            // o3d-w00 (Codex r7): the columns the posted-VAT fence reads. Defaulted the way the schema
            // defaults them (currency GBP, taxForeign/discountAmount 0, no shopping link) so an existing
            // fixture keeps meaning what it meant — never left undefined, which would make the fence
            // read a missing column as a figure and quietly stop checking anything.
            currency: order.currency ?? 'GBP',
            taxForeign: order.taxForeign ?? 0,
            // Defaults to the base total, i.e. an fx-1 order — the fixtures that care set it.
            totalForeign: order.totalForeign ?? order.totalBase,
            discountAmount: order.discountAmount ?? 0,
            shoppingLinks: (order.shoppingConnectors ?? []).map((connector) => ({ connector })),
            lines: state.lines
              .filter((line) => line.orderId === order.id)
              .map((line) => ({
                id: line.id,
                productId: line.productId,
                description: line.description,
                qty: line.qty,
                // Defaults to the base total, i.e. an fx-1 order — the fixtures that care set it.
                totalForeign: line.totalForeign ?? line.totalBase,
                totalBase: line.totalBase,
                taxForeign: line.taxForeign ?? 0,
                taxRate: line.taxRate ?? null,
              })),
            shipments: state.shipments
              .filter((row) => row.orderId === order.id && row.status === 'SHIPPED')
              .map((row) => ({ id: row.id })),
          }
        }
        if (select.allocations || select.shipments || select.refunds) {
          const shipmentSelect = select.shipments as { where?: { shipmentJournalDate?: { not?: null }; status?: string } } | undefined
          const selectedShipments = state.shipments
            .filter((row) => row.orderId === order.id)
            .filter((row) => {
              if (shipmentSelect?.where?.shipmentJournalDate) return row.shipmentJournalDate != null
              if (shipmentSelect?.where?.status) return row.status === shipmentSelect.where.status
              return true
            })
          return {
            // o3d-o97 r4: THE ORDER'S OWN SELECTED SCALARS, honoured rather than dropped. This
            // branch used to return only the relation keys, so every scalar the caller selected
            // came back UNDEFINED — a double that silently answers "not recorded" to every
            // question about the order's A2 record, which is precisely the state the production
            // code treats as a pre-migration row. Built from the select so a field added to the
            // query and forgotten here reads as null (absent) rather than as whatever the fixture
            // happens to hold.
            ...Object.fromEntries(
              Object.entries(select)
                .filter(([, value]) => value === true)
                .map(([key]) => [key, (order as unknown as Record<string, unknown>)[key] ?? null]),
            ),
            allocations: state.allocations.filter((row) => row.orderId === order.id),
            lines: state.lines.filter((row) => row.orderId === order.id),
            shipments: selectedShipments.map((shipment) => ({
              ...shipment,
              lines: shipment.lines.map((line) => ({
                ...line,
                // KIT shipment lines carry the COMPONENT productId; fall back to the
                // sales line's product for SIMPLE fixtures that don't set it (scjz.20).
                productId: line.productId ?? state.lines.find((salesLine) => salesLine.id === line.lineId)?.productId,
              })),
            })),
            refunds: state.refunds
              .filter((refund) => refund.orderId === order.id)
              .filter((refund) => {
                const refundSelect = select.refunds as { where?: { id?: { not?: string } } } | undefined
                return refundSelect?.where?.id?.not == null || refund.id !== refundSelect.where.id.not
              })
              .map((refund) => ({
                id: refund.id,
                // The production select carries it (the return builder reads it); a double that drops it
                // makes every prior refund look like one that restocked nothing.
                returnWarehouseId: refund.returnWarehouseId,
                allocatedReliefAmount: refund.allocatedReliefAmount ?? null,
                // The remainder sweep's durable inputs. A selected column the fixture does not carry reads as NULL (absent).
                ...Object.fromEntries(
                  (['unearnedReversedAmount', 'reversalStagingState', 'returnShipmentQty', 'returnCostSplit', 'chargeback', 'externalRefundId'] as const)
                    .filter((column) => (select.refunds as { select?: Record<string, boolean> } | undefined)?.select?.[column])
                    .map((column) => [column, (refund as Record<string, unknown>)[column] ?? null]),
                ),
                // o3d-fj4m: HONOURS THE SELECT, like the A2 read below. A double that returned the flag whether
                // or not the production query asked for it would let `accountingRetryRequired: true` be deleted
                // from the select and fail nothing (an unselected column reads undefined, i.e. "settled").
                ...((select.refunds as { select?: { accountingRetryRequired?: boolean } } | undefined)?.select?.accountingRetryRequired
                  ? { accountingRetryRequired: refund.accountingRetryRequired ?? false }
                  : {}),
                lines: state.refundLines.filter((line) => line.refundId === refund.id),
            })),
          }
        }
        // o3d-i0o6 r6 — AND THIS BRANCH HONOURS THE SELECT TOO, for the same reason the one above
        // it does. It used to hand back the whole fixture row whatever was asked for, so "the query
        // selected the column" and "the query did not" were the same answer — and this is the branch
        // the A2 attribution read (`stagedA2`) lands on. Deleting `allocationBatchPasses: true` from
        // that select would make every refund's allocation credit silently withheld in production
        // (undefined -> no history -> `unattributed`) and fail nothing here.
        //
        // A selected scalar the fixture does not carry reads as NULL (absent), never as undefined,
        // which is the same rule the allocations branch above states.
        const projected = Object.fromEntries(
          Object.entries(select ?? {})
            .filter(([, value]) => value === true)
            .map(([key]) => [key, (order as unknown as Record<string, unknown>)[key] ?? null]),
        )
        const selectedNothing = Object.keys(projected).length === 0
        return {
          ...(selectedNothing ? order : projected),
          ...('allocationBatchPasses' in projected || selectedNothing
            ? { allocationBatchPasses: a2PassHistory(order) }
            : {}),
        }
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Order> }) => {
        const order = state.orders.find((row) => row.id === where.id)
        if (!order) throw new Error('Order not found')
        Object.assign(order, data)
        return order
      },
    },
    paymentRemovalReconciliation: {
      findMany: async ({ where }: { where: { orderId?: string; kind?: string; refundId?: { not: null }; ledgerAction?: string } }) =>
        (state.paymentRemovals ?? [])
          .filter((r) => (where.orderId === undefined || r.orderId === where.orderId) && (where.kind === undefined || r.kind === where.kind) && (where.refundId === undefined || r.refundId !== null) && (where.ledgerAction === undefined || r.ledgerAction === where.ledgerAction))
          .map((r) => ({ id: r.id, refundId: r.refundId, amountForeign: r.amountForeign ?? '25', createdAt: r.createdAt ?? new Date(0) })),
      findUnique: async ({ where }: { where: { id: string } }) => { const r = (state.paymentRemovals ?? []).find((row) => row.id === where.id); return r ? { amountForeign: '25', ...r } : null },
      updateMany: async ({ where, data }: { where: { id: string; refundId: null }; data: { refundId: string; ledgerAction: string } }) => {
        const row = (state.paymentRemovals ?? []).find((r) => r.id === where.id && r.refundId === where.refundId)
        if (!row) return { count: 0 }
        row.refundId = data.refundId
        row.ledgerAction = data.ledgerAction
        return { count: 1 }
      },
    },
    shoppingOrderLink: { count: async () => 0 },
    salesOrderRefund: {
      // The retry's failure write, fenced on the refund still requiring the retry.
      updateMany: async ({ where, data }: { where: { id: string; accountingRetryRequired: boolean }; data: Record<string, unknown> }) => {
        const rows = state.refunds.filter((row) => row.id === where.id && (row as Record<string, unknown>).accountingRetryRequired === where.accountingRetryRequired)
        for (const row of rows) Object.assign(row, data)
        return { count: rows.length }
      },
      // Filters on whatever keys the caller supplied. The refund service queries this three
      // ways: by {orderId, externalRefundId} (external replay), by {orderId, chargeback} and
      // by {orderId} alone (the o3d-6oyu.18 cross-path conflict guard).
      findFirst: async ({ where }: { where: { orderId?: string; externalRefundId?: number; chargeback?: boolean; creditNoteNumber?: string } }) => {
        // The numbering module's uniqueness probe: is this credit note number already on a refund?
        if (where.creditNoteNumber !== undefined) {
          const taken = state.refunds.find((row) => row.creditNoteNumber === where.creditNoteNumber)
          return taken ? { id: taken.id } : null
        }
        const refund = state.refunds.find((row) => (
          (where.orderId === undefined || row.orderId === where.orderId) &&
          (where.externalRefundId === undefined || row.externalRefundId === where.externalRefundId) &&
          (where.chargeback === undefined || (row.chargeback ?? false) === where.chargeback)
        ))
        if (!refund) return null
        return {
          ...refund,
          lines: state.refundLines.filter((line) => line.refundId === refund.id),
        }
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const refund = state.refunds.find((row) => row.id === where.id)
        if (!refund) return null
        const order = state.orders.find((row) => row.id === refund.orderId)
        if (!order) return null
        return {
          ...refund,
          // o3d-w00 (Codex r8 #4): the retry re-runs the creation fence, so it reads the order's own
          // money the same way the creation transaction does — its lines and its provenance included.
          order: {
            ...order,
            shoppingLinks: (order.shoppingConnectors ?? []).map((connector) => ({ connector })),
            lines: state.lines.filter((line) => line.orderId === order.id),
          },
          lines: state.refundLines.filter((line) => line.refundId === refund.id),
        }
      },
      findMany: async ({ where, select }: { where: { orderId?: string; creditNoteNumber?: { startsWith: string } }; select: Record<string, boolean> }) => {
        // o3d-hqvrp.395: the removal-credit-note guard lists the order's refunds by id.
        if (select.id && select.creditNoteNumber) {
          const ids = (where as { id?: { in: string[] } }).id?.in
          return state.refunds.filter((refund) => (where.orderId == null || refund.orderId === where.orderId) && (ids === undefined || ids.includes(refund.id))).map((refund) => ({ id: refund.id, creditNoteNumber: refund.creditNoteNumber }))
        }
        if (select.creditNoteNumber) {
          return state.refunds
            .filter((refund) => where.creditNoteNumber == null || refund.creditNoteNumber?.startsWith(where.creditNoteNumber.startsWith))
            .map((refund) => ({ creditNoteNumber: refund.creditNoteNumber }))
        }
        return state.refunds
          .filter((refund) => where.orderId == null || refund.orderId === where.orderId)
          .map((refund) => ({
            totalBase: refund.totalBase,
            accountingRetryRequired: refund.accountingRetryRequired ?? false,
            totalsBasis: refund.totalsBasis ?? null,
            // The closing figure's read (refund-closing-facts.ts) joins the lines.
            ...(select.lines ? { totalForeign: state.refundLines.filter((line) => line.refundId === refund.id).reduce((sum, line) => sum + Number(line.totalForeign ?? 0), 0), lines: state.refundLines.filter((line) => line.refundId === refund.id) } : {}),
          }))
      },
      create: async ({ data }: { data: Omit<Refund, 'id'> }) => {
        const refund = {
          id: `refund-${state.nextRefundId++}`,
          accountingRetryRequired: false,
          accountingWarning: null,
          ...data,
        }
        state.refunds.push(refund)
        return { id: refund.id }
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Refund> }) => {
        const refund = state.refunds.find((row) => row.id === where.id)
        if (!refund) throw new Error('Refund not found')
        Object.assign(refund, data)
        return refund
      },
    },
    // No return cases on these orders.
    returnCase: { findMany: async () => [], count: async () => 0 },
    returnCaseReceipt: { count: async () => 0, findMany: async () => [] },
    salesOrderRefundLine: {
      findMany: async ({ where }: { where: { refund?: { orderId: string }; refundId?: string; id?: { in: string[] } } }) => {
        // return_expectation: the lines of ONE refund, by id.
        if (where.refundId !== undefined) {
          return state.refundLines
            .filter((line) => line.refundId === where.refundId && (where.id?.in.includes(line.id) ?? true))
            .map((line) => ({ id: line.id }))
        }
        const refundIds = state.refunds
          .filter((refund) => refund.orderId === where.refund!.orderId)
          .map((refund) => refund.id)
        return state.refundLines
          .filter((line) => refundIds.includes(line.refundId))
          .map((line) => ({
            productId: line.productId,
            qty: line.qty,
            // o3d-w00 (Codex r3 #2): the per-target balance read. Omitting these made the cap
            // vacuous — every prior refund would look like it had credited nothing.
            salesOrderLineId: line.salesOrderLineId ?? null,
            lineKind: line.lineKind ?? null,
            accountingTaxType: line.accountingTaxType ?? null,
            totalForeign: line.totalForeign,
            totalBase: line.totalBase,
          }))
      },
      create: async ({ data }: { data: Omit<RefundLine, 'id'> }) => {
        const line = { id: `refund-line-${state.nextRefundLineId++}`, ...data }
        state.refundLines.push(line)
        return line
      },
      // Like the database, every column of the write is kept: `bookedUnshippedQty` is read back by the booking.
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const line = state.refundLines.find((row) => row.id === where.id)
        if (line) Object.assign(line, data)
      },
    },
    accountingJournalConfirmation: {
      findMany: async ({ where }: { where: { syncLogId: { in: string[] } } }) => (state.journalConfirmations ?? []).filter((id) => where.syncLogId.in.includes(id)).map((syncLogId) => ({ syncLogId })),
    },
    accountingSyncLog: {
      // Honours the real query shape: connector (optional), type/status IN-lists, and the
      // SalesOrder-or-SalesOrderRefund reference OR. Returns only {type, payload}, as selected.
      findMany: async ({ where }: {
        where: {
          connector?: string
          type?: string | { in?: string[] }
          status?: { in?: string[] }
          referenceType?: string
          referenceId?: string
          OR?: Array<{ referenceType: string; referenceId: string | { in?: string[] } }>
        }
      }) => (state.accountingSyncLogs ?? []).filter((log) => {
        if (where.connector != null && log.connector !== where.connector) return false
        // The coupon-discount shape reader asks for one order's SALES_INVOICE creates by plain fields.
        if (typeof where.type === 'string' && log.type !== where.type) return false
        if (where.referenceType != null && log.referenceType !== where.referenceType) return false
        if (where.referenceId != null && log.referenceId !== where.referenceId) return false
        if (typeof where.type === 'object' && where.type?.in != null && !where.type.in.includes(log.type)) return false
        if (where.status?.in != null && !where.status.in.includes(log.status)) return false
        if (where.OR == null) return true
        return where.OR.some((clause) => {
          if (clause.referenceType !== log.referenceType) return false
          const ref = clause.referenceId
          return typeof ref === 'string' ? ref === log.referenceId : (ref.in ?? []).includes(log.referenceId)
        })
      }).map((log) => ({
        id: log.id,
        type: log.type,
        status: log.status,
        referenceType: log.referenceType,
        referenceId: log.referenceId,
        payload: log.payload,
        payloadAccountNets: log.payloadAccountNets ?? null,
        externalTransactionId: log.externalTransactionId ?? null,
        settlementBasis: log.settlementBasis ?? null,
        abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall ?? null,
      })),
      // The coupon-discount shape guard: is there a SALES_INVOICE row of the order whose payload carries the stamp (payload path equals true).
      findFirst: async ({ where }: { where: { type?: string; referenceId?: string; payload?: { path: string[]; equals: unknown } } }) => {
        const hit = (state.accountingSyncLogs ?? []).find((log) => {
          if (where.type != null && log.type !== where.type) return false
          if (where.referenceId != null && log.referenceId !== where.referenceId) return false
          if (where.payload) {
            const value = (log.payload as Record<string, unknown> | null)?.[where.payload.path[0]!]
            if (value !== where.payload.equals) return false
          }
          return true
        })
        return hit ? { id: hit.id ?? 'row' } : null
      },
      // o3d-o97 r3: the A2 journal probed BY ITS OWN DB-MINTED ID. A missing row is not "no
      // journal" — retention deletes terminal rows — which is why the caller refuses on it.
      //
      // o3d-o97 r5: PROJECTS BY THE CALLER'S OWN `select`. This double used to return a hardcoded
      // {status, connector} whatever was asked for — the defective-double shape that silently
      // answers "not recorded" to every field a caller adds. `payload` is exactly such a field, and
      // without this the whole of r5's "prove what the journal posted" would have been tested
      // against a fixture that could not carry a journal line.
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
        const log = (state.accountingSyncLogs ?? []).find((row) => row.id === where.id)
        if (!log) return null
        const projected: Record<string, unknown> = {}
        for (const key of Object.keys(select ?? { status: true, connector: true })) {
          projected[key] = (log as unknown as Record<string, unknown>)[key]
            ?? (['settlementBasis', 'abandonedBeforeRemoteCall', 'externalTransactionId'].includes(key) ? null : undefined)
        }
        return projected
      },
    },
    cogsSubledgerMovement: {
      // khdw: refund staging records the COGS reversal into the subledger ledger.
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        state.cogsSubledgerMovements.push(create)
        return create
      },
    },
    activityLog: {
      create: async ({ data }: { data: unknown }) => {
        state.activityLogs.push(data)
      },
    },
    // o3d-668a2: the invoice-delete fence the refund reads under the order lock. No delete is pending in these fixtures.
    accountingDocumentDeletion: {
      findFirst: async () => null,
    },
    returnExpectation: {
      findUnique: async ({ where }: { where: { refundId: string } }) => (
        (state.returnExpectations ?? []).find((row) => row.refundId === where.refundId) ?? null
      ),
      create: async ({ data }: { data: { reference: string; orderId: string; refundId: string; expectedWarehouseId: string | null; transitJournalKey: string | null; transitDebitBase: string | null; valuedAt: Date | null; lines: { create: Array<{ refundLineId: string; productId: string; sku: string; qty: string; costSnapshot: unknown; transitValueBase: string }> } } }) => {
        if (state.failExpectationWrite === 'create') throw new Error('injected: expectation write failed')
        const rows = state.returnExpectations ?? (state.returnExpectations = [])
        if (rows.some((row) => row.refundId === data.refundId || row.reference === data.reference)) throw new Error('unique violation')
        const { lines, ...header } = data
        const row = { id: `rx-${rows.length + 1}`, ...header, lines: lines.create.map((line, index) => ({ id: `rxl-${rows.length + 1}-${index + 1}`, qtyReceived: '0', qtyWrittenOff: '0', ...line })) }
        rows.push(row)
        return { id: row.id }
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<NonNullable<State['returnExpectations']>[number]> }) => {
        const row = (state.returnExpectations ?? []).find((entry) => entry.id === where.id)
        if (!row) throw new Error('not found')
        Object.assign(row, data)
        return row
      },
      updateMany: async ({ where, data }: { where: { id: string; transitJournalKey: null }; data: { transitJournalKey: string; transitDebitBase: string } }) => {
        const row = (state.returnExpectations ?? []).find((entry) => entry.id === where.id && entry.transitJournalKey === where.transitJournalKey)
        if (!row) return { count: 0 }
        row.transitJournalKey = data.transitJournalKey
        row.transitDebitBase = data.transitDebitBase
        return { count: 1 }
      },
    },
    returnExpectationLine: {
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        if (state.failExpectationWrite === 'settle-line') throw new Error('injected: expectation line write failed')
        const line = (state.returnExpectations ?? []).flatMap((row) => row.lines).find((entry) => entry.id === where.id)
        if (!line) throw new Error('not found')
        Object.assign(line, data)
        return line
      },
      create: async ({ data }: { data: { expectationId: string; refundLineId: string; productId: string; sku: string; qty: string; costSnapshot: unknown; transitValueBase: string } }) => {
        const row = (state.returnExpectations ?? []).find((entry) => entry.id === data.expectationId)
        if (!row) throw new Error('not found')
        const { expectationId: _ignored, ...rest } = data
        row.lines.push({ id: `rxl-new-${row.lines.length + 1}`, qtyReceived: '0', qtyWrittenOff: '0', ...rest })
        return {}
      },
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        for (const row of state.returnExpectations ?? []) row.lines = row.lines.filter((line) => !where.id.in.includes(line.id))
        return { count: where.id.in.length }
      },
    },
    costLayer: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => state.costLayers
        .filter((layer) => where.id.in.includes(layer.id)),
      create: async ({ data }: { data: { productId: string; warehouseId: string; receivedQty: number; remainingQty: number; unitCostBase: number; poLineId: string | null; replacementValueId?: string } }) => {
        const layer = { id: `return-layer-${state.nextCostLayerId++}`, productId: data.productId, poLineId: data.poLineId, receivedQty: data.receivedQty, unitCostBase: data.unitCostBase, ...(data.replacementValueId ? { replacementValueId: data.replacementValueId } : {}) }
        state.costLayers.push(layer)
        return { id: layer.id }
      },
      findUnique: async ({ where }: { where: { id: string } }) => ({ receivedQty: 1, sourceLines: [], replacementValueId: (state.costLayers.find((layer) => layer.id === where.id) as { replacementValueId?: string } | undefined)?.replacementValueId ?? null }),
    },
    stockMovement: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) => {
        const movement = state.movements.find((row) => row.idempotencyKey === where.idempotencyKey)
        if (!movement?.id) return null
        return {
          cogsEntries: state.cogsEntries
            .filter((entry) => entry.movementId === movement.id)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
        }
      },
      findMany: async ({ where }: { where: { referenceType: string; referenceId: string; toWarehouseId?: string } }) => state.movements
        .filter((movement) => movement.referenceType === where.referenceType && movement.referenceId === where.referenceId)
        .filter((movement) => where.toWarehouseId == null || movement.toWarehouseId === where.toWarehouseId),
      createMany: async ({ data, skipDuplicates }: { data: Array<{ productId: string; qty: number; referenceType: string; referenceId: string; idempotencyKey?: string | null }>; skipDuplicates?: boolean }) => {
        let count = 0
        for (const entry of data) {
          if (skipDuplicates && entry.idempotencyKey && state.movements.some((movement) => movement.idempotencyKey === entry.idempotencyKey)) {
            continue
          }
          state.movements.push({ id: `movement-${state.movements.length + 1}`, ...entry })
          count += 1
        }
        return { count }
      },
      create: async ({ data }: { data: { productId: string; qty: number; referenceType: string; referenceId: string; toWarehouseId?: string | null; idempotencyKey?: string | null } }) => {
        if (data.idempotencyKey && state.movements.some((movement) => movement.idempotencyKey === data.idempotencyKey)) {
          throw uniqueStockMovementError()
        }
        state.movements.push({ id: `movement-${state.movements.length + 1}`, ...data })
      },
    },
    stockLevel: {
      upsert: async ({ where, create, update }: { where: { productId_warehouseId: { productId: string; warehouseId: string } }; create: { productId: string; warehouseId: string; quantity: number; reservedQty: number }; update: { quantity: { increment: number } } }) => {
        if (state.failStockLevelUnique) throw uniqueStockLevelError()
        const row = state.stockLevels.find((stock) => (
          stock.productId === where.productId_warehouseId.productId &&
          stock.warehouseId === where.productId_warehouseId.warehouseId
        ))
        if (row) {
          row.quantity += update.quantity.increment
        } else {
          state.stockLevels.push({ ...create })
        }
      },
    },
    product: {
      // Includes type + productComponents so loadFulfillmentProductGraph (scjz.20
      // kit-unit COGS conversion) can build its graph. These fixtures are all SIMPLE
      // products (1 component unit per sales-line unit); kit-unit conversion is
      // exercised end-to-end against a real DB in scripts/repro-scjz20.ts.
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({
          id,
          sku: id.toUpperCase(),
          type: state.productGraph?.[id]?.type ?? 'SIMPLE',
          productComponents: state.productGraph?.[id]?.productComponents ?? [],
        })),
    },
  }
  return client as unknown as RefundServiceClient
}

function findReturnCostLayer(state: State) {
  const returnLayer = state.costLayers.find((layer) => layer.id.startsWith('return-layer-'))
  assert.ok(returnLayer, 'expected return cost layer to be created')
  return returnLayer
}

function findCogsReversalSync(result: Awaited<ReturnType<typeof createSalesOrderRefund>>) {
  if (!result.success) {
    assert.fail(result.error)
  }
  const sync = result.accountingSyncs.find((entry) => entry.type === 'COGS_REVERSAL')
  assert.ok(sync, 'expected COGS_REVERSAL sync')
  return sync
}

function findCogsReversalInventoryLine(result: Awaited<ReturnType<typeof createSalesOrderRefund>>) {
  const sync = findCogsReversalSync(result)
  const payload = sync.payload as { lines?: Array<{ accountCode?: string; debit?: number; credit?: number }> }
  const inventoryLine = payload.lines?.find((line) => line.accountCode === accountingSettings.inventoryAccount)
  assert.ok(inventoryLine, 'expected COGS reversal inventory debit line')
  return inventoryLine
}

test('createSalesOrderRefund creates a partial refund record', async () => {
  const state = baseState()
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].status, 'SHIPPED') // lifecycle status is left untouched
  assert.equal(state.orders[0].refundStatus, 'PARTIAL')
  assert.match(String(state.refunds[0].creditNoteNumber), /^CN-\d{4}-00001$/) // the number carries the current year
  assert.equal(state.refundLines[0].qty, 1)
  assert.equal(state.refundLines[0].unitPriceBase, 50)
  assert.equal(state.refundLines[0].salesOrderLineId, 'line-1')
})

test('a refund carries the structured return reason beside the untouched free-text reason; with none it is null', async () => {
  const withReason = baseState()
  const lines = [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }]
  await createSalesOrderRefund(createClient(withReason), { orderId: 'order-1', lines, reason: 'Box was crushed', returnReasonId: 'rr-damaged', creditNotePrefix: 'CN-' })
  assert.equal(withReason.refunds[0].returnReasonId, 'rr-damaged')
  assert.equal(withReason.refunds[0].reason, 'Box was crushed', 'the free-text reason is unchanged')

  const without = baseState()
  await createSalesOrderRefund(createClient(without), { orderId: 'order-1', lines, reason: 'Customer return', creditNotePrefix: 'CN-' })
  assert.equal(without.refunds[0].returnReasonId, null)
  assert.equal(without.refunds[0].reason, 'Customer return')
})

test('createSalesOrderRefund dual-writes refundStatus=FULL on a full refund', async () => {
  const state = baseState()
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].status, 'SHIPPED') // lifecycle status is left untouched
  assert.equal(state.orders[0].refundStatus, 'FULL')
})

test('a full NET refund of a TAXABLE order reaches refundStatus=FULL, not stuck at PARTIAL (o3d-w00)', async () => {
  // Order: gross 120, tax 20, net 100. Refund lines are stored NET, so a full refund is net 100. Against
  // the GROSS 120 it stuck at PARTIAL forever; against the NET 100 it correctly reaches FULL.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 120, taxBase: 20, taxRatePercent: 0.2, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL', 'a full net refund of a taxable order is FULL, not stuck PARTIAL')
})

test('a new refund is stamped totalsBasis=NET and a writer-derived source (o3d-n8p)', async () => {
  const state = baseState()
  await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return', creditNotePrefix: 'CN-',
  })
  assert.equal(state.refunds[0].totalsBasis, 'NET', 'stored totals are marked NET')
  assert.equal(state.refunds[0].source, 'MANUAL_UI', 'no externalRefundId / chargeback => manual')

  const woo = baseState()
  await createSalesOrderRefund(createClient(woo), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return', creditNotePrefix: 'CN-', externalRefundId: 4242,
  })
  assert.equal(woo.refunds[0].source, 'WOO_SYNC', 'externalRefundId => woo sync')
})

test('createSalesOrderRefund fails closed when the refund id is parked for a DIFFERENT order (o3d-ee9 park-first)', async () => {
  // Park-first race: order B refused this refund id and wrote a park; order A must NOT silently create its
  // refund and leave B's actionable park stranded. Under the per-refund lock the create refuses.
  const state = baseState({
    shoppingSyncLogs: [{ id: 'p1', connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrder', entityId: 'order-OTHER', externalId: '4242', status: 'FAILED' }],
  })
  await assert.rejects(
    createSalesOrderRefund(createClient(state), {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
      reason: 'Return', creditNotePrefix: 'CN-', externalRefundId: 4242,
    }),
    /parked for a different order/,
  )
  assert.equal(state.refunds.length, 0, 'no refund created for the cross-order-parked id')
  assert.equal(state.shoppingSyncLogs?.[0].status, 'FAILED', "the other order's park is untouched")
})

test('createSalesOrderRefund resolves a SAME-order park atomically when the refund lands (o3d-ee9)', async () => {
  // An earlier refused delivery of this refund parked it on THIS order; once the refund is created the park
  // must be resolved in the same transaction, not left lingering as an exception.
  const state = baseState({
    shoppingSyncLogs: [{ id: 'p2', connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrder', entityId: 'order-1', externalId: '4242', status: 'FAILED' }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return', creditNotePrefix: 'CN-', externalRefundId: 4242,
  })
  assert.equal(result.success, true, 'the same-order refund is created')
  assert.equal(state.refunds.length, 1)
  assert.equal(state.shoppingSyncLogs?.[0].status, 'SYNCED', "this order's park was resolved atomically")
})

test('a later refund on an order with a legacy/unknown-basis refund is BLOCKED for manual reconciliation, never over-refunded (o3d-w00 #3 / o3d-n8p)', async () => {
  // A legacy refund stored 100 (basis unknown/GROSS). Summing it with new NET totals against any single
  // ceiling can either over-refund (gross ceiling grosses the new line up) or mark FULL early (net
  // ceiling). Conversion is undecidable, so createSalesOrderRefund fails closed and refuses.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 120, taxBase: 20, taxRatePercent: 0.2, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.refunds.push({
    id: 'legacy-refund', orderId: 'order-1', creditNoteNumber: 'CN-legacy', externalRefundId: null,
    reason: 'legacy', totalForeign: 100, totalBase: 100, returnWarehouseId: null, // totalsBasis omitted => legacy/unknown
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 15 }],
    reason: 'Small extra refund', creditNotePrefix: 'CN-',
  })
  assert.equal(result.success, false, 'blocked rather than risk an over-refund / premature FULL')
  assert.equal(result.success === false && result.quarantine, true, 'routed to manual reconciliation')
  assert.equal(state.refundLines.length, 0, 'nothing created')
})

test('a refund line SNAPSHOTS the resolved tax identity at creation (o3d-w00)', async () => {
  // The linked sales line carries its own rate; the snapshot must capture that connector tax type so the
  // credit note posts under it instead of re-predicting from the order default at post time.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 120, taxBase: 20, taxRatePercent: 0.2, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(state.refundLines[0].accountingTaxType, 'OUTPUT2', 'the resolved tax type is snapshotted')
  assert.equal(state.refundLines[0].reverseCharge, false)
})

test('a line-linked refund with no tax code of its OWN snapshots the ORDER-DEFAULT identity (o3d-w00 Codex r3 #1)', async () => {
  // This fallback is the contract the hand-recording conversion mirrors: a line whose TaxRate carries no
  // accountingTaxType posts under the order default, so its credit is re-grossed at the DEFAULT's rate,
  // not the line's nominal one. Pinned here because it is what makes converting at the nominal rate
  // wrong — if this fallback ever changes, the exception-inbox conversion is wrong the same day.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 120, taxBase: 20, taxRatePercent: 0.2, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.lines[0].taxRate = { accountingTaxType: null, reverseCharge: false }
  await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(
    state.refundLines[0].accountingTaxType, 'OUTPUT2',
    'an unmapped line posts under the ORDER DEFAULT — 20% here, whatever the line was sold at',
  )
})

test('a monetary-only refund PERSISTS lineKind=sale so a retry does not re-post it as shipping (o3d-w00 #4)', async () => {
  // A WooCommerce monetary-only refund is a null-product 'sale' line with a POSITIVE total. The retry
  // loader used to re-infer the kind from productId/sign (null product + positive total => 'shipping'),
  // sending the credit-note revenue to the shipping account on a retry. Persisting the kind fixes that.
  // The order is uniformly taxed so the monetary refund is allowed (mixed-rate orders are refused below).
  const state = baseState()
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Goodwill refund', qty: 0, totalBase: 30, lineKind: 'sale' }],
    reason: 'Goodwill',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  const persisted = state.refundLines.find((line) => line.description === 'Goodwill refund')
  assert.ok(persisted, 'the monetary-only line was created')
  assert.equal(persisted?.productId, null, 'it is a null-product line (would infer as shipping)')
  assert.ok(persisted && persisted.totalBase > 0, 'with a positive total (would infer as shipping, not discount)')
  assert.equal(persisted?.lineKind, 'sale', 'the resolved kind is persisted, not left to be re-inferred on retry')
})

test('a mirrored order-discount refund line persists lineKind=discount (o3d-w00 #4)', async () => {
  // A discount line is exempt from the uniform-tax gate (it uses the order default, like the invoice).
  const state = baseState()
  await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Order discount', qty: 0, totalBase: 10, lineKind: 'discount' }],
    reason: 'Discount reversal',
    creditNotePrefix: 'CN-',
  })

  const persisted = state.refundLines.find((line) => line.description === 'Order discount')
  assert.equal(persisted?.lineKind, 'discount', 'a discount line persists its kind')
})

test('a monetary-only refund on a MIXED-rate order is REFUSED and quarantined (o3d-w00 #2/#5)', async () => {
  // Two order lines at different tax identities -> not uniform. A monetary-only SALE amount can't be
  // attributed, so it must be refused (fail closed) and flagged for quarantine, not posted under one rate.
  const state = baseState()
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  state.lines.push({
    id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50,
    taxRate: { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false },
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 40, lineKind: 'sale' }],
    reason: 'Partial monetary refund',
    externalRefundId: 9001,
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, false, 'a monetary refund on a mixed-rate order is refused')
  assert.equal(result.success === false && result.quarantine, true, 'and flagged for quarantine')
  assert.match(result.success === false ? result.error : '', /not itemised|not uniformly taxed/i)
  assert.equal(state.refundLines.length, 0, 'nothing was created')
})

test('a monetary-only refund on a reverse-charge order with NO reverse-charge code configured is REFUSED (o3d-w00 #2/#5, Codex r3 #4)', async () => {
  // No reverseChargeSalesTaxType, so resolveSalesLineTaxType performs no swap and the line stays on its
  // base code — indistinguishable from a non-reverse-charged line carrying the same code. IMS cannot say
  // which identity the money would post under, so it fails closed. The refusal now SAYS that, instead of
  // reporting a mixed-rate order the operator would go looking for a storefront breakdown of.
  const state = baseState()
  state.lines[0].taxRate = { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 40, lineKind: 'sale' }],
    reason: 'Monetary refund',
    creditNotePrefix: 'CN-',
  })
  assert.equal(result.success, false)
  assert.equal(result.success === false && result.quarantine, true)
  assert.match(result.success === false ? result.error : '', /no reverse-charge sales tax code is configured/)
})

test('a FULLY reverse-charged order IS uniformly taxed and its monetary refund posts under the RC identity (o3d-w00 Codex r3 #4)', async () => {
  // Codex r3 #4: uniformity used to be forced false whenever ANY line was reverse-charged, so an order
  // where EVERY line is reverse-charged — one effective identity, zero seller VAT throughout, gross
  // trivially equal to net — was quarantined and the operator told its VAT could not be determined.
  // There was nothing to determine. Uniformity is now read off the effective post-swap identities.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, taxRatePercent: 0, taxRateName: 'RC' }],
    taxRates: [{ name: 'RC', accountingTaxType: 'ZERORATEDOUTPUT', active: true, rate: 0 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true }
  state.lines.push({
    id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 0,
    // A DIFFERENT base code, so the acceptance can only come from the post-swap identity — if the test
    // passed on the raw codes it would prove nothing about the swap.
    taxRate: { accountingTaxType: 'ECOUTPUT', reverseCharge: true },
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 40, lineKind: 'sale' }],
    reason: 'Monetary refund',
    creditNotePrefix: 'CN-',
    accountingSettings: { ...accountingSettings, reverseChargeSalesTaxType: 'REVERSECHARGE' },
  })

  assert.equal(result.success, true, 'an all-reverse-charge order is uniformly taxed')
  const line = state.refundLines.find((refundLine) => refundLine.description === 'Monetary refund')
  assert.equal(line?.accountingTaxType, 'REVERSECHARGE', 'posted under the one reverse-charge identity')
  assert.equal(line?.reverseCharge, true, 'and the snapshot says the line is reverse-charged')
})

test('a MIXTURE of reverse-charged and VAT-bearing lines is still REFUSED (o3d-w00 Codex r3 #4)', async () => {
  // The relaxation must not reach a genuine mixture: two effective identities, and a monetary amount
  // could belong to either.
  const state = baseState({
    orders: [{ ...baseState().orders[0], taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true }
  state.lines.push({
    id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 0,
    taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 40, lineKind: 'sale' }],
    reason: 'Monetary refund',
    creditNotePrefix: 'CN-',
    accountingSettings: { ...accountingSettings, reverseChargeSalesTaxType: 'REVERSECHARGE' },
  })
  assert.equal(result.success, false)
  assert.equal(result.success === false && result.quarantine, true)
  assert.match(result.success === false ? result.error : '', /not uniformly taxed/)
})

test('one order line cannot absorb money that came off another, under the refund lock (o3d-w00 Codex r3 #2)', async () => {
  // The order-wide ceiling is not enough: on a £200-net order with £100 already credited to line-1, a
  // second £100 against line-1 still fits under the total — but line-1 has nothing left, so the credit
  // would post to the wrong line's account under the wrong VAT identity. The cap is re-taken INSIDE the
  // refund transaction (after lockSalesOrder), reading the refund lines committed by the earlier refund,
  // which is what serialises two concurrent recordings against one order.
  const makeState = () => {
    const state = baseState({
      orders: [{ ...baseState().orders[0], totalBase: 240, taxBase: 40, taxRatePercent: 0.2, taxRateName: 'Standard' }],
      taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
      refunds: [{
        id: 'refund-0', orderId: 'order-1', creditNoteNumber: 'CN-0', externalRefundId: null, reason: 'first',
        totalForeign: 100, totalBase: 100, returnWarehouseId: null, totalsBasis: 'NET',
      }],
      refundLines: [{
        id: 'refund-line-0', refundId: 'refund-0', salesOrderLineId: 'line-1', productId: null,
        description: 'Widget refund', qty: 0, unitPriceForeign: 0, unitPriceBase: 0,
        totalForeign: 100, totalBase: 100, lineKind: 'sale',
      }],
    })
    state.lines[0] = {
      id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1,
      totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
    }
    state.lines.push({
      id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Gadget', qty: 1,
      totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
    })
    return state
  }

  const overLine1 = makeState()
  const refused = await createSalesOrderRefund(createClient(overLine1), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: null, description: 'Widget refund', qty: 0, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'second refund on the same line',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
  })
  assert.equal(refused.success, false)
  assert.match(refused.success === false ? refused.error : '', /Widget/)
  assert.match(refused.success === false ? refused.error : '', /more than it has left to refund/)
  assert.match(refused.success === false ? refused.error : '', /after earlier refunds/)
  assert.equal(overLine1.refunds.length, 1, 'no second credit note was created')

  // The ORDER ceiling was never the thing stopping it: the same £100 against the untouched line-2 is
  // accepted, so the refusal is per-target, not a total.
  const onLine2 = makeState()
  const allowed = await createSalesOrderRefund(createClient(onLine2), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: null, description: 'Gadget refund', qty: 0, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'the other line',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
  })
  assert.equal(allowed.success, true)
})

// [mutation: derive from the line's original net instead of what is left, drop the remainder branch, or leave the public cap off]
test('an operator-typed refund is cut from the line\'s remaining value: 100 single-unit refunds of a 0.50 line credit exactly 0.50, the 101st is refused', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 0.5, taxBase: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Tiny', qty: 100, totalBase: 0.5, totalForeign: 0.5 }
  const client = createClient(state)
  for (let i = 0; i < 100; i += 1) {
    // The caller states a wildly different figure each time: it is only a preview.
    const result = await createSalesOrderRefund(client, {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Tiny', qty: 1, totalForeign: i === 0 ? 99 : 0.01, totalBase: i === 0 ? 99 : 0.01, lineKind: 'sale' }],
      reason: `partial ${i}`,
      creditNotePrefix: 'CN-',
      enforcePerTargetBalances: true,
      deriveSaleLineNetsFromStoredBalance: true,
    })
    assert.equal(result.success, true, `refund ${i + 1}: ${result.success ? '' : result.error}`)
  }
  const sum = (key: 'totalForeign' | 'totalBase') => Math.round(state.refundLines.reduce((acc, l) => acc + Number(l[key]), 0) * 10000) / 10000
  assert.equal(state.refundLines.length, 100)
  assert.equal(sum('totalForeign'), 0.5, 'foreign column sums to the line\'s stored net exactly')
  assert.equal(sum('totalBase'), 0.5, 'base column too')
  assert.ok(state.refundLines.every((l) => Number(l.totalForeign) <= 0.01 + 1e-9), 'the stated 99 was not trusted')
  const hundredAndFirst = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Tiny', qty: 1, totalForeign: 0.01, totalBase: 0.01, lineKind: 'sale' }],
    reason: 'one too many',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
    deriveSaleLineNetsFromStoredBalance: true,
  })
  assert.equal(hundredAndFirst.success, false)
  assert.equal(state.refundLines.length, 100, 'nothing was written')
})

// [mutation: the in-request tally is not kept, a shipping row is re-cut, a zero-decimal currency is cut at the wrong precision, an unknown line throws]
test('rows of one request against one line are cut in turn, so together they take exactly the line\'s net', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 10, taxBase: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Thirds', qty: 3, totalBase: 10, totalForeign: 10 }
  const row = { lineId: 'line-1', productId: 'product-1', description: 'Thirds', qty: 1, totalForeign: 50, totalBase: 50, lineKind: 'sale' as const }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: [row, row, row], reason: 'three rows', creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true, deriveSaleLineNetsFromStoredBalance: true,
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.deepEqual(state.refundLines.map((l) => Number(l.totalForeign)), [3.33, 3.34, 3.33])
  assert.equal(Math.round(state.refundLines.reduce((acc, l) => acc + Number(l.totalForeign), 0) * 100) / 100, 10)
  assert.equal(Math.round(state.refundLines.reduce((acc, l) => acc + Number(l.totalBase), 0) * 100) / 100, 10)
})

test('only itemised SALE lines are re-cut: a shipping row keeps its stated amount beside a sale row that is', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, shippingForeign: 5 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 2, totalBase: 100, totalForeign: 100 }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 60, totalBase: 60, lineKind: 'sale' },
      { lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 2, totalBase: 2, lineKind: 'shipping' },
    ],
    reason: 'sale and shipping', creditNotePrefix: 'CN-', enforcePerTargetBalances: true, deriveSaleLineNetsFromStoredBalance: true,
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.deepEqual(state.refundLines.map((l) => Number(l.totalForeign)), [50, 2])
})

test('a zero-decimal currency is cut to whole units', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 1000, taxBase: 0, currency: 'JPY' }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Yen', qty: 3, totalBase: 1000, totalForeign: 1000 }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Yen', qty: 1, totalForeign: 1, totalBase: 1, lineKind: 'sale' }],
    reason: 'yen', creditNotePrefix: 'CN-', enforcePerTargetBalances: true, deriveSaleLineNetsFromStoredBalance: true,
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.equal(Number(state.refundLines[0].totalForeign), 333)
})

test('a public refund line that is not a line of the order is refused', async () => {
  const state = baseState()
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'no-such-line', productId: 'product-1', description: 'Ghost', qty: 1, totalForeign: 5, totalBase: 5, lineKind: 'sale' }],
    reason: 'ghost', creditNotePrefix: 'CN-', enforcePerTargetBalances: true, deriveSaleLineNetsFromStoredBalance: true,
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /names an order line that does not belong to this order/)
  assert.equal(state.refunds.length, 0)
})

// [mutation: shipping rows with an order-line id accepted again; the per-line quantity check removed]
test('a public shipping row that names an order line is refused: kind must match target', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, shippingForeign: 5 }] })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: null, description: 'Shipping', qty: 0, totalForeign: 80, totalBase: 80, lineKind: 'shipping' }],
    reason: 'forged shipping', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /shipping charge, not an order line/)
  assert.equal(state.refunds.length, 0)
})

// [mutation: a shipping row may carry a product and a quantity again; stock return not limited to sale lines]
test('a shipping row naming an order product with a quantity and a return warehouse is refused; no refund, stock or accounting rows are written', async () => {
  for (const flags of [refundSafeguards({ isInternal: false }), {}]) {
    const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, shippingForeign: 5 }], stockLevels: [] })
    const result = await createSalesOrderRefund(createClient(state), {
      orderId: 'order-1',
      lines: [{ lineId: null, productId: 'product-1', description: 'Shipping', qty: 1, totalForeign: 2, totalBase: 2, lineKind: 'shipping' }],
      reason: 'forged shipping restock', creditNotePrefix: 'CN-', returnWarehouseId: 'wh-1', ...flags,
    })
    assert.equal(result.success, false)
    assert.match(result.success === false ? result.error : '', /money only/)
    assert.equal(state.refunds.length, 0)
    assert.equal(state.refundLines.length, 0)
    assert.equal(state.movements.length, 0, 'no stock movement')
    assert.equal(state.cogsEntries.length, 0)
    assert.equal(state.accountingSyncLogs?.length ?? 0, 0, 'no accounting row')
  }
})

// [mutation: shipping base taken from the caller; the cumulative foreign ceiling dropped]
test('a foreign-currency order cannot be over-credited through a forged shipping base: 100 sale + 10 shipping against 100 paid after a 10 discount', async () => {
  // EUR order at 2 EUR per GBP: sale line 100, shipping 10, order discount 10 -> paid 100 EUR (50 GBP), no VAT.
  const make = (totalBase = 50, discountAmount = 10) => {
    const state = baseState({
      orders: [{ ...baseState().orders[0], currency: 'EUR', fxRateToBase: 2, totalBase, totalForeign: 100, taxBase: 0, taxForeign: 0, shippingForeign: 10, discountAmount }],
    })
    state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 50, totalForeign: 100 }
    return state
  }
  const flags = refundSafeguards({ isInternal: false })
  const sale = { lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 50, lineKind: 'sale' as const }
  // (a) a forged base: 10 EUR of shipping stated as 0.01 GBP (it is 5 GBP) is refused.
  const forged = make()
  const r1 = await createSalesOrderRefund(createClient(forged), {
    orderId: 'order-1',
    lines: [sale, { lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 10, totalBase: 0.01, lineKind: 'shipping' }],
    reason: 'forged base', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(r1.success, false)
  assert.match(r1.success === false ? r1.error : '', /does not match its amount in the order currency/)
  assert.equal(forged.refunds.length, 0)
  // (b) the currency the document posts in is bounded too: here the stored order data is inconsistent (no discount recorded, 10 GBP of base drift, yet
  // paid only 100 EUR), so the BASE ceiling passes while the cumulative FOREIGN credit (110) exceeds what was paid (100).
  const honest = make(60, 0)
  const r2 = await createSalesOrderRefund(createClient(honest), {
    orderId: 'order-1',
    lines: [sale, { lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 10, totalBase: 5, lineKind: 'shipping' }],
    reason: 'honest base', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(r2.success, false)
  assert.match(r2.success === false ? r2.error : '', /Refund total would exceed what the order was paid in its own currency/)
  assert.equal(honest.refunds.length, 0)
  // The sale line on its own is fine.
  const alone = make()
  const r3 = await createSalesOrderRefund(createClient(alone), { orderId: 'order-1', lines: [sale], reason: 'sale only', creditNotePrefix: 'CN-', ...flags })
  assert.equal(r3.success, true, r3.success ? '' : r3.error)
})

// [mutation: the cumulative grossed-up foreign ceiling dropped, or shipping grossed at nothing]
test('the cumulative credit note including VAT is held to what the order was paid: shipping that posts at 20% on an order charged none', async () => {
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 110, totalForeign: 110, taxBase: 0, taxForeign: 0, shippingForeign: 10, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }, { name: 'Zero', accountingTaxType: 'ZERO', active: true, rate: 0 }],
  })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'ZERO', reverseCharge: false } }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' },
      { lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 10, totalBase: 10, lineKind: 'shipping' },
    ],
    reason: 'gross over', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /The credit note, including VAT, would exceed what the order was paid/)
  assert.equal(state.refunds.length, 0)
})

// [mutation: the server-added discount reversal dropped, taken from the caller, or not tracked across refunds]
test('a full refund of a discounted order succeeds with the discount reversed by the server (GBP and EUR)', async () => {
  const flags = refundSafeguards({ isInternal: false })
  for (const [currency, fx, totalBase] of [['GBP', 1, 90], ['EUR', 2, 45]] as const) {
    const state = baseState({ orders: [{ ...baseState().orders[0], currency, fxRateToBase: fx, totalBase, totalForeign: 90, taxBase: 0, taxForeign: 0, discountAmount: 10 }] })
    state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100 / fx, totalForeign: 100 }
    const result = await createSalesOrderRefund(createClient(state), {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100 / fx, lineKind: 'sale' }],
      reason: 'full', creditNotePrefix: 'CN-', ...flags,
    })
    assert.equal(result.success, true, `${currency}: ${result.success ? '' : result.error}`)
    const discount = state.refundLines.find((l) => l.lineKind === 'discount')
    assert.ok(discount, `${currency}: a discount reversal line was added`)
    assert.equal(Number(discount.totalForeign), -10)
    assert.equal(Number(discount.totalBase), -10 / fx)
    assert.equal(state.refundLines.reduce((sum, l) => sum + Number(l.totalForeign), 0), 90, `${currency}: net credit equals what was paid`)
  }
})

test('a caller-supplied discount line is still refused on a discounted order', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 90, totalForeign: 90, taxBase: 0, taxForeign: 0, discountAmount: 10 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100 }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }, { lineId: null, productId: null, description: 'Discount', qty: 0, totalForeign: -1, totalBase: -1, lineKind: 'discount' }],
    reason: 'supplied', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /discount line/)
})

test('partial refunds reverse the discount in shares and the last one takes exactly the remainder', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 90, totalForeign: 90, taxBase: 0, taxForeign: 0, discountAmount: 10 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Thirds', qty: 3, totalBase: 100, totalForeign: 100 }
  const row = { lineId: 'line-1', productId: 'product-1', description: 'Thirds', qty: 1, totalForeign: 33, totalBase: 33, lineKind: 'sale' as const }
  const client = createClient(state)
  for (let i = 0; i < 3; i += 1) {
    const result = await createSalesOrderRefund(client, { orderId: 'order-1', lines: [row], reason: `part ${i}`, creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }) })
    assert.equal(result.success, true, `refund ${i + 1}: ${result.success ? '' : result.error}`)
  }
  const sum = (kind: string, key: 'totalForeign' | 'totalBase') => Math.round(state.refundLines.filter((l) => l.lineKind === kind).reduce((acc, l) => acc + Number(l[key]), 0) * 10000) / 10000
  assert.equal(sum('sale', 'totalForeign'), 100)
  assert.equal(sum('discount', 'totalForeign'), -10, 'the discount is reversed exactly once in total')
  assert.equal(sum('discount', 'totalBase'), -10)
  assert.equal(state.refundLines.filter((l) => l.lineKind === 'discount').length, 3)
})

// [mutation: the preview's discount reversal drifts from the service's]
test('the dialog preview and the service cut the same discount reversal at every step of a partial-refund sequence', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 90, totalForeign: 90, taxBase: 0, taxForeign: 0, discountAmount: 10 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Thirds', qty: 3, totalBase: 100, totalForeign: 100 }
  const client = createClient(state)
  for (let i = 0; i < 3; i += 1) {
    const preview = buildRefundRequest({
      taxRatePercent: null, fxRateToBase: 1, currencyMinorUnits: 2,
      discount: { amount: 10, amountsIncludeVat: false },
      priorRefundLines: state.refundLines.map((l) => ({ salesOrderLineId: l.salesOrderLineId ?? null, qty: Number(l.qty), totalForeign: Number(l.totalForeign), totalBase: Number(l.totalBase), lineKind: l.lineKind })),
      lines: [{ id: 'line-1', productId: 'product-1', description: 'Thirds', qty: 3, unitPriceForeign: 33.3333, discountAmount: 0, totalForeign: 100, taxForeign: 0, taxRatePercent: 0 }],
    }, [{ lineId: 'line-1', qty: 1 }])
    const before = state.refundLines.length
    const result = await createSalesOrderRefund(client, {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Thirds', qty: 1, totalForeign: 1, totalBase: 1, lineKind: 'sale' }],
      reason: `step ${i}`, creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    const created = state.refundLines.slice(before)
    const sale = created.find((l) => l.lineKind === 'sale')!
    const discount = created.find((l) => l.lineKind === 'discount')!
    assert.equal(Number(sale.totalForeign), preview.lines[0].totalForeign, `step ${i + 1}: sale net`)
    assert.equal(Number(discount.totalForeign), preview.discountReversal.net, `step ${i + 1}: discount reversal`)
    assert.equal(preview.total.net, Math.round((Number(sale.totalForeign) + Number(discount.totalForeign)) * 100) / 100, `step ${i + 1}: preview total net`)
  }
})

test('a full sale refund plus full shipping fits a discounted order', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, totalForeign: 100, taxBase: 0, taxForeign: 0, shippingForeign: 10, discountAmount: 10 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100 }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' },
      { lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 10, totalBase: 10, lineKind: 'shipping' },
    ],
    reason: 'everything', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.equal(state.refundLines.reduce((sum, l) => sum + Number(l.totalForeign), 0), 100)
})

// [mutation: earlier refunds valued at the blended rate instead of the rate each posted at]
test('a mixed-rate order (100 at 0% + 100 at 20%, 220 paid) is fully refundable line by line in either order; an over-refund after is refused', async () => {
  for (const order of [['line-a', 'line-b'], ['line-b', 'line-a']]) {
    const state = baseState({
      orders: [{ ...baseState().orders[0], totalBase: 220, totalForeign: 220, taxBase: 20, taxForeign: 20, taxRateName: 'Standard' }],
      taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }, { name: 'Zero', accountingTaxType: 'ZERO', active: true, rate: 0 }],
    })
    state.lines[0] = { id: 'line-a', orderId: 'order-1', productId: 'product-a', description: 'Zero rated', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 0, taxRate: { accountingTaxType: 'ZERO', reverseCharge: false } }
    state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-b', description: 'Standard rated', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } })
    const client = createClient(state)
    const flags = refundSafeguards({ isInternal: false })
    for (const id of order) {
      const productId = id === 'line-a' ? 'product-a' : 'product-b'
      const result = await createSalesOrderRefund(client, {
        orderId: 'order-1',
        lines: [{ lineId: id, productId, description: id, qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
        reason: `full ${id}`, creditNotePrefix: 'CN-', ...flags,
      })
      assert.equal(result.success, true, `${order.join(' then ')}: ${id}: ${result.success ? '' : result.error}`)
    }
    const over = await createSalesOrderRefund(client, {
      orderId: 'order-1',
      lines: [{ lineId: 'line-b', productId: 'product-b', description: 'again', qty: 0, totalForeign: 1, totalBase: 1, lineKind: 'sale' }],
      reason: 'over', creditNotePrefix: 'CN-', ...flags,
    })
    assert.equal(over.success, false, `${order.join(' then ')}: over-refund refused`)
    assert.equal(state.refunds.length, 2)
  }
})

// [mutation: the discount reversal valued at the stored order rate / the higher rate instead of the rate it will post at]
test('a full refund after the order default tax code was changed from 20% to 0% cannot return more than was paid', async () => {
  // Two 100 lines at 20%, a 60 GROSS discount (50 net, 10 VAT): paid 240 - 60 = 180. The default code the discount posts under is 0% NOW,
  // so a full refund would post 240 (lines) - 50 (discount at 0%) = 190.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 180, totalForeign: 180, taxBase: 30, taxForeign: 30, taxRatePercent: 0.2, pricesIncludeVat: true, discountAmount: 60, taxRateName: 'Default' }],
    taxRates: [{ name: 'Default', accountingTaxType: 'DEFAULT0', active: true, rate: 0 }, { name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  const std = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  state.lines[0] = { id: 'line-a', orderId: 'order-1', productId: 'product-a', description: 'A', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: std }
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-b', description: 'B', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: std })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: 'line-a', productId: 'product-a', description: 'A', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' },
      { lineId: 'line-b', productId: 'product-b', description: 'B', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' },
    ],
    reason: 'full after code change', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /The credit note, including VAT, would exceed what the order was paid/)
  assert.equal(state.refunds.length, 0)
})

// [mutation: negative / zero quantities accepted on the public path, or negative quantities allowed for any caller]
test('a public sale row with quantity 0 or -1 is refused with nothing written, and -1 then +2 cannot reach 2 refunded against 1 sold', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100 }
  const client = createClient(state)
  const flags = refundSafeguards({ isInternal: false })
  for (const qty of [0, -1, Number.NaN]) {
    const result = await createSalesOrderRefund(client, {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty, totalForeign: 10, totalBase: 10, lineKind: 'sale' }],
      reason: `qty ${qty}`, creditNotePrefix: 'CN-', ...flags,
    })
    assert.equal(result.success, false, `qty ${qty}`)
    assert.equal(state.refunds.length, 0)
    assert.equal(state.refundLines.length, 0)
  }
  const plusTwo = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 2, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: '+2', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(plusTwo.success, false)
  assert.equal(state.refunds.length, 0)
})

test('no caller, internal included, may write a negative quantity; internal amount-only (quantity 0) rows stay allowed', async () => {
  const neg = baseState()
  const refused = await createSalesOrderRefund(createClient(neg), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: -1, totalBase: 10 }],
    reason: 'negative', creditNotePrefix: 'CN-',
  })
  assert.equal(refused.success, false)
  assert.match(refused.success === false ? refused.error : '', /quantity must be zero or more/)
  assert.equal(neg.refunds.length, 0)
  const amountOnly = baseState()
  const ok = await createSalesOrderRefund(createClient(amountOnly), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: null, description: 'Product 1', qty: 0, totalBase: 10, lineKind: 'sale' }],
    reason: 'amount only', creditNotePrefix: 'CN-', enforcePerTargetBalances: true,
  })
  assert.equal(ok.success, true, ok.success ? '' : ok.error)
})

// [mutation: the header's foreign total converted back from the base sum]
test('the refund header carries the sum of its lines in both columns: 100 lines of 0.01 at rate 3 total 1.00, not 0.99', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], currency: 'EUR', fxRateToBase: 3, totalBase: 1, totalForeign: 3, taxBase: 0, taxForeign: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Tiny', qty: 1, totalBase: 1, totalForeign: 3 }
  const rows = Array.from({ length: 100 }, () => ({ lineId: 'line-1', productId: null, description: 'Tiny', qty: 0, totalForeign: 0.01, totalBase: 0.0033, lineKind: 'sale' as const }))
  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', lines: rows, reason: 'many small', creditNotePrefix: 'CN-' })
  assert.equal(result.success, true, result.success ? '' : result.error)
  const sum = (key: 'totalForeign' | 'totalBase') => Math.round(state.refundLines.reduce((acc, l) => acc + Number(l[key]), 0) * 10000) / 10000
  assert.equal(sum('totalForeign'), 1)
  assert.equal(Number(state.refunds[0].totalForeign), sum('totalForeign'), 'header foreign = sum of the lines the credit note posts')
  assert.equal(Number(state.refunds[0].totalBase), sum('totalBase'), 'header base = sum of the line bases')
})

// [mutation: the row-shape checks run on the filtered rows again]
test('a negative-quantity, zero-amount row beside a valid row refuses the whole request; nothing is written', async () => {
  for (const flags of [refundSafeguards({ isInternal: false }), {}]) {
    const state = baseState()
    const result = await createSalesOrderRefund(createClient(state), {
      orderId: 'order-1',
      lines: [
        { lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
        { lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: -1, totalBase: 0 },
      ],
      reason: 'mixed rows', creditNotePrefix: 'CN-', ...flags,
    })
    assert.equal(result.success, false)
    assert.match(result.success === false ? result.error : '', /quantity must be zero or more/)
    assert.equal(state.refunds.length, 0)
    assert.equal(state.refundLines.length, 0)
  }
})

// [mutation: public refunds may carry discount / unattributed lines again; the per-line grossed-up check dropped]
test('a public refund cannot offset the ceiling with an unlinked sale line and a negative discount line', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 120, taxBase: 20, taxForeign: 20 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } }
  const flags = refundSafeguards({ isInternal: false })
  const forged = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: null, productId: null, description: 'Unattributed', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' },
      { lineId: null, productId: null, description: 'Discount', qty: 0, totalForeign: -100, totalBase: -100, lineKind: 'discount' },
    ],
    reason: 'forged', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(forged.success, false)
  assert.match(forged.success === false ? forged.error : '', /discount line/)
  assert.equal(state.refunds.length, 0)
  // An unlinked sale row on its own (with a quantity, so only the attribution rule can refuse it).
  const unattributed = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: 'product-1', description: 'Unattributed', qty: 1, totalForeign: 10, totalBase: 10, lineKind: 'sale' }],
    reason: 'unattributed', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(unattributed.success, false)
  assert.match(unattributed.success === false ? unattributed.error : '', /line of the order/)
  // The internal path (storefront sync, chargeback) still sends a mirrored discount line.
  const internal = await createSalesOrderRefund(createClient(baseState()), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }, { lineId: null, productId: null, description: 'Discount', qty: 0, totalForeign: -10, totalBase: -10, lineKind: 'discount' }],
    reason: 'internal', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: true }),
  })
  assert.equal(internal.success, true, internal.success ? '' : internal.error)
})

test('a public refund whose posting code is worth more than the line was charged at is refused on that line\'s grossed-up amount', async () => {
  // The line was charged at 0% (net 100, tax 0) but its tax code posts at 20%: refunding the 100 net would credit 120.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, taxForeign: 0, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 0, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'grossed up', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /would be 120\.00 including VAT, more than the 100\.00 it was paid/)
  assert.equal(state.refunds.length, 0)
})

// [mutation: NaN allowed for internal callers; discount / shipping rows may name a product or a quantity; row-shape each checked on its own]
test('row shapes: an internal NaN quantity beside a valid row, and discount or shipping rows with a product or a quantity, each refuse the request', async () => {
  const valid = { lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }
  const cases: [string, Array<Record<string, unknown>>, RegExp][] = [
    ['NaN quantity', [valid, { lineId: 'line-1', productId: 'product-1', description: 'NaN', qty: Number.NaN, totalBase: 10 }], /quantity must be zero or more/],
    ['discount row with a quantity', [valid, { lineId: null, productId: null, description: 'Discount', qty: 1, totalBase: -5, lineKind: 'discount' }], /money only/],
    ['shipping row with a product only', [valid, { lineId: null, productId: 'product-1', description: 'Shipping', qty: 0, totalBase: 2, lineKind: 'shipping' }], /money only/],
    ['shipping row with a quantity only', [valid, { lineId: null, productId: null, description: 'Shipping', qty: 1, totalBase: 2, lineKind: 'shipping' }], /money only/],
  ]
  for (const [name, lines, pattern] of cases) {
    const state = baseState()
    const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', lines: lines as never, reason: name, creditNotePrefix: 'CN-' })
    assert.equal(result.success, false, name)
    assert.match(result.success === false ? result.error : '', pattern, name)
    assert.equal(state.refunds.length, 0, name)
  }
})

// [mutation: a restated discount reversed anyway; shipping base kept from the caller]
test('a hand refund on an order whose discount was restated is refused; a shipping row\'s stated base is replaced by the derived one', async () => {
  const restated = baseState({ orders: [{ ...baseState().orders[0], totalBase: 90, totalForeign: 90, taxBase: 0, taxForeign: 0, discountAmount: 10, discountRestatement: { restated: true } } as never] })
  restated.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100 }
  const r1 = await createSalesOrderRefund(createClient(restated), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'restated', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(r1.success, false)
  assert.match(r1.success === false ? r1.error : '', /restated after it was invoiced/)
  assert.equal(restated.refunds.length, 0)
  const eur = baseState({ orders: [{ ...baseState().orders[0], currency: 'EUR', fxRateToBase: 2, totalBase: 50, totalForeign: 100, taxBase: 0, taxForeign: 0, shippingForeign: 10 }] })
  const r2 = await createSalesOrderRefund(createClient(eur), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 10, totalBase: 5.005, lineKind: 'shipping' }],
    reason: 'shipping', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(r2.success, true, r2.success ? '' : r2.error)
  assert.equal(Number(eur.refundLines[0].totalBase), 5)
})

// [mutation: earlier refunds not counted in the cumulative gross; an unpriced earlier reversal valued at VAT; the fallback note dropped]
test('the cumulative credit note counts earlier refunds at their posted rate, and an unpriced earlier reversal conservatively at no VAT, saying so', async () => {
  // Paid 229 (190 net + 39 VAT). Earlier: line A refunded (120 incl. VAT) and a 10 discount reversal whose code IMS cannot price (counted -10, not -12).
  // Now line B in full (120): 120 - 10 + 120 = 230 > 229.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 229, totalForeign: 229, taxBase: 39, taxForeign: 39, taxRatePercent: 0.2, taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
    refunds: [{ id: 'refund-0', orderId: 'order-1', creditNoteNumber: 'CN-0', externalRefundId: null, reason: 'earlier', totalForeign: 90, totalBase: 90, returnWarehouseId: null, totalsBasis: 'NET' }],
    refundLines: [
      { id: 'rl-0', refundId: 'refund-0', salesOrderLineId: 'line-a', productId: 'product-a', description: 'A', qty: 1, unitPriceForeign: 100, unitPriceBase: 100, totalForeign: 100, totalBase: 100, lineKind: 'sale', accountingTaxType: 'OUTPUT2' },
      { id: 'rl-1', refundId: 'refund-0', salesOrderLineId: null, productId: null, description: 'Order discount', qty: 0, unitPriceForeign: 0, unitPriceBase: 0, totalForeign: -10, totalBase: -10, lineKind: 'discount', accountingTaxType: 'UNPRICED' },
    ] as never,
  })
  const std = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  state.lines[0] = { id: 'line-a', orderId: 'order-1', productId: 'product-a', description: 'A', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: std }
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-b', description: 'B', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: std })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-b', productId: 'product-b', description: 'B', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'second', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /including VAT, would exceed what the order was paid.*highest rate on the order/)
  assert.equal(state.refunds.length, 1)
})

// [mutation: an unpriceable discount reversal valued at the order's VAT rate instead of none]
test('a server-added discount reversal whose posting code cannot be priced is valued at no VAT, so the conservative total is held to what was paid', async () => {
  // One 100 line at 20%, a 10 net discount (VAT 2), paid 108. Default code unknown to the tax table: the reversal counts -10, so 120 - 10 = 110 > 108.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 108, totalForeign: 108, taxBase: 18, taxForeign: 18, taxRatePercent: 0.2, taxRateName: 'Gone', discountAmount: 10 }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
  })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }],
    reason: 'full', creditNotePrefix: 'CN-', ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /The credit note, including VAT, would exceed what the order was paid/)
  assert.equal(state.refunds.length, 0)
})

test('two lines of the same product cannot lend each other units: a line is refunded only up to its own remaining quantity', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 20, taxBase: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget A', qty: 1, totalBase: 10, totalForeign: 10 }
  state.lines.push({ id: 'line-2', orderId: 'order-1', productId: 'product-1', description: 'Widget B', qty: 1, totalBase: 10, totalForeign: 10 })
  const flags = refundSafeguards({ isInternal: false })
  const row = { lineId: 'line-1', productId: 'product-1', description: 'Widget A', qty: 1, totalForeign: 10, totalBase: 10, lineKind: 'sale' as const }
  // Two units against the 1-unit line, in one request.
  const twice = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', lines: [row, row], reason: 'twice', creditNotePrefix: 'CN-', ...flags })
  assert.equal(twice.success, false)
  assert.match(twice.success === false ? twice.error : '', /still refundable on that line/)
  assert.equal(state.refunds.length, 0)
  // And across requests: the line's own earlier refund counts against it, whatever the other line has left.
  const first = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', lines: [row], reason: 'first', creditNotePrefix: 'CN-', ...flags })
  assert.equal(first.success, true, first.success ? '' : first.error)
  const again = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', lines: [row], reason: 'again', creditNotePrefix: 'CN-', ...flags })
  assert.equal(again.success, false)
  assert.equal(state.refunds.length, 1)
})

// [mutation: the caller's productId kept on a validated line, or a differing value accepted]
test('a public refund line takes its product from the locked order line; a forged productId is refused', async () => {
  const flags = refundSafeguards({ isInternal: false })
  for (const forged of [null, 'product-9']) {
    const state = baseState()
    const refused = await createSalesOrderRefund(createClient(state), {
      orderId: 'order-1',
      lines: [{ lineId: 'line-1', productId: forged, description: 'Product 1', qty: 1, totalForeign: 50, totalBase: 50, lineKind: 'sale' }],
      reason: 'forged product', creditNotePrefix: 'CN-', ...flags,
    })
    assert.equal(refused.success, false, String(forged))
    assert.match(refused.success === false ? refused.error : '', /different product/)
    assert.equal(state.refunds.length, 0)
  }
  const ok = baseState()
  const accepted = await createSalesOrderRefund(createClient(ok), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalForeign: 50, totalBase: 50, lineKind: 'sale' }],
    reason: 'honest', creditNotePrefix: 'CN-', ...flags,
  })
  assert.equal(accepted.success, true, accepted.success ? '' : accepted.error)
  assert.equal(ok.refundLines[0].productId, 'product-1')
})

test('an internal price-only refund above the line\'s stored net is refused when the per-target cap is on', async () => {
  const state = baseState({ orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0 }] })
  state.lines[0] = { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 2, totalBase: 50, totalForeign: 50 }
  const over = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 0, totalForeign: 60, totalBase: 60, lineKind: 'sale' }],
    reason: 'inflated',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
  })
  assert.equal(over.success, false)
  assert.match(over.success === false ? over.error : '', /more than it has left to refund/)
  assert.equal(state.refunds.length, 0)
})

test('the shipping charge is a capped target too, and two rows for one target are summed (o3d-w00 Codex r3 #2)', async () => {
  // Shipping has no order line, so it is keyed by lineKind. And the cap aggregates per target first:
  // two rows of £3 against a £5 charge with £4 already credited must fail together even though each
  // would pass alone.
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 126, taxBase: 21, taxRatePercent: 0.2, taxRateName: 'Standard', shippingForeign: 5 }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2 }],
    refunds: [{
      id: 'refund-0', orderId: 'order-1', creditNoteNumber: 'CN-0', externalRefundId: null, reason: 'first',
      totalForeign: 4, totalBase: 4, returnWarehouseId: null, totalsBasis: 'NET',
    }],
    refundLines: [{
      id: 'refund-line-0', refundId: 'refund-0', salesOrderLineId: null, productId: null,
      description: 'Shipping refund', qty: 0, unitPriceForeign: 0, unitPriceBase: 0,
      totalForeign: 4, totalBase: 4, lineKind: 'shipping',
    }],
  })
  state.lines[0] = {
    id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1,
    totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
  }

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: null, productId: null, description: 'Shipping refund', qty: 0, totalForeign: 3, totalBase: 3, lineKind: 'shipping' },
      { lineId: null, productId: null, description: 'Shipping refund', qty: 0, totalForeign: 3, totalBase: 3, lineKind: 'shipping' },
    ],
    reason: 'postage',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
  })

  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /shipping \(6\.00 net\) is more than it has left to refund \(1\.00 net, after earlier refunds\)/)
  assert.equal(state.refunds.length, 1, 'no credit note was created')
})

// ---------------------------------------------------------------------------------------------
// o3d-w00 (Codex r4 #2): the identity the credit note posts under is FENCED to the identity the
// caller converted the operator's gross at.
//
// The hand-recording path divides a GROSS figure by the rate of the identity it expects the refund
// line to carry, and submits the NET. That resolution and this transaction's are two independent
// reads of the tax table and the accounting settings, so an admin remapping a rate, editing a rate,
// or changing the reverse-charge setting in between leaves a credit note posted under an identity
// nobody divided by — a different total from the one that was reconciled.
// ---------------------------------------------------------------------------------------------

/** A coherent taxable order: one line of 100 net at 20% under OUTPUT2, plus 5 of postage. Gross 126. */
function fencedOrderState() {
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 126, taxBase: 21, taxRatePercent: 0.2, taxRateName: 'Standard', shippingForeign: 5 }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2, usedFor: 'SALES' }],
  })
  state.lines[0] = {
    id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget', qty: 1,
    totalBase: 100, totalForeign: 100, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
  }
  return state
}

/** 60.00 gross of widget converted at 20% => 50.00 net, and 6.00 gross of postage => 5.00 net. */
const FENCED_LINES = [
  { lineId: 'line-1', productId: null, description: 'Widget refund', qty: 0, totalForeign: 50, totalBase: 50, lineKind: 'sale' as const },
  { lineId: null, productId: null, description: 'Shipping refund', qty: 0, totalForeign: 5, totalBase: 5, lineKind: 'shipping' as const },
]
const FENCED_IDENTITIES = [
  { lineId: 'line-1', lineKind: 'sale' as const, accountingTaxType: 'OUTPUT2', reverseCharge: false, vatRate: '0.2' },
  { lineId: null, lineKind: 'shipping' as const, accountingTaxType: 'OUTPUT2', reverseCharge: false, vatRate: '0.2' },
]

test('a refund whose posting identity still matches what was converted is created (o3d-w00 Codex r4 #2)', async () => {
  const state = fencedOrderState()
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: FENCED_LINES,
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
    expectedTaxIdentities: FENCED_IDENTITIES,
  })

  assert.equal(result.success, true, 'the fence is not a blanket refusal')
  assert.equal(state.refunds.length, 1)
  assert.deepEqual(
    state.refundLines.map((refundLine) => refundLine.accountingTaxType),
    ['OUTPUT2', 'OUTPUT2'],
    'and the lines really did post under the identity that was fenced',
  )
})

test("a tax rate REMAPPED between the conversion and the posting refuses the credit note (o3d-w00 Codex r4 #2)", async () => {
  // The operator's 60.00 gross was divided by 20% because the widget's rate mapped to OUTPUT2. An
  // admin then moves that rate onto ZERORATEDOUTPUT. The credit note would post 50.00 net under a code
  // the connector grosses at 0% — a 50.00 credit note settling a 60.00 storefront refund, with the
  // park closed as reconciled.
  const state = fencedOrderState()
  state.lines[0].taxRate = { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false }
  state.taxRates = [{ name: 'Zero', accountingTaxType: 'ZERORATEDOUTPUT', active: true, rate: 0, usedFor: 'SALES' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: FENCED_LINES,
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
    expectedTaxIdentities: FENCED_IDENTITIES,
  })

  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /VAT identity of order line line-1 changed/)
  assert.match(result.success === false ? result.error : '', /was OUTPUT2 when the amount was converted/)
  assert.match(result.success === false ? result.error : '', /Nothing has been credited/)
  assert.equal(state.refunds.length, 0, 'no credit note, and the park stays open for a second attempt')
})

test('a tax rate RE-PRICED between the conversion and the posting refuses the credit note (o3d-w00 Codex r4 #2)', async () => {
  // The subtler half: the CODE is untouched, so an identity-only comparison would pass — but OUTPUT2
  // is now worth 5%, so the 50.00 net the operator's 60.00 gross was divided down to would re-gross to
  // 52.50. Checking the code without its price would let this straight through.
  const state = fencedOrderState()
  state.taxRates = [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.05, usedFor: 'SALES' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: FENCED_LINES,
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    enforcePerTargetBalances: true,
    expectedTaxIdentities: FENCED_IDENTITIES,
  })

  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /was OUTPUT2 at 20% when the amount was converted and is OUTPUT2 at 5% now/)
  assert.equal(state.refunds.length, 0)
})

test('an identity IMS can no longer price refuses the credit note (o3d-w00 Codex r4 #2)', async () => {
  // The mapping is gone entirely, or has become ambiguous. Either way the transaction cannot confirm
  // the rate the gross was divided by, and "cannot confirm" is not "unchanged".
  const unmapped = fencedOrderState()
  unmapped.taxRates = []
  const gone = await createSalesOrderRefund(createClient(unmapped), {
    orderId: 'order-1',
    lines: FENCED_LINES,
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    expectedTaxIdentities: FENCED_IDENTITIES,
  })
  // With no active rate of that name the order default no longer resolves either, so the identity
  // itself has moved — which is the same refusal, reported at the first thing that changed.
  assert.equal(gone.success, false)
  assert.match(gone.success === false ? gone.error : '', /VAT identity of/)
  assert.equal(unmapped.refunds.length, 0)

  const ambiguous = fencedOrderState()
  ambiguous.taxRates = [
    { name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2, usedFor: 'SALES' },
    { name: 'EU Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.19, usedFor: 'SALES' },
  ]
  const twoWays = await createSalesOrderRefund(createClient(ambiguous), {
    orderId: 'order-1',
    lines: FENCED_LINES,
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    expectedTaxIdentities: FENCED_IDENTITIES,
  })
  assert.equal(twoWays.success, false)
  assert.match(twoWays.success === false ? twoWays.error : '', /which IMS can no longer price/)
  assert.equal(ambiguous.refunds.length, 0)
})

test('the reverse-charge setting changing between the two reads refuses the credit note (o3d-w00 Codex r4 #2)', async () => {
  // The conversion treated the line as reverse-charged (gross IS net, 50.00 for 50.00) because the
  // swap was configured. The setting is cleared before the posting, so the line would post under its
  // VAT-bearing base code instead and the credit note would come to 60.00 against a 50.00 refund.
  const state = fencedOrderState()
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: true }
  state.taxRates = [
    { name: 'Standard', accountingTaxType: 'OUTPUT2', active: true, rate: 0.2, usedFor: 'SALES' },
    { name: 'EU Reverse Charge', accountingTaxType: 'REVERSECHARGE', active: true, rate: 0, usedFor: 'SALES' },
  ]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: null, description: 'Widget refund', qty: 0, totalForeign: 50, totalBase: 50, lineKind: 'sale' }],
    reason: 'hand-recorded',
    creditNotePrefix: 'CN-',
    // No reverseChargeSalesTaxType in accountingSettings: the swap the caller relied on is gone.
    accountingSettings: { ...accountingSettings, reverseChargeSalesTaxType: '' },
    expectedTaxIdentities: [
      { lineId: 'line-1', lineKind: 'sale', accountingTaxType: 'REVERSECHARGE', reverseCharge: true, vatRate: '0' },
    ],
  })

  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /was REVERSECHARGE \(reverse-charged\) when the amount was converted and is OUTPUT2 \(reverse-charged\) now/)
  assert.equal(state.refunds.length, 0)
})

test('a monetary-only refund on a UNIFORM order posts under the single safe identity, even if the default rate is deactivated (o3d-w00 #5)', async () => {
  // The order default rate is inactive, so the old order-default lookup (active=true) resolved NULL; the
  // identity must instead come from the line relation, which still carries the type.
  const state = baseState({
    orders: [{ ...baseState().orders[0], taxRateName: 'Standard' }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', active: false, rate: 0.2 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 40, lineKind: 'sale' }],
    reason: 'Monetary refund',
    creditNotePrefix: 'CN-',
  })
  assert.equal(result.success, true, 'a uniform order allows the monetary refund even with a deactivated default')
  const line = state.refundLines.find((l) => l.description === 'Monetary refund')
  assert.equal(line?.accountingTaxType, 'OUTPUT2', 'posted under the single safe identity from the line relation')
})

test('a reverse-charge line snapshots the SWAPPED tax type (o3d-w00)', async () => {
  const state = baseState({
    orders: [{ ...baseState().orders[0], totalBase: 100, taxBase: 0, taxRatePercent: 0, taxRateName: 'RC' }],
    taxRates: [{ name: 'RC', accountingTaxType: 'ZERORATEDOUTPUT', active: true, rate: 0 }],
    settings: { reverse_charge_sales_tax_type: 'REVERSECHARGE' },
  })
  state.lines[0].taxRate = { accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true }
  await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Return',
    creditNotePrefix: 'CN-',
    accountingSettings: { ...accountingSettings, reverseChargeSalesTaxType: 'REVERSECHARGE' },
  })

  assert.equal(state.refundLines[0].accountingTaxType, 'REVERSECHARGE', 'reverse-charge swap is captured in the snapshot')
  assert.equal(state.refundLines[0].reverseCharge, true)
})

// ---------------------------------------------------------------------------------------------
// o3d-w00 Codex r7 #1/#2/#4/#5: THE POSTED-VAT FENCE, AT THE WRITER.
//
// Every refund line is stored NET and its credit note is re-grossed by whatever the accounting tax
// code it posts under is worth. r6 checked exactly one caller (the WooCommerce sync's itemised
// SHIPPING route); these exercise the check where it now lives — inside the refund transaction, on the
// operation every entry point funnels through — and on the two targets r6 left open: the itemised SALE
// line, and the chargeback.
// ---------------------------------------------------------------------------------------------

/**
 * An order of ONE line whose own TaxRate carries no accounting code, so its credit note falls back to
 * the ORDER-DEFAULT identity — the substitution the fence exists to catch. `lineTaxForeign` is what the
 * line actually bore; £0 makes it zero-rated goods on a 20%-default order.
 */
function fallsBackToOrderDefaultState(lineTaxForeign: number) {
  const base = baseState()
  const state = baseState({
    orders: [{
      ...base.orders[0],
      totalBase: 10 + lineTaxForeign,
      taxBase: lineTaxForeign,
      taxRatePercent: lineTaxForeign > 0 ? 0.2 : 0,
      taxRateName: 'Standard',
      currency: 'GBP',
      taxForeign: lineTaxForeign,
      shippingForeign: 0,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'product-1',
      description: 'Widget',
      qty: 1,
      totalBase: 10,
      totalForeign: 10,
      taxForeign: lineTaxForeign,
      // A TaxRate row with NO accounting code: refund-service falls through to the order default for it,
      // exactly as the invoice did.
      taxRate: { accountingTaxType: null, reverseCharge: false },
    }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', rate: 0.2, active: true, usedFor: 'SALES' }],
  })
  return state
}

const ITEMISED_SALE_REFUND = {
  lineId: 'line-1',
  productId: 'product-1',
  description: 'Widget',
  qty: 1,
  totalForeign: 10,
  totalBase: 10,
  lineKind: 'sale' as const,
}

test('an ITEMISED SALE refund whose credit note would restate VAT is refused (o3d-w00 Codex r7 #1)', async () => {
  // £10.00 of zero-rated goods returned. The line's own tax rate carries no accounting code, so the
  // credit note posts under the order default (OUTPUT2, 20%) and comes to £12.00 — against a £10.00
  // storefront refund that reconciled to the penny. r6 caught this for postage and left it here.
  const state = fallsBackToOrderDefaultState(0)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    // The VAT WooCommerce STATES it returned on this line: none. Restating a stated figure needs no
    // tax-code mapping of its own, which is why the route can be checked at all.
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8801,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.quarantine, true, 'a deliberate, non-transient refusal')
  const error = result.success === false ? result.error : ''
  assert.match(error, /returned 10\.00 of the customer's money/)
  assert.match(error, /credit note would come to 12\.00/)
  // A storefront refund is money that has ALREADY left, so the message must not read as "try again".
  assert.match(error, /do NOT issue another storefront refund/)
  // The line's OWN rate is 0%: the cause is an unmapped tax code, so the old remedy stays (the stated-VAT wording is not used).
  assert.match(error, /Map this line's tax rate to an accounting tax code/)
  assert.doesNotMatch(error, /stated no VAT/)
  assert.equal(state.refunds.length, 0, 'nothing was created')
  assert.equal(state.refundLines.length, 0)
})

test('COUPON DISCOUNT SHAPE: a refund of an order whose invoice is in the new shape (queued, posted or HELD) is raised, not refused; only an order whose invoice rows disagree is refused and parked', async () => {
  const input = {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8811,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero' as const,
    creditNotePostingEnabled: true,
  }
  const stampedRow = { id: 'inv-row', connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'order-1', status: 'PENDING', payload: { lines: [], _couponDiscountToAccount: true, discountAccountCode: '220' } }
  // Not yet posted and no accountingInvoiceId: the stamped create row decides, and the refund PROCEEDS (it takes the new shape at hand-off).
  const queued = fallsBackToOrderDefaultState(0)
  queued.accountingSyncLogs = [stampedRow]
  const proceeds = await createSalesOrderRefund(createClient(queued), input)
  assert.doesNotMatch(proceeds.success === false ? proceeds.error : '', /coupon discount|not raised/)
  // A HELD invoice (shoppingSyncLog, no accounting row yet) is the same: the refund is raised and takes the shape the hold will post with.
  const held = fallsBackToOrderDefaultState(0)
  held.heldInvoices = [{ entityId: 'order-1', stamped: true }]
  const heldResult = await createSalesOrderRefund(createClient(held), { ...input, externalRefundId: 8813 })
  assert.doesNotMatch(heldResult.success === false ? heldResult.error : '', /coupon discount|not raised/)
  // A stamped invoice beside an UNSTAMPED one that also stands: nothing says which shape the refund takes. Refused, parked, nothing created.
  const disagree = fallsBackToOrderDefaultState(0)
  disagree.accountingSyncLogs = [stampedRow, { id: 'plain', connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'order-1', status: 'PENDING', payload: { lines: [] } }]
  const refused = await createSalesOrderRefund(createClient(disagree), { ...input, externalRefundId: 8814 })
  assert.equal(refused.success, false)
  assert.equal(refused.success === false && refused.quarantine, true)
  assert.match(refused.success === false ? refused.error : '', /The refund was not raised: .*Settle the one that did not post/)
  assert.match(refused.success === false ? refused.error : '', /do NOT issue another storefront refund/)
  assert.equal(disagree.refunds.length, 0, 'nothing was created')
  // No stamp anywhere: the netted order proceeds exactly as before.
  const netted = fallsBackToOrderDefaultState(0)
  const passed = await createSalesOrderRefund(createClient(netted), { ...input, externalRefundId: 8812 })
  assert.doesNotMatch(passed.success === false ? passed.error : '', /coupon discount|not raised/)
})

test('a line whose OWN rate is 20% that the source states 0 VAT on is refused naming the missing stated VAT, not a tax-code mapping', async () => {
  const state = fallsBackToOrderDefaultState(2)
  ;(state.lines[0] as { taxRate: unknown }).taxRate = { accountingTaxType: null, reverseCharge: false, rate: 0.2 }
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8803,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  const error = result.success === false ? result.error : ''
  assert.match(error, /stated no VAT on this line/)
  assert.doesNotMatch(error, /Map this line's tax rate/)
})

test('the same line at the rate its credit will post at is recorded (o3d-w00 Codex r7 #1)', async () => {
  // The mirror image, and the one a fence that simply refused unmapped lines would have blocked: £10.00
  // of goods that DID bear the £2.00 of VAT the order default is worth. 10.00 + 2.00 against
  // 10.00 x 1.2 is 12.00 against 12.00, so there is nothing to refuse.
  const state = fallsBackToOrderDefaultState(2)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 2 }],
    reason: 'Customer return',
    externalRefundId: 8802,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, true)
  assert.equal(state.refundLines[0].accountingTaxType, 'OUTPUT2')
})

test('a SMALL itemised sale refund is not refused for being small (o3d-w00 Codex r7 #1)', async () => {
  // £2.00 of goods bearing £0.40 is an entirely ordinary 20% line, but two figures rounded to the penny
  // leave its DERIVED rate uncertain by 0.3pp — past the cap a DIVIDED gross needs. Asking the writer's
  // fence to pin the rate down would quarantine it, and the remedy that quarantine names (record it by
  // hand against the same line) refuses for the identical reason: a refusal with nothing anyone can do.
  // In money there is no uncertainty worth the name, which is why the fence compares totals.
  const state = fallsBackToOrderDefaultState(0.4)
  state.orders[0].totalBase = 2.4
  state.orders[0].taxBase = 0.4
  state.orders[0].taxForeign = 0.4
  state.lines[0].totalBase = 2
  state.lines[0].totalForeign = 2
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, totalForeign: 2, totalBase: 2, chargedTaxForeign: 0.4 }],
    reason: 'Customer return',
    externalRefundId: 8803,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, true, 'a £2.00 line at 20% records')

  // And the tolerance bought nothing: the SAME small line zero-rated against the same 20% code is still
  // 2.00 against 2.40, and is still refused.
  const zeroRated = fallsBackToOrderDefaultState(0)
  zeroRated.orders[0].totalBase = 2
  zeroRated.lines[0].totalBase = 2
  zeroRated.lines[0].totalForeign = 2
  const refused = await createSalesOrderRefund(createClient(zeroRated), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, totalForeign: 2, totalBase: 2, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8804,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(refused.success, false)
  assert.match(refused.success === false ? refused.error : '', /credit note would come to 2\.40/)
})

test('an itemised sale line that matched no IMS line is checked against the STATED VAT (o3d-w00 Codex r7 #1)', async () => {
  // An unlinked sale amount posts under the order's single safe identity, and the only record of what
  // the ORDER's goods bore says 20% — so a fence reading the order aggregate would wave this through.
  // WooCommerce states that THIS refund returned £10.00 bearing nothing, and that statement is the only
  // thing that can price a line IMS never matched. It is what has to be restated, and it is refused.
  const base = baseState()
  const state = baseState({
    orders: [{
      ...base.orders[0],
      totalBase: 120, taxBase: 20, taxRatePercent: 0.2, taxRateName: 'Standard',
      currency: 'GBP', taxForeign: 20, shippingForeign: 0,
    }],
    lines: [{
      id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget',
      qty: 1, totalBase: 100, totalForeign: 100, taxForeign: 20,
      taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
    }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', rate: 0.2, active: true, usedFor: 'SALES' }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{
      lineId: null, productId: null, description: 'Unmatched item', qty: 0,
      totalForeign: 10, totalBase: 10, lineKind: 'sale', chargedTaxForeign: 0,
    }],
    reason: 'Customer return',
    externalRefundId: 8805,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /credit note would come to 12\.00/)
})

test('with no credit note being posted the fence does not run (o3d-w00 Codex r8 #6)', async () => {
  // The fence protects a CREDIT NOTE. With none being posted nothing re-grosses the stored net lines,
  // so there is no total that could disagree — and refusing would strand every refund on a store that
  // posts no credit notes and therefore maps no accounting tax codes at all: a refusal with nothing for
  // anyone to fix. This is the gate, stated so a change to it is visible.
  const state = fallsBackToOrderDefaultState(0)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8806,
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
})

test('an ACTIVE connector that posts no credit notes does not arm the fence (o3d-w00 Codex r8 #6)', async () => {
  // r7 gated on the accounting PLUGIN being enabled, which is a different question from whether a
  // credit note will be posted: both connector queues no-op when the connector's sync is switched off
  // or its CREDIT_NOTE type is set to `off`. A store in that state has a live Xero plugin and no ledger
  // entry to be wrong about, so the same refund that is quarantined above must record cleanly here —
  // otherwise the fence quarantines refunds for a tax mapping the store has no reason to keep, and the
  // quarantine's remedy asks an operator to fix something that affects nothing.
  const state = fallsBackToOrderDefaultState(0)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8807,
    creditNotePrefix: 'CN-',
    // The plugin IS active — it still scopes the prior-reversal guard — but CREDIT_NOTE posting is off.
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: false,
  })

  assert.equal(result.success, true, 'no credit note will post, so there is no credit-note total to fence')
  assert.equal(state.refunds.length, 1)
})

/**
 * o3d-w00 (Codex r8 #1): an order of MANY small lines, each mapped to a 20% code and each charged at
 * 19% — a rate the storefront applied and the accounting code does not carry. On a £1.00 line the two
 * differ by exactly one penny, which is the per-leg tolerance to the last digit, so no leg is refusable
 * on its own however many there are.
 */
function manySmallLinesState(count: number, chargedTaxPerLine: number) {
  const base = baseState()
  const lines = Array.from({ length: count }, (unused, index) => ({
    id: `line-${index + 1}`,
    orderId: 'order-1',
    productId: `product-${index + 1}`,
    description: `Trinket ${index + 1}`,
    qty: 1,
    totalBase: 1,
    totalForeign: 1,
    taxForeign: chargedTaxPerLine,
    taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
  }))
  return baseState({
    orders: [{
      ...base.orders[0],
      totalBase: count * (1 + chargedTaxPerLine),
      taxBase: count * chargedTaxPerLine,
      taxRatePercent: 0.19,
      taxRateName: 'Standard',
      currency: 'GBP',
      taxForeign: count * chargedTaxPerLine,
      shippingForeign: 0,
    }],
    lines,
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', rate: 0.2, active: true, usedFor: 'SALES' }],
  })
}

const trinketRefund = (count: number) => Array.from({ length: count }, (unused, index) => ({
  lineId: `line-${index + 1}`,
  productId: `product-${index + 1}`,
  description: `Trinket ${index + 1}`,
  qty: 1,
  totalForeign: 1,
  totalBase: 1,
  lineKind: 'sale' as const,
}))

test('a refund whose legs each pass but whose TOTAL does not is refused (o3d-w00 Codex r8 #1)', async () => {
  // The premise first: one of these lines records cleanly, because a penny is exactly what the per-leg
  // tolerance allows and the whole point of allowing it is that a penny is what rounding looks like.
  const single = await createSalesOrderRefund(createClient(manySmallLinesState(100, 0.19)), {
    orderId: 'order-1',
    lines: trinketRefund(1),
    reason: 'Customer return',
    externalRefundId: 8901,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(single.success, true, 'no single leg is refusable — that is what makes the sum invisible')

  // Now the whole refund. 100 lines of £1.00 that returned £119.00 of the customer's money, against a
  // credit note that would come to £120.00. Every leg passed; the credit note is a pound over.
  const state = manySmallLinesState(100, 0.19)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: trinketRefund(100),
    reason: 'Customer return',
    externalRefundId: 8902,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.quarantine, true, 'deliberate and non-transient')
  const error = result.success === false ? result.error : ''
  assert.match(error, /returned 119\.00 of the customer's money across 100 parts/)
  assert.match(error, /would come to 120\.00/)
  assert.match(error, /do NOT issue another storefront refund/)
  assert.equal(state.refunds.length, 0, 'nothing was created')
})

test('a hundred legs that merely round awkwardly are still recorded (o3d-w00 Codex r8 #1)', async () => {
  // The refusal above must not be "many lines". £1.00 bearing £0.20 is a plain 20% line; a hundred of
  // them agree with the code they post under exactly, and a hundred more that round the other way
  // (£1.00 of VAT on £4.99, a real 20% line WooCommerce quantised up from £0.998) stay inside the
  // rounding they actually carry. A fence that refused these would refuse ordinary imported orders.
  const exact = await createSalesOrderRefund(createClient(manySmallLinesState(100, 0.2)), {
    orderId: 'order-1',
    lines: trinketRefund(100),
    reason: 'Customer return',
    externalRefundId: 8903,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(exact.success, true)

  const rounded = manySmallLinesState(100, 1)
  for (const salesLine of rounded.lines) {
    salesLine.totalBase = 4.99
    salesLine.totalForeign = 4.99
  }
  rounded.orders[0].totalBase = 599
  const roundedResult = await createSalesOrderRefund(createClient(rounded), {
    orderId: 'order-1',
    lines: trinketRefund(100).map((refundLine) => ({ ...refundLine, totalForeign: 4.99, totalBase: 4.99 })),
    reason: 'Customer return',
    externalRefundId: 8904,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(roundedResult.success, true, '4.99 x 1.2 = 5.988, and WooCommerce sent 5.99')
})

/**
 * A chargeback fixture: £100.00 of goods bearing £20.00 under their OWN code, and £10.00 of postage
 * bearing £2.00 under the ORDER DEFAULT — the identity the invoice posted shipping under. Shipping's
 * VAT is stored in no column of its own, so it is the £2.00 the order records over and above its lines.
 */
function chargebackState(orderDefaultRate: number, overrides: Partial<Order> = {}) {
  const base = baseState()
  return baseState({
    orders: [{
      ...base.orders[0],
      totalBase: 132, taxBase: 22, taxRatePercent: 0.2, taxRateName: 'Standard',
      currency: 'GBP', taxForeign: 22, shippingForeign: 10,
      ...overrides,
    }],
    lines: [{
      id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget',
      qty: 2, totalBase: 100, totalForeign: 100, taxForeign: 20,
      taxRate: { accountingTaxType: 'OUTPUTGOODS', reverseCharge: false },
    }],
    taxRates: [
      { name: 'Standard', accountingTaxType: 'OUTPUT2', rate: orderDefaultRate, active: true, usedFor: 'SALES' },
      { name: 'Goods', accountingTaxType: 'OUTPUTGOODS', rate: 0.2, active: true, usedFor: 'SALES' },
    ],
  })
}

// o3d-w00 (Codex r8 #5): the lines PRODUCTION emits, not a hand-written approximation of them.
// raiseChargebackForReversedOrder builds its refund through buildChargebackRefundLines, so a fixture
// that omits a leg the builder emits tests a shape that never reaches the writer — which is how the
// r7 "discount makes the shipping leg inseparable" test came to assert on a chargeback carrying no
// discount line at all.
const chargebackLines = (discountBase?: number) => buildChargebackRefundLines({
  lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Widget', qty: 2, totalBase: 100 }],
  shipping: { totalBase: 10 },
  discount: discountBase != null ? { totalBase: discountBase } : undefined,
})
const CHARGEBACK_LINES = chargebackLines()

test('a chargeback posted at the rates the invoice used is raised (o3d-w00 Codex r7 #2)', async () => {
  const state = chargebackState(0.2)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: CHARGEBACK_LINES,
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    chargeback: true,
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, true, 'an unchanged tax configuration reverses symmetrically')
  assert.equal(state.refundLines.find((line) => line.lineKind === 'shipping')?.accountingTaxType, 'OUTPUT2')
})

test('a chargeback raised after the order-default RATE was edited is refused (o3d-w00 Codex r7 #2)', async () => {
  // The symmetry argument for leaving the chargeback unchecked was that the invoice posts shipping under
  // the order default and the reversal unwinds it under the same default, so whatever that code is worth
  // the two cancel. They cancel only while the tax configuration is UNCHANGED. Here an admin has edited
  // the rate mapped to OUTPUT2 from 20% to 5% since the sale — the mutability this branch has already
  // established (Codex r4 #1) — so the credit note would unwind £10.50 of postage against the £12.00 the
  // invoice charged, and the whole reversal is refused rather than posted at the new rate.
  const state = chargebackState(0.05)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: CHARGEBACK_LINES,
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    chargeback: true,
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  const error = result.success === false ? result.error : ''
  assert.match(error, /The refunded shipping returned 12\.00 of the customer's money/)
  assert.match(error, /credit note would come to 10\.50/)
  // Not a storefront refund, so it must NOT claim money has already left the business.
  assert.doesNotMatch(error, /storefront/)
  assert.equal(state.refunds.length, 0, 'no chargeback row, so the poller holds paidAt and re-attempts')
  // The goods leg was untouched by the edit and is not what refused it — the shipping leg is, and the
  // remedy named is the SHIPPING one (the order's default rate), not "map this line's tax rate".
  assert.match(error, /refunded shipping/)
  assert.match(error, /Shipping posts under the ORDER's default VAT identity/)
})

test("a discounted chargeback's shipping and discount legs are checked TOGETHER (o3d-w00 Codex r8 #5)", async () => {
  // r7 left both legs unchecked on this order and stated the gap as a decision: shipping's residue is
  // `shipping VAT − discount VAT` when createSalesOrder wrote the totals, and neither figure can be
  // read out of the mixture. True of either leg ALONE — and the automatic chargeback does not raise
  // either alone. buildChargebackRefundLines emits BOTH, both under the order default, so their
  // combined net is exactly the amount that residue is the VAT of, and the pair is checkable.
  //
  // £10.00 of postage at 20% (£2.00) less a £4.00 order discount at 20% (£0.80) leaves the £1.20 the
  // order records over and above its lines. The reversal posts 10.00 − 4.00 = 6.00 net under the order
  // default; at 20% that unwinds 7.20, which is what the invoice charged for the pair.
  const discounted = (orderDefaultRate: number, overrides: Partial<Order> = {}) => chargebackState(orderDefaultRate, {
    discountAmount: 4,
    // £20.00 of line VAT plus the £1.20 residue.
    taxForeign: 21.2,
    taxBase: 21.2,
    ...overrides,
  })

  const unchanged = await createSalesOrderRefund(createClient(discounted(0.2)), {
    orderId: 'order-1',
    lines: chargebackLines(4),
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    chargeback: true,
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(unchanged.success, true, 'an unchanged tax configuration reverses symmetrically')

  // The same admin edit r7 established the chargeback is NOT immune to (OUTPUT2 20% → 5%). The pair
  // would unwind 6.00 x 1.05 = 6.30 against the 7.20 the invoice charged, and is refused.
  const edited = await createSalesOrderRefund(createClient(discounted(0.05)), {
    orderId: 'order-1',
    lines: chargebackLines(4),
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    chargeback: true,
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(edited.success, false)
  const error = edited.success === false ? edited.error : ''
  assert.match(error, /reversed shipping and order discount together/)
  assert.match(error, /returned 7\.20 of the customer's money/)
  assert.match(error, /credit note would come to 6\.30/)
})

test("a discounted chargeback's legs are NOT combined when the discount's VAT was never in the total (o3d-w00 Codex r8 #5)", async () => {
  // The combination is only sound for a writer that nets the order discount's VAT off the same total.
  // The WooCommerce importer does not — it sums the components, and Woo allocates coupon money INTO the
  // line totals (Codex r6 #3) — so there the residue is shipping's VAT ALONE, the shipping leg is
  // checked on its own, and the discount leg's VAT was never in the order's total to be checked
  // against. Same numbers, different provenance, different (and still correct) answer.
  const wooState = chargebackState(0.05, { discountAmount: 4, shoppingConnectors: ['woocommerce'] })
  const wooResult = await createSalesOrderRefund(createClient(wooState), {
    orderId: 'order-1',
    lines: chargebackLines(4),
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    chargeback: true,
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(wooResult.success, false)
  const error = wooResult.success === false ? wooResult.error : ''
  // The SHIPPING leg alone: £10.00 of postage bearing the £2.00 residue, against 10.00 x 1.05.
  assert.match(error, /The refunded shipping returned 12\.00 of the customer's money/)
  assert.match(error, /credit note would come to 10\.50/)
})

test('a public caller cannot state the VAT the fence checks against (o3d-w00 Codex r7 #1/#4)', async () => {
  // chargedTaxForeign REPLACES the order's own snapshot, so a forged value would wave a divergent credit
  // note straight through. createRefund (app/actions/sales.ts) strips it from a non-internal caller —
  // this is the writer half: the fence must act on it when it IS supplied, which is what makes stripping
  // it upstream load-bearing rather than decorative.
  const state = fallsBackToOrderDefaultState(0)
  const forged = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    // "This £10.00 bore £2.00" — false, the line's own snapshot says it bore nothing.
    lines: [{ ...ITEMISED_SALE_REFUND, chargedTaxForeign: 2 }],
    reason: 'Customer return',
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(forged.success, true, 'a stated figure is believed — which is why only internal callers may state one')

  const honest = await createSalesOrderRefund(createClient(fallsBackToOrderDefaultState(0)), {
    orderId: 'order-1',
    lines: [ITEMISED_SALE_REFUND],
    reason: 'Customer return',
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(honest.success, false, "and without one the line's OWN money is what it is checked against")
  assert.match(honest.success === false ? honest.error : '', /credit note would come to 12\.00/)
})

test('createSalesOrderRefund converts refund totals from base to foreign currency', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 2,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.equal(state.refunds[0].totalForeign, 100)
  assert.equal(state.refundLines[0].totalForeign, 100)
  assert.equal(state.refundLines[0].unitPriceForeign, 100)
})

test('createSalesOrderRefund rejects stock returns before shipment', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.deepEqual(result, {
    success: false,
    error: 'Cannot return refunded stock before the order has shipped',
  })
  assert.equal(state.refunds.length, 0)
  assert.equal(state.movements.length, 0)
})

test('createSalesOrderRefund rejects stock returns for packed shipments', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'PACKING',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'PACKED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: null,
      cogsBatchAmount: null,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.deepEqual(result, {
    success: false,
    error: 'Cannot return refunded stock before the order has shipped',
  })
  assert.equal(state.refunds.length, 0)
  assert.equal(state.movements.length, 0)
})

test('createSalesOrderRefund refuses a stock return whose shipped units have no cost on record', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 2, costLayerSnapshot: [] }],
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })
  // o3d-hqvrp.32: the shipment has no cost on record (empty snapshot, no dispatch CogsEntry rows), so the
  // operator's return is REFUSED up front, naming why, instead of restocking costless units and leaving the
  // accounting to fail later. Nothing is committed.
  assert.equal(result.success, false)
  assert.match(result.success ? '' : result.error, /cost of the shipped units is not on record/)
  assert.equal(state.refunds.length, 0)
  assert.equal(state.movements.length, 0)
  assert.equal(state.stockLevels.length, 0)
})

test('createSalesOrderRefund rejects refund quantities beyond remaining order quantity', async () => {
  const state = baseState({
    refunds: [{
      id: 'prior-refund',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: null,
      totalForeign: 50,
      totalBase: 50,
      returnWarehouseId: null,
    }],
    refundLines: [{
      id: 'prior-refund-line',
      refundId: 'prior-refund',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 25,
      unitPriceBase: 25,
      totalForeign: 50,
      totalBase: 50,
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 25 }],
    reason: 'Duplicate',
    creditNotePrefix: 'CN-',
  })

  assert.deepEqual(result, {
    success: false,
    error: 'Refund qty 1 for product product-1 exceeds remaining refundable qty 0.00',
    // an over-quantity refusal is a quarantine outcome (the shop-originated caller parks the refund for an operator)
    quarantine: true,
  })
})

test('createSalesOrderRefund rejects manual kit component refunds', async () => {
  const state = baseState({
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'kit-1',
      description: 'Kit 1',
      qty: 1,
      totalBase: 100,
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'component-1', description: 'Component 1', qty: 1, totalBase: 50 }],
    reason: 'Wrong item',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.error.includes('kit component'), true)
})

test('createSalesOrderRefund stages COGS reversal and returns shipped stock from snapshots', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(state.movements[0].productId, 'product-1')
  assert.equal(state.movements[0].qty, 1)
  assert.equal(state.movements[0].referenceType, 'SalesOrderRefund')
  assert.equal(state.movements[0].referenceId, 'refund-1')
  assert.equal(state.movements[0].idempotencyKey, 'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-returns:product:product-1')
  assert.equal(state.stockLevels[0].quantity, 1)
  assert.equal(findReturnCostLayer(state).unitCostBase, '10.000000')
  assert.equal(result.success && result.accountingSyncs[0].type, 'COGS_REVERSAL')
})

test('createSalesOrderRefund chargeback mode suppresses COGS reversal AND restock (scjz.70)', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Payment reversed (chargeback)',
    // A warehouse is supplied to prove the chargeback suppresses restock regardless.
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
    chargeback: true,
  })

  assert.equal(result.success, true)
  // No COGS reversal — cost is kept as a loss.
  assert.equal(
    result.success && result.accountingSyncs.some((s) => s.type === 'COGS_REVERSAL'),
    false,
  )
  // No inventory restock — the customer keeps the goods.
  assert.equal(result.success && result.returnedRows.length, 0)
  assert.equal(state.movements.length, 0)
  // The refund is recorded as a chargeback that staged NO reversal (fully shipped →
  // credit-note-only), so the accounting evidence checks exempt it durably (scjz.71).
  assert.equal(state.refunds[0]?.chargeback, true)
  assert.equal(state.refunds[0]?.reversalStaged, false)
})

// ---------------------------------------------------------------------------
// o3d-6oyu.18 — concurrent double-reversal guard.
//
// A Xero payment removal and a WooCommerce refund can land inside one poll cycle.
// Both credit-note paths pre-check "has this order already been reversed?" OUTSIDE
// the refund transaction, so neither sees the other's uncommitted row and both post
// a credit note. The authoritative guard is re-taken inside the refund transaction,
// under pg_advisory_xact_lock + the sales_orders row lock, where the loser blocks
// until the winner COMMITS and then reads its row.
//
// These two tests pin the DECISION (both orderings) against the same in-memory
// client the rest of this suite uses. They cannot prove the LOCKING — the mock's
// $transaction is not concurrent and its statements never block. That half needs a
// real Postgres and lives in tests/concurrency/refund-chargeback-race.concurrent.test.ts.
// ---------------------------------------------------------------------------

function reversalRaceState(): State {
  return baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: 'WC-1001',
      orderNumber: null,
      status: 'SHIPPED',
      fxRateToBase: 1,
      // Gross (VAT-inclusive) order total. The chargeback's NET lines (£100) plus a small
      // WC refund still fit under it, which is precisely why the refund-total cap does not
      // catch this race and an explicit conflict guard is needed.
      totalBase: 120,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
}

test('o3d-6oyu.18: WC refund commits first → the poller chargeback is refused as prior-refund, not double-credited', async () => {
  const state = reversalRaceState()
  // The WooCommerce refund webhook won the race: its row is COMMITTED by the time the
  // chargeback transaction takes the order lock, even though it was invisible to
  // raiseChargebackForReversedOrder's pre-check.
  state.refunds.push({
    id: 'refund-wc',
    orderId: 'order-1',
    creditNoteNumber: 'CN-0001',
    externalRefundId: 7001,
    reason: 'WooCommerce refund',
    totalForeign: 10,
    totalBase: 10,
    returnWarehouseId: null,
    chargeback: false,
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    accountingSettings,
    chargeback: true,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.conflict, 'prior-refund')
  assert.match(result.success === false ? result.error : '', /CN-0001/)
  // The decisive assertion: exactly ONE credit note exists for the order.
  assert.equal(state.refunds.length, 1)
  assert.equal(state.refunds[0]?.id, 'refund-wc')
})

test('o3d-6oyu.18: chargeback commits first → the WC refund is refused as prior-chargeback, not double-credited', async () => {
  const state = reversalRaceState()
  // The payment poller won the race: its chargeback already unwound the WHOLE remaining
  // order, so the Woo-side refund arriving after must not add a second credit note.
  state.refunds.push({
    id: 'refund-chargeback',
    orderId: 'order-1',
    creditNoteNumber: 'CN-0009',
    externalRefundId: null,
    reason: 'Payment reversed (chargeback)',
    totalForeign: 100,
    totalBase: 100,
    returnWarehouseId: null,
    chargeback: true,
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 10 }],
    reason: 'WooCommerce refund',
    externalRefundId: 7001,
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.conflict, 'prior-chargeback')
  assert.match(result.success === false ? result.error : '', /CN-0009/)
  assert.equal(state.refunds.length, 1)
  assert.equal(state.refunds[0]?.id, 'refund-chargeback')
})

test('o3d-6oyu.18: an ordinary partial refund on an order with prior NON-chargeback refunds is untouched', async () => {
  // The guard must not turn legitimate stacked partial refunds into conflicts — only a
  // prior CHARGEBACK blocks an ordinary refund.
  //
  // totalsBasis MUST be set here (o3d-w00/o3d-n8p): a NULL-basis prior refund is legacy/unknown
  // and now fails closed on its own, which would make this test pass for the wrong reason — it
  // would be asserting the basis guard rather than the chargeback guard it is named for.
  const state = reversalRaceState()
  state.refunds.push({
    id: 'refund-wc-1',
    orderId: 'order-1',
    creditNoteNumber: 'CN-0001',
    externalRefundId: 7001,
    reason: 'WooCommerce refund',
    totalForeign: 10,
    totalBase: 10,
    returnWarehouseId: null,
    chargeback: false,
    totalsBasis: 'NET',
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 10 }],
    reason: 'WooCommerce refund',
    externalRefundId: 7002,
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(state.refunds.length, 2)
})

test('createSalesOrderRefund reverses kit COGS in component units, not kit units', async () => {
  // scjz.20: refund qty is in KIT units but cost-layer snapshots are in COMPONENT
  // units. A 1:2 kit refunded for 3 kits must reverse 3 * 2 = 6 component units of
  // basis (£60), not 3 (£30). Refund only the fully-shipped portion to isolate the
  // shipment-cost conversion.
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 150,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 150,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 60,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'kit-1',
      description: 'Kit',
      qty: 3,
      totalBase: 150,
    }],
    productGraph: {
      'kit-1': {
        type: 'KIT',
        productComponents: [{
          componentId: 'comp-1',
          qty: 2,
          component: { sku: 'COMP-1', type: 'SIMPLE', oversellAllowed: false },
        }],
      },
    },
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 150,
      cogsBatchAmount: 60,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        productId: 'comp-1',
        qty: 6,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 6, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'comp-1', poLineId: 'po-line-1', receivedQty: 6, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'kit-1', description: 'Kit', qty: 3, totalBase: 150 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  // 3 kits * 2 components = 6 component units of basis at £10 = £60 reversed.
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '6.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  // Returned stock is restocked in component units against the component product.
  assert.equal(state.movements[0].productId, 'comp-1')
  assert.equal(state.movements[0].qty, 6)
  assert.equal(result.success && result.accountingSyncs[0].type, 'COGS_REVERSAL')
})

test('createSalesOrderRefund replays external refunds without duplicate stock side effects', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  const input = {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'WooCommerce refund replay',
    returnWarehouseId: 'warehouse-returns',
    externalRefundId: 12345,
    creditNotePrefix: 'CN-',
    accountingSettings,
  }

  const first = await createSalesOrderRefund(createClient(state), input)
  assert.equal(first.success, true)
  const movementCount = state.movements.length
  const costLayerCount = state.costLayers.length
  const refundCount = state.refunds.length
  const refundLineCount = state.refundLines.length
  const stockQty = state.stockLevels[0]?.quantity

  const second = await createSalesOrderRefund(createClient(state), input)

  assert.equal(second.success, true)
  assert.equal(second.success && first.success && second.createdRefund.id, first.success && first.createdRefund.id)
  assert.deepEqual(second.success && second.accountingSyncs, [])
  assert.deepEqual(second.success && second.returnedRows, [])
  assert.equal(state.movements.length, movementCount)
  assert.equal(state.costLayers.length, costLayerCount)
  assert.equal(state.refunds.length, refundCount)
  assert.equal(state.refundLines.length, refundLineCount)
  assert.equal(state.stockLevels[0]?.quantity, stockQty)
})

test('replaying a monetary-only external refund reconstructs lineKind=sale from the snapshot, not shipping (o3d-w00 #4)', async () => {
  // A duplicate WooCommerce delivery hits the external-refund replay query, which used to re-infer the
  // kind from salesOrderLineId (null => shipping) — re-posting a monetary 'sale' as shipping. It must now
  // reconstruct from the PERSISTED lineKind instead.
  const state = baseState()
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false } // uniform: monetary refund allowed
  const input = {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Goodwill refund', qty: 0, totalBase: 30, lineKind: 'sale' as const }],
    reason: 'Goodwill',
    externalRefundId: 55555,
    creditNotePrefix: 'CN-',
    accountingSettings,
  }
  const first = await createSalesOrderRefund(createClient(state), input)
  assert.equal(first.success, true)

  const replay = await createSalesOrderRefund(createClient(state), input)
  assert.equal(replay.success, true)
  const line = replay.success ? replay.createdRefundLines.find((l) => l.description === 'Goodwill refund') : undefined
  assert.ok(line, 'the monetary-only line is present in the replay')
  assert.equal(line?.productId, null, 'null-product line (the shape that inferred as shipping)')
  assert.equal(line?.lineKind, 'sale', 'the replay uses the persisted kind, not the shipping inference')
})

test('createSalesOrderRefund reconstructs legacy shipment snapshots from COGS entries', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: null,
      }],
    }],
    movements: [{
      id: 'dispatch-movement-1',
      productId: 'product-1',
      qty: 2,
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      idempotencyKey: 'SALE_DISPATCH:shipmentLine:shipment-line-1',
    }],
    cogsEntries: [{
      movementId: 'dispatch-movement-1',
      costLayerId: 'layer-1',
      qty: 2,
      unitCostBase: 10,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(result.success && result.accountingWarning, undefined)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(findCogsReversalInventoryLine(result).debit, 10)
  const refundMovement = state.movements.find((movement) => movement.referenceType === 'SalesOrderRefund')
  assert.ok(refundMovement, 'expected refund return movement')
  assert.equal(refundMovement.qty, 1)
  assert.equal(findReturnCostLayer(state).unitCostBase, '10.000000')
})

// 6oyu.5: after a post-dispatch landed-cost revaluation, updateSnapshotsForCost-
// LayerChange rewrites the shipment snapshot AND cogsBatchAmount to the CURRENT
// layer cost (£12), so the snapshot can NOT be the posted basis (scjz.19). The
// immutable CogsEntry dispatch rows (£10) are. The refund must reverse £10 (posted)
// and re-enter the returned stock at £10 — the +£2 revaluation delta stays in COGS.
test('createSalesOrderRefund reverses originally-posted COGS after an UPWARD landed-cost revaluation (6oyu.5)', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      // Revaluation mutated the snapshot AND cogsBatchAmount to the current £12.
      cogsBatchAmount: 24,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 12 }],
      }],
    }],
    // Immutable dispatch COGS: posted at £10/unit.
    movements: [{
      id: 'dispatch-movement-1',
      productId: 'product-1',
      qty: 2,
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      idempotencyKey: 'SALE_DISPATCH:shipmentLine:shipment-line-1',
    }],
    cogsEntries: [{
      movementId: 'dispatch-movement-1',
      costLayerId: 'layer-1',
      qty: 2,
      unitCostBase: 10,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 12 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return after revaluation',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(
    findReturnCostLayer(state).unitCostBase,
    '10.000000',
    'return layer should re-enter at the originally-posted cost, not the revalued layer cost',
  )
  assert.equal(findCogsReversalInventoryLine(result).debit, 10)
  const sync = findCogsReversalSync(result)
  assert.equal((sync.payload as { _cogsReversalBase?: number })._cogsReversalBase, 10)
})

test('createSalesOrderRefund reverses originally-posted COGS after a DOWNWARD landed-cost revaluation (6oyu.5)', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 16,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 8 }],
      }],
    }],
    movements: [{
      id: 'dispatch-movement-1',
      productId: 'product-1',
      qty: 2,
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      idempotencyKey: 'SALE_DISPATCH:shipmentLine:shipment-line-1',
    }],
    cogsEntries: [{
      movementId: 'dispatch-movement-1',
      costLayerId: 'layer-1',
      qty: 2,
      unitCostBase: 10,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 8 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return after supplier credit',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(
    findReturnCostLayer(state).unitCostBase,
    '10.000000',
    'return layer should re-enter at the originally-posted cost after a downward revaluation',
  )
  assert.equal(findCogsReversalInventoryLine(result).debit, 10)
})

test('createSalesOrderRefund draws posted COGS proportionally on a PARTIAL refund after revaluation (6oyu.5)', async () => {
  // Shipped 2 units across two FIFO layers with DIFFERENT posted costs (£10, £20),
  // both revalued up to £15 after dispatch. A 1-unit partial refund must reverse
  // the FIFO-oldest layer's POSTED £10 (proportional draw), not the current £15.
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 30,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 30,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [
          { costLayerId: 'layer-1', qty: 1, unitCostBase: 15 },
          { costLayerId: 'layer-2', qty: 1, unitCostBase: 15 },
        ],
      }],
    }],
    movements: [{
      id: 'dispatch-movement-1',
      productId: 'product-1',
      qty: 2,
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      idempotencyKey: 'SALE_DISPATCH:shipmentLine:shipment-line-1',
    }],
    cogsEntries: [
      { movementId: 'dispatch-movement-1', costLayerId: 'layer-1', qty: 1, unitCostBase: 10, createdAt: new Date('2026-01-02T00:00:00.000Z') },
      { movementId: 'dispatch-movement-1', costLayerId: 'layer-2', qty: 1, unitCostBase: 20, createdAt: new Date('2026-01-02T00:00:01.000Z') },
    ],
    costLayers: [
      { id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 1, unitCostBase: 15 },
      { id: 'layer-2', productId: 'product-1', poLineId: 'po-line-2', receivedQty: 1, unitCostBase: 15 },
    ],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Partial return after revaluation',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(findReturnCostLayer(state).unitCostBase, '10.000000')
  assert.equal(findCogsReversalInventoryLine(result).debit, 10)
})

test('applyPostedShipmentUnitCosts overrides shipment entries with the posted basis, keeps others (6oyu.5)', () => {
  const posted = new Map<string, number>([
    [postedShipmentUnitCostKey('shipment-line-1', 'layer-1'), 10],
  ])
  const entries = [
    // Shipment entry with a posted basis → overridden to £10.
    { costLayerId: 'layer-1', qty: 1, unitCostBase: 12, shipmentLineId: 'shipment-line-1', source: 'shipment' as const },
    // Shipment entry with NO posted basis (legacy) → keeps its carrying cost.
    { costLayerId: 'layer-9', qty: 1, unitCostBase: 7, shipmentLineId: 'shipment-line-1', source: 'shipment' as const },
    // Allocation entry (no shipmentLineId) → untouched.
    { costLayerId: 'layer-1', qty: 1, unitCostBase: 5, orderAllocationId: 'alloc-1', source: 'allocation' as const },
  ]
  assert.deepEqual(applyPostedShipmentUnitCosts(entries, posted), [
    { costLayerId: 'layer-1', qty: 1, unitCostBase: 10, shipmentLineId: 'shipment-line-1', source: 'shipment' },
    { costLayerId: 'layer-9', qty: 1, unitCostBase: 7, shipmentLineId: 'shipment-line-1', source: 'shipment' },
    { costLayerId: 'layer-1', qty: 1, unitCostBase: 5, orderAllocationId: 'alloc-1', source: 'allocation' },
  ])
})

test('createSalesOrderRefund falls back to shipment snapshot cost when cost layer no longer exists', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return after layer cleanup',
    creditNotePrefix: 'CN-',
    returnWarehouseId: 'warehouse-returns',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(findCogsReversalInventoryLine(result).debit, 10)
})

test('createSalesOrderRefund clears accounting deferral dates for full refunds', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      revenueDeferredBatchRef: 'A1-2026-01-01-deadbeef',
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-cafef00d',
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      // o3d-o97 r3: what Group B recorded it credited Allocated Inventory, in the same UPDATE as
      // the journal stamp. Without it the order's A2 debit cannot be accounted for and the
      // un-stage below is deliberately withheld.
      allocatedReliefAmount: 20,
      // o3d-o97 r4: and the journal that raised that credit, SYNCED below — a recorded amount
      // naming no journal is refused now, because it does not say the credit was ever raised.
      allocatedReliefSyncLogId: 'gb-log-1',
      allocatedReliefConnector: 'xero',
      allocatedReliefAccountCode: '1210',
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  state.accountingSyncLogs?.push({
    id: 'gb-log-1',
    connector: 'xero',
    type: 'DAILY_BATCH_GROUP_B',
    referenceType: 'DailyBatch',
    referenceId: 'B-2026-01-02-cafebabe',
    status: 'SYNCED',
    // o3d-o97 r5: the CR Allocated Inventory line the journal actually carried. SYNCED says the row
    // settled, never what it credited, so the shipment's recorded £20 is now checked against the
    // journal's own lines — an empty journal here would be a record contradicted by its own journal.
    payload: { lines: [{ accountCode: '1210', credit: 20 }] },
  })

  // o3d-i0o6 r3: this fixture's A2 debit is a PROVED one — one pass, one SYNCED journal, this
  // ledger. Before r3 it leaned on `unattributed` handing back the recorded figure, which no
  // longer authorises a credit.
  withRecordedA2Journal(state, { status: 'SYNCED' })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(state.orders[0].revenueDeferredDate, null)
  assert.equal(state.orders[0].inventoryAllocatedDate, null)
  // o3d-0qoo: each batch ref must be nulled in the SAME update as the stamp it pairs with.
  // A surviving ref with a cleared stamp still matches the delete guard's referenceId lookup,
  // so the order would be blocked forever on a batch it is no longer part of.
  assert.equal(state.orders[0].revenueDeferredBatchRef, null, 'A1 batch ref must be cleared with revenueDeferredDate')
  assert.equal(state.orders[0].inventoryAllocatedBatchRef, null, 'A2 batch ref must be cleared with inventoryAllocatedDate')
  assert.deepEqual(state.refunds[0].accountingRetrySyncs, result.success ? result.accountingSyncs : [])
})

test('createSalesOrderRefund reverses the FULL deferral on a full refund of a shipped-but-unjournaled order (qn8a)', async () => {
  // qn8a: a deferred order ships, but Group B has NOT yet journaled its revenue
  // recognition (shipmentJournalDate: null, revenueRecognizedAmount: 0), then a
  // FULL refund is issued. A concern was raised that the unearnedReversal cap
  // (unshippedQtyRevenue + nonQtyRevenue) would drop the shipped portion's
  // deferral, stranding it in the unearned account once the order flips to
  // REFUNDED (which Group B then excludes forever).
  //
  // It does NOT strand: the refund's shipment query filters to journaled
  // shipments only (refund-service.ts shipments where shipmentJournalDate not
  // null), so an unjournaled-but-shipped qty is classified as UNSHIPPED in the
  // revenue split and lands inside the cap. The full remaining deferral is
  // reversed; the credit-note ACCRECCREDIT document reverses Sales↔AR, netting
  // to Dr Unearned / Cr AR — a correct full unwind. This test locks that so the
  // journaled-only filter cannot silently regress.
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      // Unjournaled: Group B has not run for this shipment yet.
      shipmentJournalDate: null,
      revenueRecognizedAmount: 0,
      cogsBatchAmount: 0,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  const unearnedSync = result.success && result.accountingSyncs.find((s) => s.type === 'UNEARNED_REV_REVERSAL')
  assert.ok(unearnedSync, 'expected an UNEARNED_REV_REVERSAL sync')
  const debitLine = (unearnedSync.payload as { lines?: Array<{ accountCode?: string; debit?: number }> })
    .lines?.find((l) => l.accountCode === accountingSettings.unearnedRevenueAccount && l.debit)
  // The entire £100 deferral is reversed out of the unearned account — nothing stranded.
  assert.equal(debitLine?.debit, 100)
})

function unearnedDebit(result: Awaited<ReturnType<typeof createSalesOrderRefund>>): number | undefined {
  const sync = result.success && result.accountingSyncs.find((s) => s.type === 'UNEARNED_REV_REVERSAL')
  if (!sync) return undefined
  return (sync.payload as { lines?: Array<{ accountCode?: string; debit?: number }> })
    .lines?.find((l) => l.accountCode === accountingSettings.unearnedRevenueAccount && l.debit)?.debit
}

test('o3d-hqvrp.37: a refund 4p short of the net total is FULL and sweeps the uncovered unearned remainder', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'SHIPPED', fxRateToBase: 1, totalBase: 1000.04,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 1000.04,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 1000 }],
  })
  // The lines (1000) are refunded in full: 0.04 is left, within the rounding allowance, so no later batch ever touches it.
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 1000 }],
    reason: 'Near-full', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(unearnedDebit(result), 1000.04)
})

test('o3d-hqvrp.38: refunding the unshipped remainder of a part-shipped order sweeps the shipping/discount share', async () => {
  // Two lines worth 50 each, 120 deferred (20 shipping). Line 1 shipped and recognised 60 (its pro-rata share of the 120).
  const state = baseState({
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 },
    ],
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'ALLOCATED', fxRateToBase: 1, totalBase: 120,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 120,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 60, cogsBatchAmount: 0,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 1, costLayerSnapshot: [] }],
    }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Unshipped remainder', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'PARTIAL')
  // Nothing else will ship, so the 60 left deferred (50 of line value + the 10 share) is released, not just the 50.
  assert.equal(unearnedDebit(result), 60)
})

test('o3d-hqvrp.38: a refund that leaves units still to ship keeps the line-driven unearned reversal', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'ALLOCATED', fxRateToBase: 1, totalBase: 120,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 120,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 },
    ],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'One of two', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result), 50)
})


function twoLineDeferredOrder(): State {
  // Two lines worth 50 each, 120 deferred (20 shipping). Line 1 shipped and recognised 60.
  return baseState({
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 },
    ],
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'ALLOCATED', fxRateToBase: 1, totalBase: 120,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 120,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 60, cogsBatchAmount: 0,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', productId: 'product-1', qty: 1, costLayerSnapshot: [] }],
    }],
  })
}

function addEarlierGoodwillRefund(state: State, extra: Partial<Refund>): void {
  state.refunds.push({
    id: 'refund-0', orderId: 'order-1', creditNoteNumber: 'CN-0', externalRefundId: null, reason: 'goodwill',
    totalForeign: 20, totalBase: 20, returnWarehouseId: null, totalsBasis: 'NET', ...extra,
  })
  state.refundLines.push({
    id: 'rl-0', refundId: 'refund-0', salesOrderLineId: null, productId: null, description: 'Goodwill', qty: 0,
    unitPriceForeign: 0, unitPriceBase: 0, totalForeign: 20, totalBase: 20,
  } as never)
}

test('o3d-hqvrp.38 r2: the sweep nets an earlier refund from its DURABLE figure when its sync log has been compacted away', async () => {
  // A 20 goodwill refund reversed 20 of Unearned; its UNEARNED_REV_REVERSAL row was hard-deleted by retention (no sync rows at all).
  // Open deferral is 120 - 60 recognised - 20 = 40. Summing the (absent) rows would say 60 and debit Unearned 20 below zero.
  const state = twoLineDeferredOrder()
  addEarlierGoodwillRefund(state, { unearnedReversedAmount: 20, reversalStagingState: 'STAGED' })
  assert.equal(state.accountingSyncLogs?.length ?? 0, 0)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Unshipped remainder', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result), 40, 'never more than deferral - recognition - what earlier refunds took')
  const recorded = state.refunds.find((refund) => refund.id !== 'refund-0')
  assert.equal(recorded?.unearnedReversedAmount, 40, 'and this refund records its own figure for the next one')
})

test('o3d-hqvrp.38 r2: an earlier refund whose reversal cannot be established withholds the sweep and says so', async () => {
  // No durable figure, no readable journal, no witness that it never staged: the open balance is unprovable, so only the line value (capped
  // by what the readable evidence leaves) is reversed, and an operator-visible WARNING is written.
  const state = twoLineDeferredOrder()
  addEarlierGoodwillRefund(state, { unearnedReversedAmount: null, reversalStagingState: null })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Unshipped remainder', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result), 50, 'line-driven only: no sweep of the 10 shipping share')
  const warning = (state.activityLogs as Array<{ action?: string; level?: string }>).find((row) => row.action === 'refund_unearned_sweep_withheld_unproven_prior')
  assert.ok(warning, 'the withheld sweep is recorded')
  assert.equal(warning?.level, 'WARNING')
})

test('o3d-hqvrp.38 r2: a refund that never staged (NOT_STAGED witness) is a known zero and does not block the sweep', async () => {
  const state = twoLineDeferredOrder()
  addEarlierGoodwillRefund(state, { unearnedReversedAmount: null, reversalStagingState: 'NOT_STAGED' })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Unshipped remainder', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result), 60)
})

test('o3d-hqvrp.38 r2: staging takes the SAME per-order row lock Group B takes, so the sweep cannot double-debit with an in-flight journal', async () => {
  const state = twoLineDeferredOrder()
  const client = createClient(state)
  const realQueryRaw = (client as unknown as { $queryRaw: (...args: unknown[]) => unknown }).$queryRaw
  const orderLocks: string[] = []
  ;(client as unknown as { $queryRaw: (...args: unknown[]) => unknown }).$queryRaw = (query: unknown, ...rest: unknown[]) => {
    const text = typeof query === 'object' && query !== null && 'sql' in query ? String((query as { sql: string }).sql) : ''
    if (/FROM "sales_orders" WHERE id = .* FOR UPDATE/.test(text)) orderLocks.push(text)
    return realQueryRaw(query, ...rest)
  }
  await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Unshipped remainder', creditNotePrefix: 'CN-', accountingSettings,
  })
  // One for the refund-creation transaction, then two in the staging transaction: before it reads whether a retry already staged the refund,
  // and the one taken by the staging that computes and records the reversal.
  assert.equal(orderLocks.length, 3)
})

test('o3d-hqvrp.38 r2: one line with 2 of 3 units shipped and the unshipped unit refunded counts as complete, so the sweep fires', async () => {
  // Line of 3 at 30 each (90) with a 10 shipping share = 100 deferred. Two units shipped and recognised 66.67. The refund of one unit brings no
  // stock back, so it is the never-to-ship unit: nothing is left to ship and the 33.33 still deferred (30 + the 3.33 share) is released.
  const state = baseState({
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 3, totalBase: 90 }],
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'ALLOCATED', fxRateToBase: 1, totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 66.67, cogsBatchAmount: 0,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', productId: 'product-1', qty: 2, costLayerSnapshot: [] }],
    }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 30 }],
    reason: 'Remaining unit will not ship', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result), 33.33)
})

test('o3d-hqvrp.38 r2: a RETURN of one shipped unit with another still to ship keeps the line-driven figure', async () => {
  // Same order, but the refund brings stock back: it is a return of a shipped unit, so the third unit is still to ship and nothing is swept.
  const state = baseState({
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 3, totalBase: 90 }],
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'ALLOCATED', fxRateToBase: 1, totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null, allocationBatchAmount: null,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 66.67, cogsBatchAmount: 20,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', productId: 'product-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 30 }],
    reason: 'Returned', creditNotePrefix: 'CN-', accountingSettings,
    returnWarehouseId: 'warehouse-1',
  })
  assert.equal(result.success, true)
  assert.equal(unearnedDebit(result) ?? 0, 0)
})

test('o3d-hqvrp.38 r2: a service (NON_INVENTORY) line that never ships does not keep the order "outstanding"', async () => {
  const state = twoLineDeferredOrder()
  state.productGraph = { 'product-2': { type: 'NON_INVENTORY', productComponents: [] } } as never
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Shipped unit refunded', creditNotePrefix: 'CN-', accountingSettings,
  })
  assert.equal(result.success, true)
  // Line 1 is shipped and refunded and line 2 is a service that never ships: nothing is left to ship, so the 60 still deferred is released.
  assert.equal(unearnedDebit(result), 60)
})

// ---------------------------------------------------------------------------
// o3d-o97 — the A2 allocated contra a full refund un-stages.
//
// A full refund nulls inventoryAllocatedDate, and BOTH daily-batch windows filter
// `refundStatus: { not: 'FULL' }`, so after it neither Group A2 nor Group B will ever
// touch this order again. Whatever of A2's DR Allocated Inventory is still unrelieved at
// that moment is stranded permanently unless this refund reverses it.
//
// These assert the FIGURE on the Allocated Inventory credit line, not merely that a
// reversal exists: the defect these cover is a reversal that posts the wrong (too small)
// amount, which a presence check cannot see.
// ---------------------------------------------------------------------------

/**
 * WHAT THE CALLER DOES AFTER `createSalesOrderRefund` RETURNS (o3d-2sm1 r6).
 *
 * `createSalesOrderRefund` is one half of the create path. The other half lives in `createRefund`
 * (app/actions/sales.ts): it queues the syncs the staging recorded and, ONLY once that has returned
 * with every sync row committed, runs `clearRefundAccountingRetryState` — which is now the one and
 * only writer that takes `accountingRetryRequired` down on this path. The staging transaction
 * deliberately no longer clears it, because a crash between the two used to leave a refund that owed
 * accounting, had nothing queued, and no longer carried the flag that would bring anyone back.
 *
 * Tests that exercise the service directly therefore have to play the caller's part, or they are
 * asserting against a state production never leaves a refund in.
 */
function settleRefundAccountingQueueing(state: State, refundId?: string): void {
  for (const refund of state.refunds) {
    if (refundId && refund.id !== refundId) continue
    refund.accountingRetryRequired = false
    refund.accountingWarning = null
    refund.accountingRetrySyncs = null
  }
}

/** The Allocated Inventory credit on the refund's UNEARNED_REV_REVERSAL journal, or null. */
function findAllocatedInventoryCredit(
  result: Awaited<ReturnType<typeof createSalesOrderRefund>>,
): number | null {
  if (!result.success) return null
  const sync = result.accountingSyncs.find((entry) => entry.type === 'UNEARNED_REV_REVERSAL')
  if (!sync) return null
  const lines = (sync.payload as { lines?: Array<{ accountCode?: string; debit?: number; credit?: number }> }).lines ?? []
  const credit = lines.find((line) => line.accountCode === accountingSettings.allocatedInventoryAccount && line.credit != null)
  return credit?.credit ?? null
}

/** The matching Inventory debit, so the reversal is checked as a balanced pair. */
function findInventoryReversalDebit(
  result: Awaited<ReturnType<typeof createSalesOrderRefund>>,
): number | null {
  if (!result.success) return null
  const sync = result.accountingSyncs.find((entry) => entry.type === 'UNEARNED_REV_REVERSAL')
  if (!sync) return null
  const lines = (sync.payload as { lines?: Array<{ accountCode?: string; debit?: number; credit?: number }> }).lines ?? []
  const debit = lines.find((line) => line.accountCode === accountingSettings.inventoryAccount && line.debit != null)
  return debit?.debit ?? null
}

/** An A2-staged, fully-allocated, unshipped order worth £20 of allocated cost. */
function a2StagedAllocatedState(): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      // A2 posted DR Allocated Inventory £20 / CR Inventory £20 for this order.
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 20,
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      // o3d-o97 r4: the pounds A2 debited for THIS row, which A2 writes in the same transaction as
      // the order's stamp. A row without it has no posted basis, and a refund of its units now
      // reverses ZERO rather than being valued at whatever the layer is worth today.
      allocationBatchAmount: 20,
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  // Uniform tax identity, so the monetary-only shape below is allowed rather than parked (o3d-w00).
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  // o3d-i0o6 r3 — THE ATTRIBUTION THAT MAKES "A2 POSTED £20" ABOVE A PROVED FACT.
  //
  // These fixtures predate the attribution columns and were leaning on the `unattributed` verdict's
  // recorded figure, which r3 stops authorising anything at all — an unprovable state and a refusal
  // now cap at the same £0.00. So they say what they always meant: ONE A2 pass, under a SYNCED
  // journal, on this ledger, against this account. The tests that are ABOUT the attribution
  // override it with `withRecordedA2Journal`.
  withRecordedA2Journal(state, { status: 'SYNCED' })
  return state
}

test('a MONETARY-ONLY full refund reverses the whole A2 allocated contra it un-stages (o3d-o97)', async () => {
  // The WooCommerce monetary-only shape: no productId, no qty, £100 of value. It reaches
  // REFUNDED through isFullRefundAmount, so it clears inventoryAllocatedDate — but it consumes
  // NO allocation cost, so before o3d-o97 the refund posted no allocation reversal at all and
  // A2's £20 debit sat in Allocated Inventory forever.
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL', 'the refund is full by AMOUNT, which is what un-stages A2')
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'and A2 is un-staged, so nothing will relieve it later')
  assert.equal(
    findAllocatedInventoryCredit(result),
    20,
    'the whole £20 A2 debit is credited back out of Allocated Inventory',
  )
  assert.equal(findInventoryReversalDebit(result), 20, 'and debited back to Inventory — a balanced pair')
})

test('a full-by-amount refund whose LINES cover only part of the allocation still reverses all £20 (o3d-o97)', async () => {
  // Full by amount (£100 of a £100 order) but the line covers 1 of the 2 allocated units. The
  // line-driven reversal is £10; the other £10 is the residue nothing else can ever relieve,
  // because refundStatus=FULL removes the order from both daily-batch windows.
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 100 }],
    reason: 'Full value, partial quantity',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    20,
    'both the £10 the line consumed and the £10 residue are reversed — not £10',
  )
})

test('a full refund whose lines cover EVERY allocated unit reverses £20 once, not twice (o3d-o97)', async () => {
  // The ordinary shape. The residue is empty because the refund lines consumed the whole pin,
  // so adding it must not double the reversal.
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 20, 'exactly the A2 amount, reversed once')
})

// ---------------------------------------------------------------------------
// o3d-xlk7 — AN ALLOCATION_REVERSAL IS THE THIRD THING THAT RELIEVES THE A2 CONTRA.
//
// o3d-batch-shiporder raises ALLOCATION_REVERSAL journals for units ORPHANED off an order (a
// re-allocation that drops a scope, the deallocation teardown, the manual editor, the
// over-allocation rebalancer). Those units will never ship and were never refunded, so NEITHER of
// o3d-o97's two relief sources — Group B's per-shipment `allocatedReliefAmount` and each prior
// refund's `allocatedReliefAmount` — will ever describe them.
//
// So before this fix the open balance still contained pounds that had already been credited, and
// the residue on a full refund credited them A SECOND TIME. These assert the FIGURE, because the
// defect is a reversal of the wrong (too large) amount and a presence check cannot see it.
// ---------------------------------------------------------------------------

/**
 * The £20 order after one of its two units was orphaned and reversed for £10:
 *   * one allocation row left, one unit, £10 of posted basis;
 *   * `allocationBatchAmount` still 20 — that is what A2 POSTED, and o3d-o97 keeps it deliberately
 *     (`resolveStagedAllocationDebit` reads a recorded zero as proof no debit stands, so netting a
 *     reversal into it would let a fully-reversed order clear its stamp and be posted again);
 *   * `allocationReversalAmount` 10 — the durable record of what the reversal credited back.
 */
function a2StagedWithOrphanReversalState(): State {
  const state = a2StagedAllocatedState()
  state.orders[0].allocationReversalAmount = 10
  state.allocations = [{
    id: 'alloc-1',
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 1,
    costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }],
    allocationBatchAmount: 10,
  }]
  return state
}

/** The SYNCED reversal journal itself: CR Allocated Inventory £10 / DR Inventory £10. */
function seedPostedAllocationReversal(
  state: State,
  status = 'SYNCED',
  // o3d-3la07: the ledger-standing columns of the reversal row. Omitted = the connector's own writeback.
  standingColumns: { externalTransactionId?: string | null; settlementBasis?: string | null; abandonedBeforeRemoteCall?: boolean | null } = {},
): void {
  // o3d-i0o6 r3: APPENDED, not assigned over the top. Assigning discarded the A2 batch journal the
  // order's attribution names, so the proof refused on a missing journal and every assertion below
  // about NETTING was measuring a refusal instead.
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    id: 'alloc-reversal-1',
    connector: 'xero',
    type: 'ALLOCATION_REVERSAL',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    status,
    ...standingColumns,
    payload: {
      lines: [
        { accountCode: accountingSettings.inventoryAccount, debit: 10 },
        { accountCode: accountingSettings.allocatedInventoryAccount, credit: 10 },
      ],
    },
  }]
}

test('a full refund does NOT re-credit units an ALLOCATION_REVERSAL already credited (o3d-xlk7)', async () => {
  // THE DOUBLE-CREDIT, end to end. A2 debited Allocated Inventory £20 for two units. One unit was
  // later orphaned off the order and an ALLOCATION_REVERSAL credited £10 of it back — so £10 is
  // open. A monetary-only full refund then closes both daily-batch windows for ever.
  //
  //   before  the open balance was `allocationBatchAmount` (£20) less relief from Group B (none)
  //           and prior refunds (none) = £20, and the residue credited the whole £20. Allocated
  //           Inventory received £10 + £20 = £30 against a £20 debit, and the SAME UNIT was
  //           credited twice.
  //   now     the reversal is proved from its own journal lines (net CR £10) and netted, so the
  //           open balance is £10 and exactly £10 is credited. £10 + £10 = the £20 debited.
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state)

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL', 'full by amount, which is what un-stages A2')
  assert.equal(
    findAllocatedInventoryCredit(result),
    10,
    'only the £10 still open — NOT the £20 A2 posted, £10 of which the reversal already credited',
  )
  assert.equal(findInventoryReversalDebit(result), 10, 'and the matching Inventory debit is £10, not £20')
})

test('an ALLOCATION_REVERSAL journal retention has swept is still counted, and says it was assumed (o3d-xlk7)', async () => {
  // The reason the relief is RECORDED on the order and not read off the journal alone.
  // `retention_sync_logs_months` hard-deletes an AccountingSyncLog row once terminal and past the
  // cutoff, and an orphaning can precede its order's refund by many months. With the row gone the
  // proved relief is zero — and reading that as "nothing was ever reversed" is the double-credit
  // again, later and quieter. The recorded £10 is counted instead (the reading that moves the least
  // money: it can only UNDER-reverse, which leaves a visible standing debit), and the refund row
  // says the figure rests on a record rather than on a journal.
  const state = a2StagedWithOrphanReversalState()
  // o3d-i0o6 r3: the REVERSAL's journals are what retention swept here. The A2 batch journal is
  // kept, because an A2 debit that cannot be proved is a different test (and a different refusal).
  state.accountingSyncLogs = (state.accountingSyncLogs ?? [])
    .filter((log) => log.type === 'DAILY_BATCH_INVENTORY_ALLOC')

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 10, 'the recorded reversal is still netted off')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /reversal relief was counted from its own record because the journal\(s\) that raised it can no longer be read/,
    'and the assumption reaches the refund row, so retention cannot turn it into a resolution',
  )
})

/** A refund recorded while a journal of its order can still post WAITS: saved, nothing staged, no note, and it says so. */
function assertWaitsForJournal(state: State, result: Awaited<ReturnType<typeof createSalesOrderRefund>>) {
  assert.equal(result.success, true)
  assert.equal(result.success && result.accountingWaiting, true)
  assert.equal(result.success && result.accountingWarning, WAITING_REFUND_JOURNAL_UNSETTLED)
  assert.equal(findAllocatedInventoryCredit(result), null, 'nothing is credited to an account whose open balance is not yet knowable')
  const refund = state.refunds.find((row) => row.id !== 'refund-prior')!
  assert.equal(refund.accountingRetryRequired, true)
  assert.equal(refund.allocationBasisUnresolved ?? null, null)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives, so the retry reads the same order')
}

test('an ALLOCATION_REVERSAL that has not settled makes the refund WAIT rather than guess (o3d-xlk7)', async () => {
  // A queued or abandoned reversal is pounds that may or may not have left the account, and this
  // repository has established both halves: a FAILED row does not prove nothing posted (o3d-ju8t),
  // and CANCELLED is an abandonment written by a sweep or an operator who cannot see whether the
  // remote call landed (o3d-o97 r5). Counting it under-reverses; ignoring it over-credits. Neither
  // guess is available, so nothing is credited and the refund says which journal.
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'PENDING')

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assertWaitsForJournal(state, result)
})

test('a full refund on an order A2 never staged posts NO allocation reversal (o3d-o97)', async () => {
  // The allocation rows carry pinned layers, but no A2 journal was ever posted for them (no
  // inventoryAllocatedDate), so Allocated Inventory holds nothing for this order. Crediting it
  // would move a balance the daily batch never made.
  const state = a2StagedAllocatedState()
  state.orders[0].inventoryAllocatedDate = null
  state.orders[0].inventoryAllocatedBatchRef = null
  state.orders[0].allocationBatchAmount = null

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'no Allocated Inventory credit line at all')
})

test('a PARTIAL refund leaves the A2 stamp and reverses only what its lines consumed (o3d-o97)', async () => {
  // The order stays A2-staged and stays inside both daily-batch windows, so the unconsumed pin is
  // NOT stranded — Group B will still relieve it when the units ship. Reversing it here would
  // credit Allocated Inventory twice for the same units.
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 40 }],
    reason: 'Partial return',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(state.orders[0].inventoryAllocatedDate?.toISOString(), '2026-01-01T00:00:00.000Z', 'still staged')
  assert.equal(findAllocatedInventoryCredit(result), 10, 'only the one refunded unit — the residue stays with Group B')
})

test('an ALLOCATION-ONLY reversal journal is labelled for what it contains (o3d-o97)', async () => {
  // Allocate 3, ship and journal 2. Group B recognised the whole £100 deferral, so
  // remainingUnearned is 0 and this journal has NO unearned line — but one allocated unit's
  // £10 contra is still open, and the full refund is the last chance to reverse it. Before
  // o3d-o97 this journal did not exist at all; the label must not claim an unearned reversal
  // that is not in it.
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 30,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 3, totalBase: 100 }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      // Group B recognised the entire deferral for this order.
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      // o3d-o97 r3: and recorded the £20 it credited Allocated Inventory.
      // o3d-o97 r4: naming the journal that raised it, SYNCED below.
      allocatedReliefAmount: 20,
      allocatedReliefSyncLogId: 'gb-log-1',
      allocatedReliefConnector: 'xero',
      allocatedReliefAccountCode: '1210',
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        // Carries orderAllocationId, so it relieves 2 of the 3 pinned units.
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10, orderAllocationId: 'alloc-1', source: 'shipment' }],
      }],
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 3,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 10 }],
      // o3d-o97 r4: the posted basis A2 wrote for the row — £30 over 3 units.
      allocationBatchAmount: 30,
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 3, unitCostBase: 10 }],
  })
  state.accountingSyncLogs?.push({
    id: 'gb-log-1',
    connector: 'xero',
    type: 'DAILY_BATCH_GROUP_B',
    referenceType: 'DailyBatch',
    referenceId: 'B-2026-01-02-cafebabe',
    status: 'SYNCED',
    // o3d-o97 r5: the CR Allocated Inventory line this batch journal actually carried, which is
    // what proves the shipment's recorded 20 pounds of relief rather than the row's status.
    payload: { lines: [{ accountCode: '1210', credit: 20 }] },
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }

  // o3d-i0o6 r3: this fixture's A2 debit is a PROVED one — one pass, one SYNCED journal, this
  // ledger. Before r3 it leaned on `unattributed` handing back the recorded figure, which no
  // longer authorises a credit.
  withRecordedA2Journal(state, { status: 'SYNCED' })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  const sync = result.success && result.accountingSyncs.find((entry) => entry.type === 'UNEARNED_REV_REVERSAL')
  assert.ok(sync, 'the allocation residue still produces a reversal journal')
  const payload = sync.payload as { reference?: string; narration?: string; lines?: Array<{ accountCode?: string; debit?: number }> }
  assert.equal(findAllocatedInventoryCredit(result), 10, 'the one unshipped allocated unit')
  assert.equal(
    payload.lines?.some((line) => line.accountCode === accountingSettings.unearnedRevenueAccount),
    false,
    'nothing is left in the unearned account to reverse',
  )
  assert.equal(payload.reference, 'Allocation reversal: SO-1')
  assert.equal(payload.narration, 'Allocation reversal — refund on order SO-1')
})

// ---------------------------------------------------------------------------
// o3d-o97 r2 — the residue is arithmetic on RECORDS, not a value re-derived from
// current state.
//
// Every test below asserts the FIGURE on the Allocated Inventory credit of the journal
// the REAL refund path produces. A plan-level or presence-level check cannot see any of
// these defects: in each one a reversal is posted either way, for the wrong number of
// pounds.
// ---------------------------------------------------------------------------

/** An A2-staged, unshipped order of 4 units whose A2 posting was £40 (4 × £10). */
function a2StagedFourUnitState(): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      // A2 posted DR Allocated Inventory £40 for this order, and recorded it here in the
      // same UPDATE as the stamp above.
      allocationBatchAmount: 40,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 100 }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 4,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 4, unitCostBase: 10 }],
      // o3d-o97 r4: and the row's share of that debit, £40 over 4 units, which A2 writes in the
      // same transaction. A row without it is one the rebalancer re-pinned after A2 stamped the
      // order, and its units now reverse ZERO instead of being valued at the current layer cost —
      // see the clamp test, which deletes this deliberately.
      allocationBatchAmount: 40,
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 4, unitCostBase: 10 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  // o3d-i0o6 r3: one A2 pass, proved — see `a2StagedAllocatedState`.
  withRecordedA2Journal(state, { status: 'SYNCED' })
  return state
}

/** A prior refund of 1 unit that CLAIMED £10 of allocated cost in its cost-layer snapshot. */
function seedPriorAllocationRefund(state: State) {
  state.refunds.push({
    id: 'refund-prior',
    orderId: 'order-1',
    creditNoteNumber: 'CN-000001',
    externalRefundId: null,
    reason: 'Earlier partial refund',
    totalForeign: 25,
    totalBase: 25,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    accountingRetryRequired: false,
  })
  state.refundLines.push({
    id: 'refund-prior-line-1',
    refundId: 'refund-prior',
    salesOrderLineId: 'line-1',
    productId: 'product-1',
    description: 'Product 1',
    qty: 1,
    unitPriceForeign: 25,
    unitPriceBase: 25,
    totalForeign: 25,
    totalBase: 25,
    costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10, orderAllocationId: 'alloc-1', source: 'allocation' }],
  })
}

test('a full refund does not treat a prior refund SNAPSHOT as a posted reversal (o3d-o97 r2, r5)', async () => {
  // The prior refund wrote its cost-layer snapshot — that write is unconditional and happens
  // before any journal decision — so reading the snapshot as relief credited £30 and left £10 of a
  // real debit stranded for ever, because refundStatus=FULL removes the order from both windows.
  //
  // o3d-o97 r5 — AND THE OTHER HALF OF THE ANSWER MOVED. r2 through r4 read the prior reversal's
  // CANCELLED status as proof it never posted and reversed the whole £40. CANCELLED does not prove
  // that: it is written by the cross-connector orphan sweep, by an order cancellation and by
  // operators, and a claimed row is retired without anyone knowing whether the remote call had
  // already landed (the processors post BEFORE persisting SYNCED). If those £10 DID reach the
  // ledger, reversing £40 credits Allocated Inventory £10 it never held.
  //
  // So neither £40 nor £30: the refund reverses NOTHING and records why, on a row that outlives
  // every stamp on the order.
  const state = a2StagedFourUnitState()
  seedPriorAllocationRefund(state)
  // o3d-i0o6 r3: APPENDED. Assigning over the top discarded the A2 batch journal the order's
  // attribution names, which turns every assertion below into a measurement of a refusal.
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-prior',
    status: 'CANCELLED',
    payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
  }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 75, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    null,
    'not £30 (the snapshot is not a posting) and not £40 either (CANCELLED is not proof of one)',
  )
  assert.equal(findInventoryReversalDebit(result), null)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives so the order stays reportable')
  assert.match(
    String(state.refunds.find((refund) => refund.id !== 'refund-prior')!.allocationBasisUnresolved),
    /is CANCELLED, not SYNCED/,
  )
})

test('a full refund DOES net a prior refund reversal that actually posted (o3d-o97 r2)', async () => {
  // The mirror of the test above, and the one the hardcoded `accountingSyncLog.findMany: () => []`
  // double made impossible to write: same snapshot, same units, but this time the prior refund's
  // journal is live, so £10 of the £40 is already out of Allocated Inventory and only £30 is owed.
  const state = a2StagedFourUnitState()
  seedPriorAllocationRefund(state)
  // o3d-i0o6 r3: APPENDED. Assigning over the top discarded the A2 batch journal the order's
  // attribution names, which turns every assertion below into a measurement of a refusal.
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-prior',
    status: 'SYNCED',
    payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
  }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 75, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 30, 'the £40 posted less the £10 already reversed')
})

test('EVERY prior refund\'s unresolved reversal is kept in the note: a later operator-asserted one does not replace an earlier one cancelled without proof', async () => {
  const state = a2StagedFourUnitState()
  seedPriorAllocationRefund(state)
  const second = state.refunds[state.refunds.length - 1]
  state.refunds.push({ ...second, id: 'refund-prior-2', creditNoteNumber: 'CN-000002' })
  const line = state.refundLines[state.refundLines.length - 1]
  state.refundLines.push({ ...line, id: 'refund-prior-2-line-1', refundId: 'refund-prior-2' })
  const payload = { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] }
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []),
    // R1: cancelled without proof. R2 (iterated last): settled on an operator's typed id.
    { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-prior', status: 'CANCELLED', payload },
    { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-prior-2', status: 'SYNCED', externalTransactionId: 'TYPED-R2', settlementBasis: 'OPERATOR_ASSERTION', payload },
  ]
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 50, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })
  assert.equal(result.success, true)
  const note = String(state.refunds.find((refund) => !refund.id.startsWith('refund-prior'))!.allocationBasisUnresolved)
  assert.match(note, /prior refund refund-prior [^|]*CANCELLED, not SYNCED/, 'the unchecked reason survives')
  assert.match(note, /prior refund refund-prior-2 [^|]*operator's assertion/, 'and so does the asserted one')
  const { isReleasableWithheldRefusal } = await import('@/lib/domain/accounting/allocation-debit-posting-proof')
  assert.equal(isReleasableWithheldRefusal(note), false, 'a note holding an unchecked reason is never released')
})

test('a partial refund then a full one credit the A2 debit exactly once, end to end (o3d-o97 r2)', async () => {
  // Both refunds go through the real service. The first one's journal is queued into the sync log
  // between them, exactly as queueRefundAccountingActions does in production, so the second refund
  // reads it as the record of what was posted rather than re-deriving it.
  const state = a2StagedFourUnitState()
  const client = createClient(state)

  const partial = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 25 }],
    reason: 'One unit back',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })
  assert.equal(partial.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(partial), 10, 'the one unit its line consumed')

  // Queue what the first refund staged, as the accounting-sync queue does — and POST it, as the
  // outbox does. o3d-o97 r4: SYNCED, not PENDING. A queued reversal is not relief; leaving it
  // PENDING is the case the test immediately below this one pins, where the second refund refuses
  // rather than netting pounds that have not moved.
  for (const sync of partial.success ? partial.accountingSyncs : []) {
    state.accountingSyncLogs?.push({
      connector: 'xero',
      type: sync.type,
      referenceType: sync.referenceType,
      referenceId: sync.referenceId,
      status: 'SYNCED',
      payload: sync.payload,
    })
  }
  // o3d-2sm1 r6: and the caller finishes the first refund off. The staging transaction no longer
  // clears `accountingRetryRequired` — it is now held through the queueing phase above — so without
  // this the prior-refund guard would (correctly) refuse the second refund as one whose accounting
  // is still unresolved. Production always reaches this point before another refund can be created
  // for the same order, because the queueing and the clear are the tail of the same call.
  settleRefundAccountingQueueing(state)

  const full = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 75, lineKind: 'sale' }],
    reason: 'Goodwill remainder',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(full.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(full), 30, 'the remainder of the £40, not the whole £40 again')
  assert.equal(
    (findAllocatedInventoryCredit(partial) ?? 0) + (findAllocatedInventoryCredit(full) ?? 0),
    40,
    'the two refunds together credit Allocated Inventory exactly what A2 debited it',
  )
})

test('the residue is the RECORDED A2 debit, not the pins revalued since it posted (o3d-o97 r2)', async () => {
  // A2 debited Allocated Inventory £30 for three units at £10. A landed-cost correction then
  // rewrote layer-1 to £4 and, with it, the allocation snapshot pinned to it
  // (updateSnapshotsForCostLayerChange) — while posting to COGS/Inventory and never to Allocated
  // Inventory. Re-deriving the residue from those pins credited £12 against a £30 debit and left
  // £18 stranded; had the layer been corrected upwards it would have moved pounds that were never
  // in the account at all.
  const state = a2StagedFourUnitState()
  state.orders[0].allocationBatchAmount = 30
  state.lines[0].qty = 3
  state.allocations[0].qty = 3
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 4 }]
  state.costLayers[0].unitCostBase = 4

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 30, 'what A2 posted, not what the layers cost now')
})

test("Group B's relief is the dispatch COGS it POSTED, not the revalued shipment cost (o3d-o97 r2)", async () => {
  // A2 posted £30 for three allocated units. Two of them dispatched and Group B credited Allocated
  // Inventory the £20 it debited to COGS. A later landed-cost correction dropped layer-1 to £4,
  // rewriting the shipment snapshot, Shipment.cogsBatchAmount AND the allocation pin in place — but
  // a revaluation posts to COGS/Inventory, never to Allocated Inventory, so £10 is still owed there.
  //
  // Re-deriving from the pins credited £4 (one unit at today's cost). Valuing Group B's relief from
  // the mutable snapshot/cogsBatchAmount instead of the immutable dispatch CogsEntry rows would
  // credit £22 (£30 − £8) — over-reversing by £12.
  const state = a2StagedFourUnitState()
  state.orders[0].status = 'SHIPPED'
  state.orders[0].allocationBatchAmount = 30
  state.lines[0].qty = 3
  state.allocations[0].qty = 3
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 4 }]
  state.costLayers[0].unitCostBase = 4
  state.shipments = [{
    id: 'shipment-1',
    orderId: 'order-1',
    status: 'SHIPPED',
    shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
    revenueRecognizedAmount: 100,
    // Revaluation rewrote both of these to the current £4/unit.
    cogsBatchAmount: 8,
    lines: [{
      id: 'shipment-line-1',
      lineId: 'line-1',
      productId: 'product-1',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4, orderAllocationId: 'alloc-1', source: 'shipment' }],
    }],
  }]
  // The immutable record of what dispatch actually posted: £10/unit.
  state.movements.push({
    id: 'dispatch-movement-1',
    productId: 'product-1',
    qty: 2,
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    idempotencyKey: 'SALE_DISPATCH:shipmentLine:shipment-line-1',
  })
  state.cogsEntries.push({
    movementId: 'dispatch-movement-1',
    costLayerId: 'layer-1',
    qty: 2,
    unitCostBase: 10,
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 10, '£30 posted less the £20 Group B actually credited')
})

test('an A2 STAMP with no recorded amount reverses nothing AND KEEPS THE REMEDY (o3d-o97 r3)', async () => {
  // The stamp says the order went through the A2 window; it does not say what A2 posted, and on a
  // row staged before allocationBatchAmount existed there is nothing that does. Guessing the figure
  // from the pins credited £20 to Allocated Inventory on no evidence — and a reversal posted wrongly
  // is as bad as the original.
  //
  // r2 refused here and named the remedy as `sales_order_inventory_allocation_missing_amount`,
  // which reports every STAMPED order with no allocation amount — and then nulled
  // inventoryAllocatedDate three statements later, so the invariant's `hasA2` went false and the
  // order was never reported again. THE REFUSAL DESTROYED ITS OWN REMEDY. The stamp now survives a
  // refusal, and the reason is recorded on the refund row, which outlives every stamp on the order.
  const state = a2StagedAllocatedState()
  state.orders[0].allocationBatchAmount = null

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'no Allocated Inventory credit line at all')
  // The A1 half is still un-staged: its deferral reversal is amount-driven and did run.
  assert.equal(state.orders[0].revenueDeferredDate, null, 'the A1 stamp still goes')
  // The A2 half is NOT, because nothing accounted for its debit.
  assert.notEqual(
    state.orders[0].inventoryAllocatedDate,
    null,
    'the A2 stamp survives the refusal, so sales_order_inventory_allocation_missing_amount keeps reporting the order',
  )
  assert.equal(state.orders[0].inventoryAllocatedBatchRef, 'A2-2026-01-01-deadbeef', 'and its batch ref stays paired with it')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /A2 stamp with no recorded allocation amount/,
    'and the refund itself records why it reversed nothing',
  )
})

test('an order A2 valued at ZERO reverses nothing, stamp and pins notwithstanding (o3d-o97 r2)', async () => {
  // A2 stamps every order in its window, including ones it values at nothing — for which no journal
  // line naming this order exists at all. The pins here were written after that stamp, so reading
  // the stamp as evidence credited £20 to an account that was never debited for this order.
  const state = a2StagedAllocatedState()
  state.orders[0].allocationBatchAmount = 0

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'nothing was posted, so nothing is reversed')
})

test('createSalesOrderRefund fallback stock return excludes the current refund from prior returns', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    allocations: [{
      id: 'allocation-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-main',
      qty: 2,
      costLayerSnapshot: [],
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: null,
      cogsBatchAmount: null,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.equal(state.movements[0].productId, 'product-1')
  assert.equal(state.movements[0].qty, 2)
  assert.equal(state.movements[0].referenceType, 'SalesOrderRefund')
  assert.equal(state.movements[0].referenceId, 'refund-1')
  assert.equal(state.movements[0].idempotencyKey, 'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-returns:product:product-1')
  assert.equal(state.stockLevels[0].quantity, 2)
})

test('createSalesOrderRefund rejects restocking a refund line with no shipped source stock', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 },
    ],
    allocations: [{
      id: 'allocation-1',
      orderId: 'order-1',
      lineId: 'line-2',
      productId: 'product-2',
      warehouseId: 'warehouse-main',
      qty: 1,
      costLayerSnapshot: [],
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: null,
      cogsBatchAmount: null,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] }],
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 50 }],
    reason: 'Refund unshipped allocation',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.deepEqual(result, {
    success: false,
    error: 'Cannot restock product product-2 for refund: no shipment line exists on the original order. Process as cash-only or refund a shipped line.',
  })
  assert.equal(state.refunds.length, 0)
  assert.equal(state.refundLines.length, 0)
  assert.equal(state.movements.length, 0)
  assert.equal(state.stockLevels.length, 0)
})

test('createSalesOrderRefund unwraps transaction-wrapped return source errors', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 100 }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: null,
      cogsBatchAmount: null,
      lines: [],
    }],
    wrapTransactionErrors: true,
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 100 }],
    reason: 'Refund unshipped line',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.deepEqual(result, {
    success: false,
    error: 'Cannot restock product product-1 for refund: no shipment line exists on the original order. Process as cash-only or refund a shipped line.',
  })
  assert.equal(state.refunds.length, 0)
  assert.equal(state.refundLines.length, 0)
})

test('createSalesOrderRefund keeps same-product refund lines as distinct inbound movements', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1 A', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-1', description: 'Product 1 B', qty: 1, totalBase: 50 },
    ],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: null,
      cogsBatchAmount: null,
      lines: [
        { id: 'shipment-line-1', lineId: 'line-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
        { id: 'shipment-line-2', lineId: 'line-2', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
      ],
    }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [
      { lineId: 'line-1', productId: 'product-1', description: 'Product 1 A', qty: 1, totalBase: 50 },
      { lineId: 'line-2', productId: 'product-1', description: 'Product 1 B', qty: 1, totalBase: 50 },
    ],
    reason: 'Return both same-SKU lines',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
  })

  assert.equal(result.success, true)
  assert.deepEqual(
    state.movements.map((movement) => movement.idempotencyKey),
    [
      'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-returns:product:product-1',
      'RETURN_INBOUND:refund:refund-1:line:refund-line-2:warehouse:warehouse-returns:product:product-1',
    ],
  )
  assert.equal(state.stockLevels[0].quantity, 2)
})

test('applyReturnInboundStockTx scopes refund movement idempotency to the return warehouse', async () => {
  const state = baseState()

  await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-a',
    rows: [{ productId: 'product-1', qty: 1, refundLineId: 'refund-line-1' }],
    note: 'Refund return',
  })
  await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-b',
    rows: [{ productId: 'product-1', qty: 1, refundLineId: 'refund-line-1' }],
    note: 'Refund return',
  })

  assert.deepEqual(
    state.movements.map((movement) => movement.idempotencyKey),
    [
      'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-a:product:product-1',
      'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-b:product:product-1',
    ],
  )
  assert.deepEqual(state.stockLevels.map((stockLevel) => ({
    productId: stockLevel.productId,
    warehouseId: stockLevel.warehouseId,
    quantity: stockLevel.quantity,
  })), [
    { productId: 'product-1', warehouseId: 'warehouse-a', quantity: 1 },
    { productId: 'product-1', warehouseId: 'warehouse-b', quantity: 1 },
  ])
})

test('applyReturnInboundStockTx books in productId order, whatever order the rows come in', async () => {
  const state = baseState()

  const returned = await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-a',
    rows: [{ productId: 'product-2', qty: 1, refundLineId: 'refund-line-1' }, { productId: 'product-1', qty: 2, refundLineId: 'refund-line-1' }],
    note: 'Refund return',
  })

  assert.deepEqual(state.movements.map((movement) => movement.productId), ['product-1', 'product-2'])
  assert.deepEqual(state.stockLevels.map((stockLevel) => stockLevel.productId), ['product-1', 'product-2'])
  assert.deepEqual(returned.map((row) => row.productId), ['product-2', 'product-1'])
})

test('applyReturnInboundStockTx does not create return cost layers on movement idempotency conflict', async () => {
  const state = baseState({
    movements: [{
      productId: 'product-1',
      qty: 1,
      referenceType: 'SalesOrderRefund',
      referenceId: 'other-refund',
      idempotencyKey: 'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-returns:product:product-1',
      toWarehouseId: 'warehouse-returns',
    }],
  })

  const result = await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-returns',
    rows: [{
      productId: 'product-1',
      qty: 1,
      refundLineId: 'refund-line-1',
      unitCostBase: 10,
      poLineId: 'po-line-1',
      sourceCostLayerId: 'source-layer-1',
    }],
    note: 'Refund return',
  })

  assert.deepEqual(result, [{ productId: 'product-1', sku: 'PRODUCT-1', qty: 1 }])
  assert.equal(state.movements.length, 1)
  assert.equal(state.stockLevels.length, 0)
  assert.equal(state.costLayers.length, 0)
  assert.equal(state.activityLogs.length, 1)
  assert.deepEqual(state.activityLogs[0], {
    entityType: 'SALES_ORDER',
    entityId: 'refund-1',
    action: 'refund_return_deduped',
    tag: 'sales',
    level: 'INFO',
    description: 'Skipped duplicate refund return for product product-1',
    metadata: {
      idempotencyKey: 'RETURN_INBOUND:refund:refund-1:line:refund-line-1:warehouse:warehouse-returns:product:product-1',
      productId: 'product-1',
      refundLineId: 'refund-line-1',
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-1',
    },
  })
})

test('applyReturnInboundStockTx keeps the supplier-replacement mark on the layer a customer return lays', async () => {
  const state = baseState()
  state.costLayers.push({ id: 'source-layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 1, unitCostBase: 10, replacementValueId: 'replacement-value-1' } as (typeof state.costLayers)[number])

  await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-returns',
    rows: [{ productId: 'product-1', qty: 1, refundLineId: 'refund-line-1', unitCostBase: 10, poLineId: 'po-line-1', sourceCostLayerId: 'source-layer-1' }],
    note: 'Refund return',
  })

  assert.equal((state.costLayers.at(-1) as { replacementValueId?: string }).replacementValueId, 'replacement-value-1')
  assert.equal(state.costLayers.length, 2)
})

test('applyReturnInboundStockTx bubbles stock-level unique conflicts after movement creation', async () => {
  const state = baseState({ failStockLevelUnique: true })

  await assert.rejects(
    () => applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-1',
      warehouseId: 'warehouse-returns',
      rows: [{
        productId: 'product-1',
        qty: 1,
        refundLineId: 'refund-line-1',
        unitCostBase: 10,
        poLineId: 'po-line-1',
      }],
      note: 'Refund return',
    }),
    /Unique constraint failed/,
  )

  assert.equal(state.movements.length, 1)
  assert.equal(state.stockLevels.length, 0)
  assert.equal(state.costLayers.length, 0)
  assert.equal(state.activityLogs.length, 0)
})

test('applyReturnInboundStockTx creates movement stock and cost layers on non-conflicting rows', async () => {
  const state = baseState()

  const result = await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-returns',
    rows: [{
      productId: 'product-1',
      qty: 1,
      refundLineId: 'refund-line-1',
      unitCostBase: 10,
      poLineId: 'po-line-1',
      sourceCostLayerId: 'source-layer-1',
    }],
    note: 'Refund return',
  })

  assert.deepEqual(result, [{ productId: 'product-1', sku: 'PRODUCT-1', qty: 1 }])
  assert.equal(state.movements.length, 1)
  assert.equal(state.stockLevels[0].quantity, 1)
  assert.equal(state.costLayers.length, 1)
  assert.equal(state.costLayers[0].unitCostBase, '10.000000')
})

test('applyReturnInboundStockTx allows return rows without cost layer inputs', async () => {
  const state = baseState()

  const result = await applyReturnInboundStockTx(createClient(state) as Prisma.TransactionClient, {
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    warehouseId: 'warehouse-returns',
    rows: [{
      productId: 'product-1',
      qty: 1,
      refundLineId: 'refund-line-1',
    }],
    note: 'Refund return',
  })

  assert.deepEqual(result, [{ productId: 'product-1', sku: 'PRODUCT-1', qty: 1 }])
  assert.equal(state.movements.length, 1)
  assert.equal(state.stockLevels[0].quantity, 1)
  assert.equal(state.costLayers.length, 0)
})


// ---------------------------------------------------------------------------------------------
// o3d-w00 (Codex r8 #4): THE ACCOUNTING RETRY IS A ROUTE INTO A CREDIT NOTE OF ITS OWN.
//
// Every other entry point funnels through createSalesOrderRefund and is fenced inside the transaction
// that resolves the identity. This one re-queues (or re-stages) a credit note for a refund that
// already exists, using the identity snapshotted on each line at creation — which fixes WHICH code
// posts and nothing at all about what that code is WORTH. An admin editing the rate mapped to it
// between the failure and the retry turns a valid £12.00 credit into a £10.50 one, and the retry
// reports success.
// ---------------------------------------------------------------------------------------------

/**
 * A refund of the whole of a £10.00 line that bore £2.00 of VAT, snapshotted at creation under
 * OUTPUT2. `outputRate` is what an admin has since made that code worth.
 */
function retryFenceState(outputRate: number, persistedSyncs?: unknown) {
  const base = baseState()
  return baseState({
    orders: [{
      ...base.orders[0],
      status: 'REFUNDED',
      refundStatus: 'FULL',
      totalBase: 12,
      taxBase: 2,
      taxRateName: 'Standard',
      currency: 'GBP',
      taxForeign: 2,
      shippingForeign: 0,
      revenueDeferredDate: new Date('2026-01-01'),
      unearnedRevenueAmount: 12,
    }],
    lines: [{
      id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Widget',
      qty: 1, totalBase: 10, totalForeign: 10, taxForeign: 2,
      taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
    }],
    refunds: [{
      id: 'refund-1', orderId: 'order-1', creditNoteNumber: 'CN-2026-00001', externalRefundId: null,
      reason: 'Customer return', totalForeign: 10, totalBase: 10, returnWarehouseId: null,
      accountingRetryRequired: true, accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: persistedSyncs ?? null,
    }],
    refundLines: [{
      id: 'refund-line-1', refundId: 'refund-1', salesOrderLineId: 'line-1', productId: 'product-1',
      description: 'Widget', qty: 1, unitPriceForeign: 10, unitPriceBase: 10,
      totalForeign: 10, totalBase: 10,
      // The identity resolved AT CREATION, when OUTPUT2 was worth the 20% the line was sold at.
      accountingTaxType: 'OUTPUT2', reverseCharge: false, lineKind: 'sale',
    }],
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', rate: outputRate, active: true, usedFor: 'SALES' }],
  })
}

const CREDIT_NOTE_SYNC = [{
  type: 'CREDIT_NOTE' as const,
  referenceType: 'SalesOrderRefund',
  referenceId: 'refund-1',
  idempotencyKey: 'sales-order-refund:refund-1:credit-note',
  payload: { lineAmountsIncludeTax: false, lines: [{ unitAmount: 10, taxType: 'OUTPUT2' }] },
}]

test('an accounting retry re-prices the snapshotted identity and refuses a moved rate (o3d-w00 Codex r8 #4)', async () => {
  // Unchanged configuration: the retry re-stages exactly as before.
  const unchanged = await retrySalesOrderRefundAccounting(createClient(retryFenceState(0.2)), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(unchanged.success, true)

  // OUTPUT2 edited to 5% since the refund was created. The snapshot still says OUTPUT2, so nothing
  // about the refund has moved — but the credit note it re-stages would now come to £10.50 against the
  // £12.00 the customer's money says this line is worth.
  const state = retryFenceState(0.05)
  const moved = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(moved.success, false)
  const error = moved.success === false ? moved.error : ''
  assert.match(error, /This refund is recorded, but its credit note has NOT been raised/)
  assert.match(error, /returned 12\.00 of the customer's money/)
  assert.match(error, /credit note would come to 10\.50/)
  assert.match(error, /stays on the accounting retry list/)
  assert.equal(state.refunds[0].accountingRetryRequired, true, 'and stays visible for an operator')
})

test('an accounting retry that REPLAYS a persisted credit note is fenced too (o3d-w00 Codex r8 #4)', async () => {
  // The shortcut path: the credit note was already staged and is simply re-queued. It carries the same
  // stale identity, so it needs the same re-pricing — replaying a payload is not evidence that the
  // payload is still right.
  const replayed = await retrySalesOrderRefundAccounting(createClient(retryFenceState(0.05, CREDIT_NOTE_SYNC)), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(replayed.success, false)
  assert.match(replayed.success === false ? replayed.error : '', /credit note would come to 10\.50/)

  // A retry that re-queues no credit note carries no tax identity to be wrong about, and is not held up.
  const cogsOnly = [{
    type: 'COGS_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal',
    payload: { date: '2026-01-03', reference: 'COGS reversal: SO-1', lines: [] },
  }]
  const unaffected = await retrySalesOrderRefundAccounting(createClient(retryFenceState(0.05, cogsOnly)), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(unaffected.success, true)
})

test('an accounting retry refuses a snapshotted code IMS can no longer price (o3d-w00 Codex r8 #4)', async () => {
  // The code was mapped when the refund was created and is not mapped now. An unmapped code is not a 0%
  // one — it is a code IMS cannot say the value of — and that is as true on the retry as at creation.
  const state = retryFenceState(0.2)
  state.taxRates = [{ name: 'Standard', accountingTaxType: 'SOMETHINGELSE', rate: 0.2, active: true, usedFor: 'SALES' }]
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /which no IMS tax rate is mapped to/)
})

test('an accounting retry with no credit note being posted is not fenced (o3d-w00 Codex r8 #4/#6)', async () => {
  // Same gate as creation: with no credit note going to the ledger there is no total to be wrong about.
  const result = await retrySalesOrderRefundAccounting(createClient(retryFenceState(0.05)), {
    refundId: 'refund-1',
    accountingSettings,
  })
  assert.equal(result.success, true)
})

/**
 * o3d-w00 (Codex r9 #2): the SAME chargeback as the r8 #5 writer tests, already recorded, with only
 * its credit note outstanding.
 *
 * The persisted refund lines are derived from `buildChargebackRefundLines` rather than written out by
 * hand, for the reason r8 #5 recorded: a hand-written chargeback fixture drops the discount leg the
 * builder actually emits, and then tests a shape that never reaches either fence. The stored
 * `accountingTaxType` is what the writer snapshotted — the goods under their own code, shipping and
 * the mirrored discount under the ORDER DEFAULT, which is the identity the invoice posted them under.
 */
function retryChargebackState(orderDefaultRate: number, overrides: Record<string, unknown> = {}) {
  const state = chargebackState(orderDefaultRate, {
    status: 'REFUNDED',
    refundStatus: 'FULL',
    discountAmount: 4,
    // £20.00 of line VAT plus the £1.20 the order records over and above its lines (£2.00 of shipping
    // VAT less £0.80 on the order discount) — the figure the combined leg is checked against.
    taxForeign: 21.2,
    taxBase: 21.2,
    revenueDeferredDate: new Date('2026-01-01'),
    unearnedRevenueAmount: 106,
    ...overrides,
  } as Parameters<typeof chargebackState>[1])
  state.refunds = [{
    id: 'refund-1', orderId: 'order-1', creditNoteNumber: 'CN-2026-00001', externalRefundId: null,
    reason: 'Payment reversed (chargeback)', totalForeign: 106, totalBase: 106, returnWarehouseId: null,
    chargeback: true,
    accountingRetryRequired: true, accountingWarning: 'Previous accounting queueing failed',
    accountingRetrySyncs: null,
  }]
  state.refundLines = chargebackLines(4).map((refundLine, index) => ({
    id: `refund-line-${index + 1}`,
    refundId: 'refund-1',
    salesOrderLineId: refundLine.lineId ?? null,
    productId: refundLine.productId ?? null,
    description: refundLine.description,
    qty: refundLine.qty,
    unitPriceForeign: refundLine.qty > 0 ? refundLine.totalBase / refundLine.qty : 0,
    unitPriceBase: refundLine.qty > 0 ? refundLine.totalBase / refundLine.qty : 0,
    totalForeign: refundLine.totalBase,
    totalBase: refundLine.totalBase,
    lineKind: refundLine.lineKind,
    // Shipping and the mirrored discount posted under the ORDER default; the goods under their own.
    accountingTaxType: refundLine.lineKind === 'sale' ? 'OUTPUTGOODS' : 'OUTPUT2',
    reverseCharge: false,
  }))
  return state
}

test("an accounting retry checks the chargeback's shipping and discount legs TOGETHER (o3d-w00 Codex r9 #2)", async () => {
  // r8 added the combined leg at the WRITER (#5) and fenced the retry (#4) — separately, so the route
  // that posts a credit note WITHOUT creating a refund never asked the one question neither leg can be
  // asked alone. The credit note is per-refund and attached to POSTING, not to creation, so a rate
  // edit between the failure and the retry has to be caught on this route too.
  //
  // Sanity first: the shipping leg CANNOT carry this on its own here. Its VAT is the order total's
  // residue over its lines, which on a createSalesOrder order carrying a discount is
  // `shipping VAT − discount VAT` — two figures IMS cannot separate — so the per-leg check declines to
  // derive anything and passes. Only the pair is checkable.
  const unchanged = await retrySalesOrderRefundAccounting(createClient(retryChargebackState(0.2)), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(unchanged.success, true, 'an unchanged tax configuration re-stages symmetrically')

  // OUTPUT2 edited 20% → 5% since the chargeback was recorded. The pair posts 10.00 − 4.00 = 6.00 net
  // under it, which now unwinds 6.30 against the 7.20 the invoice charged for the same pair.
  const state = retryChargebackState(0.05)
  const moved = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(moved.success, false)
  const error = moved.success === false ? moved.error : ''
  assert.match(error, /This refund is recorded, but its credit note has NOT been raised/)
  assert.match(error, /reversed shipping and order discount together/)
  assert.match(error, /returned 7\.20 of the customer's money/)
  assert.match(error, /credit note would come to 6\.30/)
  assert.equal(state.refunds[0].accountingRetryRequired, true, 'and stays visible for an operator')

  // Same scoping as the writer's, and for the same reason: where the order total is the plain SUM of
  // its components (a WooCommerce import) the discount's VAT was never in it, the residue is
  // shipping's VAT alone, and the shipping leg is checked on its own instead.
  const woo = await retrySalesOrderRefundAccounting(
    createClient(retryChargebackState(0.05, { shoppingConnectors: ['woocommerce'], taxForeign: 22, taxBase: 22 })),
    { refundId: 'refund-1', accountingSettings, creditNotePostingEnabled: true },
  )
  assert.equal(woo.success, false)
  const wooError = woo.success === false ? woo.error : ''
  assert.match(wooError, /The refunded shipping returned 12\.00 of the customer's money/)
  assert.doesNotMatch(wooError, /together/)

  // And an ordinary (non-chargeback) refund is not combined at all: it credits some arbitrary part of
  // shipping and of the discount, so their combined net is not the amount that residue is the VAT of.
  const ordinary = retryChargebackState(0.05)
  ordinary.refunds[0].chargeback = false
  const ordinaryResult = await retrySalesOrderRefundAccounting(createClient(ordinary), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(ordinaryResult.success, true, 'nothing checkable, so nothing refused')
})

test('a line credits nothing only when BOTH its columns are nothing (o3d-w00 Codex r9 #3)', async () => {
  // r8 #2 stopped the fence pricing the tax code of a line nobody is crediting, so a quarantine's
  // remedy could carry a park's returned UNITS through on a fully-discounted line. It tested ONE of
  // the two money columns a refund line carries, and they are written independently.
  //
  // ZERO BASE, MONEY IN FOREIGN. The line credits the customer in the order's currency, so its
  // identity has to be priced like any other. (This direction already held — netForeignOf reads the
  // foreign column first — and is kept as the regression guard for it.)
  const foreignOnly = fallsBackToOrderDefaultState(2)
  foreignOnly.taxRates = []
  const foreignOnlyResult = await createSalesOrderRefund(createClient(foreignOnly), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, qty: 1, totalForeign: 10, totalBase: 0 }],
    reason: 'Customer return',
    externalRefundId: 8907,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(foreignOnlyResult.success, false, 'a foreign-currency credit is a credit')
  assert.match(
    foreignOnlyResult.success === false ? foreignOnlyResult.error : '',
    /Widget has no accounting tax code/,
    'and it is refused BECAUSE its identity could not be priced, not for some unrelated reason',
  )

  // ZERO FOREIGN, MONEY IN BASE. The mirror image, and the one that was open: the foreign column is
  // `Decimal @default(0)`, so a caller that states only base money — or a legacy row — reaches the
  // fence with a real amount and a zero foreign figure, and was skipped as crediting nothing.
  const baseOnly = fallsBackToOrderDefaultState(2)
  baseOnly.taxRates = []
  const baseOnlyResult = await createSalesOrderRefund(createClient(baseOnly), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, qty: 1, totalForeign: 0, totalBase: 10 }],
    reason: 'Customer return',
    externalRefundId: 8908,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(baseOnlyResult.success, false, 'a base-currency credit is a credit too')
  assert.match(
    baseOnlyResult.success === false ? baseOnlyResult.error : '',
    /Widget has no accounting tax code/,
    'the same refusal, for the same reason — the skip must not read one column and call it the line',
  )

  // And a line that really does credit nothing is still waved through, so r8 #2's remedy still works.
  const nothing = fallsBackToOrderDefaultState(2)
  nothing.taxRates = []
  const nothingResult = await createSalesOrderRefund(createClient(nothing), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, qty: 1, totalForeign: 0, totalBase: 0 }],
    reason: 'Returned, credited on an earlier refund',
    externalRefundId: 8909,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(nothingResult.success, true, 'the units come back; no credit-note total exists to be wrong about')
})

test('the accounting retry reads BOTH money columns before skipping a line (o3d-w00 Codex r9 #3)', async () => {
  // The same asymmetry on the posting route that never creates anything. SalesOrderRefundLine
  // .totalForeign defaults to 0, so a legacy row carries its whole credit in totalBase — and the retry
  // re-stages that credit note while skipping the line entirely, unpriced, whatever the tax table now
  // says about the code it posts under.
  const state = retryFenceState(0.05)
  state.refundLines[0] = { ...state.refundLines[0], totalForeign: 0, totalBase: 10 }
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /credit note would come to 10\.50/)

  // A row with nothing in EITHER column credits nothing and is still left alone.
  const empty = retryFenceState(0.05)
  empty.refundLines[0] = { ...empty.refundLines[0], totalForeign: 0, totalBase: 0 }
  const emptyResult = await retrySalesOrderRefundAccounting(createClient(empty), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(emptyResult.success, true)
})


test('an accounting retry reads the PERSISTED line kind, not productId (o3d-w00 #4)', async () => {
  // The retry built its replay lines with `line.productId ? 'sale' : 'shipping'` — the historical
  // inference reconstructReplayLine was written to replace, still open on this path. A monetary-only
  // refund line (no product, positive amount) is a SALE line, and reconstructing it as shipping posts
  // the revenue reversal to the shipping account on retry but not on the first attempt. Visible here
  // through the fence, which prices a sale line against the order's GOODS and a shipping line against
  // the shipping residue, and names the target it refused.
  const state = retryFenceState(0.05)
  state.orders[0].shippingForeign = 10
  state.orders[0].taxForeign = 4
  state.refundLines[0] = {
    ...state.refundLines[0],
    salesOrderLineId: null,
    productId: null,
    description: 'Goodwill refund',
    qty: 0,
    lineKind: 'sale',
  }
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  const error = result.success === false ? result.error : ''
  assert.match(error, /Goodwill refund returned/, 'reconstructed as the SALE line it was created as')
  assert.doesNotMatch(error, /The refunded shipping/)
})

test('a refund line that credits NOTHING is not fenced on its tax code (o3d-w00 Codex r8 #2)', async () => {
  // The hand-recording path now carries a quarantined park's returned UNITS through on lines the
  // operator credited no money against, so the writer sees qty > 0 with a zero amount. Zero cannot be
  // re-grossed into a wrong total, and pricing its identity would refuse the whole refund over a tax
  // code no money is posting under — turning the fix for the silent write-off into a new dead end.
  const state = fallsBackToOrderDefaultState(2)
  // The order default no longer resolves at all, so any line priced through it is refused.
  state.taxRates = []
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, qty: 1, totalForeign: 0, totalBase: 0 }],
    reason: 'Returned, credited on an earlier refund',
    externalRefundId: 8905,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, true, 'the units come back; no credit-note total exists to be wrong about')

  // The same line carrying money IS refused, so the skip is scoped to "credits nothing", not to the line.
  const withMoney = await createSalesOrderRefund(createClient(fallsBackToOrderDefaultState(2)), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND }],
    reason: 'Customer return',
    externalRefundId: 8906,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })
  assert.equal(withMoney.success, true, 'control: the same line prices fine when its code resolves')
})

test('retrySalesOrderRefundAccounting replays persisted syncs after full refund clears deferral dates', async () => {
  const persistedSyncs = [{
    type: 'COGS_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal',
    payload: {
      date: '2026-01-03',
      reference: 'COGS reversal: SO-1',
      lines: [
        { accountCode: '1200', description: 'COGS reversal: SO-1', debit: 20 },
        { accountCode: '5000', description: 'COGS reversal: SO-1', credit: 20 },
      ],
    },
  }]
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null,
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Full return',
      totalForeign: 100,
      totalBase: 100,
      returnWarehouseId: null,
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: persistedSyncs,
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 100,
      totalBase: 100,
    }],
  })

  // o3d-i0o6 r3: this fixture's A2 debit is a PROVED one — one pass, one SYNCED journal, this
  // ledger. Before r3 it leaned on `unattributed` handing back the recorded figure, which no
  // longer authorises a credit.
  withRecordedA2Journal(state, { status: 'SYNCED' })
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    // o3d-i0o6 r3: the ledger this refund would post to. The A2 proof refuses without one, and
    // these fixtures describe a debit proved to stand in these books.
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.deepEqual(result.success ? result.accountingSyncs : [], persistedSyncs)
  assert.equal(state.movements.length, 0)
})

/**
 * o3d-r5uk — A PIN NAMING A RETIRED LEDGER REFUSES THE RETRY; IT IS NOT DROPPED.
 *
 * `SalesOrderRefund.accountingRetrySyncs` is JSON and retiring a connector deletes no rows, so a
 * staged reversal can still carry `connector: 'retired-ledger'`. An ABSENT `connector` means "resolve
 * the active connector" (RefundAccountingSyncRequest's own doc), so narrowing the parser's pin check
 * to the registry turned a stored retired-connector pin into an UNPINNED request — and the retry would
 * have re-queued a reversal proved against that connector into Xero's books. The correct answer is
 * `refused`: the posting left owed and visible.
 *
 * The refusal has to happen HERE rather than by dropping the entry, because an entry that parses to
 * nothing empties `persistedSyncs`, and an empty persisted stage takes a different branch whose
 * success clears `accountingRetryRequired` and nulls `accountingRetrySyncs` — erasing the only
 * durable mark that the accounting was unfinished.
 */
function retiredLedgerPinnedRetryFixture() {
  const persistedSyncs = [{
    type: 'COGS_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal',
    connector: 'retired-ledger',
    payload: {
      date: '2026-01-03',
      reference: 'COGS reversal: SO-1',
      lines: [
        { accountCode: '1200', description: 'COGS reversal: SO-1', debit: 20 },
        { accountCode: '5000', description: 'COGS reversal: SO-1', credit: 20 },
      ],
    },
  }]
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null,
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Full return',
      totalForeign: 100,
      totalBase: 100,
      returnWarehouseId: null,
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: persistedSyncs,
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 100,
      totalBase: 100,
    }],
  })
  withRecordedA2Journal(state, { status: 'SYNCED' })
  return { state, persistedSyncs }
}

test('a retry stage pinned to the RETIRED ledger is refused by name, not re-queued into Xero', async () => {
  const { state, persistedSyncs } = retiredLedgerPinnedRetryFixture()

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, false, 'an unroutable pin must refuse — dropping it posts to Xero')
  const error = result.success ? '' : String(result.error)
  assert.match(error, /retired-ledger/, 'the refusal must NAME the ledger that caused it')
  assert.match(error, /no longer ships/)
  // The staged reversals are still on the row and the flag is still set: nothing was consumed.
  assert.deepEqual(state.refunds[0].accountingRetrySyncs, persistedSyncs)
  assert.equal(state.refunds[0].accountingRetryRequired, true)
  assert.equal(state.movements.length, 0)
})

test('the same fixture pinned to a SERVICED ledger still replays — the refusal is about the pin, not the shape', async () => {
  // The control. Without it, "refused" above could be any of the retry's other refusals.
  const { state, persistedSyncs } = retiredLedgerPinnedRetryFixture()
  const xeroPinned = persistedSyncs.map((sync) => ({ ...sync, connector: 'xero' }))
  state.refunds[0].accountingRetrySyncs = xeroPinned

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.deepEqual(result.success ? result.accountingSyncs : [], xeroPinned, 'the pin survives the round trip')
})

test('unserviceableRefundAccountingRetryPins reads the RAW stage, distinct and sorted', async () => {
  const { unserviceableRefundAccountingRetryPins } = await import('../../../lib/domain/sales/refund-service.ts')
  assert.deepEqual(unserviceableRefundAccountingRetryPins(null), [])
  assert.deepEqual(unserviceableRefundAccountingRetryPins([]), [])
  assert.deepEqual(unserviceableRefundAccountingRetryPins([{ connector: 'xero' }]), [])
  assert.deepEqual(unserviceableRefundAccountingRetryPins([{ connector: '  ' }]), [], 'blank is not a pin')
  assert.deepEqual(unserviceableRefundAccountingRetryPins([{}]), [], 'unpinned is not unserviceable')
  assert.deepEqual(
    unserviceableRefundAccountingRetryPins([
      { connector: 'retired-ledger' },
      { connector: 'xero' },
      { connector: 'retired-ledger' },
      { connector: 'sage' },
    ]),
    ['retired-ledger', 'sage'],
  )
})

test('applyReturnInboundStockTx returns existing movement rows without duplicating stock', async () => {
  const state = baseState({
    movements: [{
      productId: 'product-1',
      qty: 1,
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      toWarehouseId: 'warehouse-returns',
    }],
  })

  const rows = await applyReturnInboundStockTx(createClient(state) as Parameters<typeof applyReturnInboundStockTx>[0], {
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    warehouseId: 'warehouse-returns',
    rows: [{ productId: 'product-1', qty: 1, unitCostBase: 10 }],
    note: 'Refund return',
  })

  assert.deepEqual(rows, [{ productId: 'product-1', sku: 'PRODUCT-1', qty: 1 }])
  assert.equal(state.movements.length, 1)
  assert.equal(state.stockLevels.length, 0)
  assert.equal(state.costLayers.length, 0)
})

test('retrySalesOrderRefundAccounting stages accounting and return stock for an existing refund', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'PARTIALLY_REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Customer return',
      totalForeign: 50,
      totalBase: 50,
      returnWarehouseId: 'warehouse-returns',
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting staging failed',
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 1,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 50,
      totalBase: 50,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(result.success && result.accountingSyncs[0].type, 'COGS_REVERSAL')
  assert.equal(
    result.success && result.accountingSyncs[0].idempotencyKey,
    'sales-order-refund:refund-1:cogs-reversal',
  )
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '1.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }])
  assert.equal(state.movements[0].productId, 'product-1')
  assert.equal(state.movements[0].referenceType, 'SalesOrderRefund')
  assert.equal(state.movements[0].referenceId, 'refund-1')
  assert.equal(state.stockLevels[0].quantity, 1)
  assert.equal(state.executeRawCalls, 1)
})

test('retrySalesOrderRefundAccounting does not restock allocation-only refund rows', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'PARTIALLY_REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Customer return',
      totalForeign: 100,
      totalBase: 100,
      returnWarehouseId: 'warehouse-returns',
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting staging failed',
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 100,
      totalBase: 100,
    }],
    allocations: [{
      id: 'allocation-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-main',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.equal(result.success, false)
  assert.equal(
    result.success ? '' : result.error,
    'Refund was created, but accounting reversal staging failed: Cannot restock product product-1 for refund: no shipment line exists on the original order. Process as cash-only or refund a shipped line. The refunded units stay reserved until this is finished. IMS retries by itself every 15 minutes while accounting sync is on.',
  )
  assert.equal(state.movements.length, 0)
  assert.equal(state.stockLevels.length, 0)
  assert.equal(state.refunds[0].accountingRetryRequired, true)
})

test('retrySalesOrderRefundAccounting requires a pending accounting failure', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'PARTIALLY_REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Customer return',
      totalForeign: 50,
      totalBase: 50,
      returnWarehouseId: 'warehouse-returns',
      accountingRetryRequired: false,
      accountingWarning: null,
    }],
  })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.deepEqual(result, {
    success: false,
    error: 'No failed refund accounting action is pending for this refund', notWaiting: true,
  })
})

test('retrySalesOrderRefundAccounting uses persisted sales line identity and refund-scoped stock returns', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'PARTIALLY_REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    lines: [
      { id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
      { id: 'line-2', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 },
    ],
    refunds: [{
      id: 'prior-refund',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Earlier return',
      totalForeign: 50,
      totalBase: 50,
      returnWarehouseId: 'warehouse-returns',
      accountingRetryRequired: false,
      accountingWarning: null,
    }, {
      id: 'refund-2',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00002',
      externalRefundId: null,
      reason: 'Customer return',
      totalForeign: 50,
      totalBase: 50,
      returnWarehouseId: 'warehouse-returns',
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting staging failed',
    }],
    refundLines: [{
      id: 'prior-refund-line',
      refundId: 'prior-refund',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 1,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 50,
      totalBase: 50,
      costLayerSnapshot: [{
        costLayerId: 'layer-1',
        qty: 1,
        unitCostBase: 10,
        shipmentLineId: 'shipment-line-1',
        source: 'shipment',
      }],
    }, {
      id: 'refund-line-2',
      refundId: 'refund-2',
      salesOrderLineId: 'line-2',
      productId: 'product-1',
      description: 'Product 1',
      qty: 1,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 50,
      totalBase: 50,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 25,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 1,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }],
      }, {
        id: 'shipment-line-2',
        lineId: 'line-2',
        qty: 1,
        costLayerSnapshot: [{ costLayerId: 'layer-2', qty: 1, unitCostBase: 15 }],
      }],
    }],
    costLayers: [
      { id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 1, unitCostBase: 10 },
      { id: 'layer-2', productId: 'product-1', poLineId: 'po-line-2', receivedQty: 1, unitCostBase: 15 },
    ],
    movements: [{ productId: 'product-1', qty: 1, referenceType: 'SalesOrderRefund', referenceId: 'prior-refund' }],
  })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-2',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[1].costLayerSnapshot, [{
    costLayerId: 'layer-2',
    qty: '1.000000',
    unitCostBase: '15.000000',
    shipmentLineId: 'shipment-line-2',
    source: 'shipment',
  }])
  assert.equal(state.movements.length, 2)
  assert.equal(state.movements[1].referenceType, 'SalesOrderRefund')
  assert.equal(state.movements[1].referenceId, 'refund-2')
})

// scjz.70 / .42a: full-order chargeback refund-line selection (pure).
test('buildChargebackRefundLines: full order with no prior refunds keeps qty + value exact', () => {
  const lines = buildChargebackRefundLines({
    lines: [
      { lineId: 'l1', productId: 'p1', description: 'Widget', qty: 3, totalBase: 30 },
      { lineId: 'l2', productId: 'p2', description: 'Gadget', qty: 1, totalBase: 12.5 },
    ],
  })
  assert.deepEqual(
    lines.map((l) => ({ lineId: l.lineId, qty: l.qty, totalBase: l.totalBase, lineKind: l.lineKind })),
    [
      { lineId: 'l1', qty: 3, totalBase: 30, lineKind: 'sale' },
      { lineId: 'l2', qty: 1, totalBase: 12.5, lineKind: 'sale' },
    ],
  )
})

test('buildChargebackRefundLines: preserves 4dp totals (no cent-rounding) — Codex P2', () => {
  // Decimal(18,4) totals must survive intact; rounding to 2dp would understate.
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Frac', qty: 1, totalBase: 12.3456 }],
  })
  assert.equal(lines[0]!.totalBase, 12.3456)
})

test('buildChargebackRefundLines: includes remaining shipping as a shipping-kind line — Codex P2', () => {
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 1, totalBase: 10 }],
    shipping: { totalBase: 5.5, priorRefundedBase: 1.5 },
  })
  const ship = lines.find((l) => l.lineKind === 'shipping')
  assert.ok(ship)
  assert.equal(ship.productId, null)
  assert.equal(ship.qty, 0)
  assert.equal(ship.totalBase, 4) // 5.5 − 1.5 remaining
})

test('buildChargebackRefundLines: order discount mirrored as a negative discount line, goods at full value — scjz.71', () => {
  // Goods 100 + shipping 10, a £10 order discount: the invoice posted full goods +
  // a separate −10 discount line, so the chargeback mirrors it (no goods scaling).
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 1, totalBase: 100 }],
    shipping: { totalBase: 10 },
    discount: { totalBase: 10 },
  })
  const sale = lines.find((l) => l.lineKind === 'sale')!
  const ship = lines.find((l) => l.lineKind === 'shipping')!
  const disc = lines.find((l) => l.lineKind === 'discount')!
  assert.equal(sale.totalBase, 100) // goods at FULL value — not scaled
  assert.equal(ship.totalBase, 10)
  assert.equal(disc.totalBase, -10) // negative discount line, mirrors the invoice
  assert.equal(disc.productId, null)
  assert.equal(disc.qty, 0)
  // Net reversed = goods + shipping − discount = the order's net total.
  assert.equal(sale.totalBase + ship.totalBase + disc.totalBase, 100)
})

test('buildChargebackRefundLines: no discount line emitted when no order discount — scjz.71', () => {
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 2, totalBase: 50 }],
    shipping: { totalBase: 5 },
  })
  assert.equal(lines.find((l) => l.lineKind === 'sale')!.totalBase, 50)
  assert.equal(lines.find((l) => l.lineKind === 'shipping')!.totalBase, 5)
  assert.equal(lines.some((l) => l.lineKind === 'discount'), false)
})

test('buildChargebackRefundLines: fully-refunded shipping is dropped', () => {
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 1, totalBase: 10 }],
    shipping: { totalBase: 5, priorRefundedBase: 5 },
  })
  assert.equal(lines.some((l) => l.lineKind === 'shipping'), false)
})

test('buildChargebackRefundLines: prior refunds reduce remaining qty AND remaining value', () => {
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 4, totalBase: 100 }],
    priorRefundedQtyByLineId: { l1: 1 },
    priorRefundedBaseByLineId: { l1: 25 },
  })
  assert.deepEqual(
    lines.map((l) => ({ qty: l.qty, totalBase: l.totalBase })),
    [{ qty: 3, totalBase: 75 }],
  )
})

test('buildChargebackRefundLines: non-proportional prior refund (price-only) reduces value not qty — Codex P2', () => {
  // A £10 price-only adjustment with no quantity: remaining qty unchanged, value − 10.
  const lines = buildChargebackRefundLines({
    lines: [{ lineId: 'l1', productId: 'p1', description: 'Widget', qty: 4, totalBase: 100 }],
    priorRefundedBaseByLineId: { l1: 10 },
  })
  assert.deepEqual(
    lines.map((l) => ({ qty: l.qty, totalBase: l.totalBase })),
    [{ qty: 4, totalBase: 90 }],
  )
})

test('buildChargebackRefundLines: fully-refunded (qty + value) and zero lines are dropped', () => {
  const lines = buildChargebackRefundLines({
    lines: [
      { lineId: 'l1', productId: 'p1', description: 'Done', qty: 2, totalBase: 20 },
      { lineId: 'l2', productId: 'p2', description: 'Zero', qty: 0, totalBase: 0 },
      { lineId: 'l3', productId: 'p3', description: 'Keep', qty: 1, totalBase: 10 },
    ],
    priorRefundedQtyByLineId: { l1: 2 },
    priorRefundedBaseByLineId: { l1: 20 },
  })
  assert.deepEqual(lines.map((l) => l.lineId), ['l3'])
})

// ---------------------------------------------------------------------------
// bcz9.4: COGS-reversal subledger recording at queue time
// ---------------------------------------------------------------------------

test('resolveRefundCogsReversalBase prefers the 6dp structured base over 2dp credit lines', () => {
  const base = resolveRefundCogsReversalBase({
    date: '2026-01-02',
    _cogsReversalBase: 10.123456,
    lines: [
      { accountCode: '630', debit: 10.12 },
      { accountCode: '500', credit: 10.12 },
    ],
  })
  assert.equal(base, 10.123456)
})

test('resolveRefundCogsReversalBase falls back to summed credit lines without a structured base', () => {
  const base = resolveRefundCogsReversalBase({
    date: '2026-01-02',
    lines: [
      { accountCode: '630', debit: 7.5 },
      { accountCode: '500', credit: 7.5 },
    ],
  })
  assert.equal(base, 7.5)
})

test('resolveRefundCogsReversalBase returns null when no positive base is present', () => {
  assert.equal(resolveRefundCogsReversalBase({ date: '2026-01-02', lines: [{ credit: 0 }] }), null)
  assert.equal(resolveRefundCogsReversalBase({ date: '2026-01-02' }), null)
  assert.equal(resolveRefundCogsReversalBase(null), null)
})

function cogsLedgerProbe(): { rows: Array<Record<string, unknown>>; client: RefundServiceClient } {
  const rows: Array<Record<string, unknown>> = []
  const client = {
    cogsSubledgerMovement: {
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        rows.push(create)
        return create
      },
    },
  } as unknown as RefundServiceClient
  return { rows, client }
}

const cogsReversalSync: RefundAccountingSyncRequest = {
  type: 'COGS_REVERSAL',
  referenceType: 'SalesOrderRefund',
  referenceId: 'refund-9',
  idempotencyKey: 'sales-order-refund:refund-9:cogs-reversal',
  payload: {
    date: '2026-01-02',
    reference: 'COGS reversal',
    _cogsReversalBase: 10.123456,
    lines: [
      { accountCode: '630', description: 'COGS reversal', debit: 10.12 },
      { accountCode: '500', description: 'COGS reversal', credit: 10.12 },
    ],
  },
}

test('recordRefundCogsReversalFromSync writes the negative 6dp row when the reversal will post', async () => {
  const { rows, client } = cogsLedgerProbe()
  await recordRefundCogsReversalFromSync(client, cogsReversalSync, true)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sourceType, 'REFUND_REVERSAL')
  assert.equal(rows[0].sourceRef, 'refund-9')
  assert.equal(rows[0].idempotencyKey, 'sales-order-refund:refund-9:cogs-reversal')
  assert.equal(Number(rows[0].baseDelta), -10.123456)
})

test('recordRefundCogsReversalFromSync is a no-op when the reversal will not post', async () => {
  const { rows, client } = cogsLedgerProbe()
  await recordRefundCogsReversalFromSync(client, cogsReversalSync, false)
  assert.equal(rows.length, 0)
})

test('recordRefundCogsReversalFromSync ignores non-COGS_REVERSAL syncs', async () => {
  const { rows, client } = cogsLedgerProbe()
  const unearned: RefundAccountingSyncRequest = { ...cogsReversalSync, type: 'UNEARNED_REV_REVERSAL' }
  await recordRefundCogsReversalFromSync(client, unearned, true)
  assert.equal(rows.length, 0)
})

// ---------------------------------------------------------------------------
// o3d-mrwu — a refund/chargeback row is born OWING its accounting.
//
// The refund transaction COMMITS before stageRefundAccountingReversals runs. While
// accountingRetryRequired defaulted to false, a crash in that window left a committed
// row with no queued reversal and nothing marking it unfinished — so the concurrency
// guard read it as a completed reversal and refused the other source, while the poller
// read the false flag as completion and advanced. Both acknowledged; no reversal
// recoverable. The flag now starts true and is cleared ONLY by successful staging.
// ---------------------------------------------------------------------------

test('a refund that owes accounting is created with accountingRetryRequired set (o3d-mrwu)', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  // Capture the flag as it stood when the row was FIRST written, i.e. at the moment the
  // transaction would have committed — before staging gets a chance to clear it.
  let flagAtCreate: unknown
  const client = createClient(state)
  const realCreate = client.salesOrderRefund.create.bind(client.salesOrderRefund)
  client.salesOrderRefund.create = (async (args: { data: Record<string, unknown> }) => {
    flagAtCreate = args.data.accountingRetryRequired
    return realCreate(args as never)
  }) as unknown as typeof client.salesOrderRefund.create

  const result = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    accountingSettings,
    chargeback: true,
  })

  assert.equal(result.success, true)
  assert.equal(
    flagAtCreate,
    true,
    'the row must commit already marked as owing accounting — a crash before staging must be visible',
  )
  // o3d-2sm1 r6: STAGING SUCCEEDING NO LONGER CLEARS IT. The obligation is carried through the
  // caller's queueing phase, because staging is not the last thing that has to happen — the syncs it
  // recorded still have to be queued, and a crash in between left a refund owing accounting with
  // nothing queued and nothing marking it unfinished.
  assert.equal(
    state.refunds[0]?.accountingRetryRequired,
    true,
    'the row still owes its accounting when the service hands back — nothing has been queued yet',
  )
  assert.deepEqual(
    state.refunds[0]?.accountingRetrySyncs,
    [],
    'and it carries the record of what staging produced, so a retry can re-queue exactly that',
  )

  // The caller then queues those syncs and clears the flag, which is the only thing that does.
  settleRefundAccountingQueueing(state)
  assert.equal(state.refunds[0]?.accountingRetryRequired, false, 'discharged after queueing, not before')
})

test('a crash between commit and staging leaves the reversal recoverable, not silently complete (o3d-mrwu)', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })

  // Simulate the crash: the refund transaction commits, then the process dies before the
  // post-commit update that records the staged syncs. The row is left exactly as committed.
  const client = createClient(state)
  client.salesOrderRefund.update = (async () => {
    throw new Error('process died before staging was recorded')
  }) as unknown as typeof client.salesOrderRefund.update

  await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    accountingSettings,
    chargeback: true,
  }).catch(() => { /* the crash itself is not what this test asserts */ })

  assert.equal(state.refunds.length, 1, 'the refund row committed')
  assert.equal(
    state.refunds[0]?.accountingRetryRequired,
    true,
    'it must still be marked as owing accounting — this is what makes the reversal recoverable, '
      + 'and what stops the guard and the poller both reading it as complete',
  )
})

test('o3d-w00/o3d-n8p: a second refund on an order with a LEGACY-basis refund fails closed and quarantines', async () => {
  // The operationally consequential half of the basis marker, pinned explicitly because it
  // changes what happens to real money on real orders.
  //
  // Every refund written before the totals_basis migration has a NULL basis, and a NULL row's
  // stored total may be GROSS. Summing it with a new NET total is not sound: a legacy £60 gross
  // plus a new £60 net passes a 60+60=120 ceiling on a £120 order, yet the new line grosses up to
  // £72 — £132 of credit against £120 of goods. Converting a legacy mixed-rate gross refund back
  // to net is undecidable, so there is no safe automatic reconciliation.
  //
  // Hence: refuse and park for a human. This means an order carrying a pre-migration refund will
  // NOT take a second automated refund — it quarantines instead. That is deliberate, and it is
  // the behaviour someone working the exceptions inbox has to be ready for.
  const state = reversalRaceState()
  state.refunds.push({
    id: 'refund-legacy',
    orderId: 'order-1',
    creditNoteNumber: 'CN-0001',
    externalRefundId: 7001,
    reason: 'WooCommerce refund',
    totalForeign: 10,
    totalBase: 10,
    returnWarehouseId: null,
    chargeback: false,
    // No totalsBasis — exactly what every pre-migration row looks like.
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 10 }],
    reason: 'WooCommerce refund',
    externalRefundId: 7002,
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, false, 'a legacy-basis order does not take a second automated refund')
  assert.equal(result.success === false && result.quarantine, true, 'and it is parked, not merely failed')
  assert.match(result.success === false ? result.error : '', /legacy\/unknown amount basis/)
  assert.equal(state.refunds.length, 1, 'no second refund was written')
})

// ---------------------------------------------------------------------------
// o3d-kouj — THE COMPONENT FACTORS A REFUND REVERSES COME FROM THE LINE'S PIN.
//
// This is the money end of the snapshot. A refund is expressed in KIT units; the basis it relieves
// was recorded in COMPONENT units — by dispatch onto the shipment line, and by Group A2 onto the
// allocation row — in the units of the recipe the order was ALLOCATED from. Re-deriving the factors
// from the current graph makes the reversal reverse the wrong quantity of the right layers: too
// little and COGS never reconciles against inventory, too much and the take fails closed on
// "only M available across recorded shipments" and strands the refund in retry.
// ---------------------------------------------------------------------------

test('o3d-kouj: a kit re-composed AFTER dispatch still reverses the component units that actually shipped', async () => {
  // 3 kits shipped when 1 kit = 2 x comp-1, so 6 component units left and the shipment snapshot
  // holds 6. The catalogue has since been re-composed to 1 x comp-1. Reading the CURRENT graph
  // would reverse 3 units (£30) against 6 units of posted COGS (£60) — a permanent £30 hole
  // between the ledger and the goods.
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 150,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 150,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 60,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'kit-1',
      description: 'Kit',
      qty: 3,
      totalBase: 150,
      fulfillmentRequirements: {
        version: 1,
        productId: 'kit-1',
        graphVersion: 4,
        capturedAt: '2026-01-01T00:00:00.000Z',
        requirements: [{ productId: 'comp-1', factor: '2' }],
      },
    }],
    productGraph: {
      'kit-1': {
        type: 'KIT',
        // THE EDIT: the live recipe now needs ONE component per kit.
        productComponents: [{
          componentId: 'comp-1',
          qty: 1,
          component: { sku: 'COMP-1', type: 'SIMPLE', oversellAllowed: false },
        }],
      },
    },
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 150,
      cogsBatchAmount: 60,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        productId: 'comp-1',
        qty: 6,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 6, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'comp-1', poLineId: 'po-line-1', receivedQty: 6, unitCostBase: 10 }],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'kit-1', description: 'Kit', qty: 3, totalBase: 150 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [{
    costLayerId: 'layer-1',
    qty: '6.000000',
    unitCostBase: '10.000000',
    shipmentLineId: 'shipment-line-1',
    source: 'shipment',
  }], '3 kits x the PINNED factor of 2 = the 6 component units that were dispatched')
  assert.equal(state.movements[0].productId, 'comp-1')
  assert.equal(state.movements[0].qty, 6, 'and the same 6 units are restocked, not 3')
})

// ---------------------------------------------------------------------------
// o3d-o97 r3 — the records the postings write have to SURVIVE the sweep whose job is
// deleting old rows, PROVE they posted, name WHICH LEDGER, and BOUND what may be
// reversed. Every test below drives the real refund path and asserts the FIGURE on the
// Allocated Inventory credit, or the specific refusal — never bare success.
// ---------------------------------------------------------------------------

/**
 * A2 recorded the journal it raised: its DB-minted sync log id, the ledger, the account.
 *
 * o3d-o97 r5: and the journal ROW carries the DR Allocated Inventory line it actually raised. It
 * used to be seeded with `lines: []` — a journal that debits nothing anywhere — which is fine while
 * only the STATUS is read and becomes a fixture that cannot express the thing under test the moment
 * the lines are. `journalDebit` is the WINDOW's total (this order's recorded share is one member of
 * a whole day's batch), so it defaults well clear of any single order in these fixtures; the tests
 * that care set it deliberately. `journalLines: []` seeds the empty-journal case on purpose.
 */
function withRecordedA2Journal(
  state: State,
  overrides: {
    syncLogId?: string
    connector?: string
    accountCode?: string
    status?: string
    journalDebit?: number
    journalLines?: Array<{ accountCode?: string; debit?: number; credit?: number }>
    journalPayload?: unknown
  } = {},
) {
  const syncLogId = overrides.syncLogId ?? 'a2-log-1'
  state.orders[0].allocationBatchSyncLogId = syncLogId
  state.orders[0].allocationBatchConnector = overrides.connector ?? 'xero'
  state.orders[0].allocationBatchAccountCode = overrides.accountCode ?? accountingSettings.allocatedInventoryAccount
  if (overrides.status !== undefined) {
    const lines = overrides.journalLines ?? [{
      accountCode: overrides.accountCode ?? accountingSettings.allocatedInventoryAccount,
      debit: overrides.journalDebit ?? 500,
    }]
    state.accountingSyncLogs = [...withoutSyncLog(state, syncLogId), {
      id: syncLogId,
      connector: overrides.connector ?? 'xero',
      type: 'DAILY_BATCH_INVENTORY_ALLOC',
      referenceType: 'DailyBatch',
      referenceId: 'A2-2026-01-01-deadbeef',
      status: overrides.status,
      payload: 'journalPayload' in overrides ? overrides.journalPayload : { lines },
    }]
    return
  }
  // o3d-i0o6 r3: NO STATUS means the journal row is ABSENT — retention swept it. The base fixtures
  // now seed a SYNCED A2 journal (an order whose debit is proved is the ordinary case), so "absent"
  // has to REMOVE that row rather than merely decline to add one, or the case under test never
  // arises and the assertion measures the fixture instead of the code.
  state.accountingSyncLogs = withoutSyncLog(state, syncLogId)
}

/** Every seeded sync log except the one with this id. */
function withoutSyncLog(state: State, syncLogId: string) {
  return (state.accountingSyncLogs ?? []).filter((log) => log.id !== syncLogId)
}

/**
 * o3d-o97 r4: Group B recorded not just WHAT it credited Allocated Inventory for a shipment but
 * WHICH JOURNAL raised it, on which ledger, against which account — and the id resolves to that
 * row's status. Without this a recorded relief names no journal and the refund refuses, which is
 * the whole point: `shipmentJournalDate` says the shipment passed through the Group B window, not
 * that the window credited Allocated Inventory anything, nor that its journal reached a ledger.
 */
function withRecordedGroupBRelief(
  state: State,
  options: {
    amount: number
    status?: string | null
    shipmentIndex?: number
    syncLogId?: string
    connector?: string
    accountCode?: string
    /**
     * o3d-o97 r5: the CR Allocated Inventory the journal's own lines carry — the WINDOW's total,
     * of which this shipment's `amount` is one share. Defaults to the shipment's own figure, which
     * is the smallest batch that can contain it; the tests that probe the bound set it explicitly.
     */
    journalCredit?: number
    journalPayload?: unknown
  },
) {
  const shipment = state.shipments[options.shipmentIndex ?? 0]
  const syncLogId = options.syncLogId ?? 'gb-log-1'
  shipment.allocatedReliefAmount = options.amount
  shipment.allocatedReliefSyncLogId = syncLogId
  shipment.allocatedReliefConnector = options.connector ?? 'xero'
  shipment.allocatedReliefAccountCode = options.accountCode ?? accountingSettings.allocatedInventoryAccount
  if (options.status) {
    state.accountingSyncLogs?.push({
      id: syncLogId,
      connector: options.connector ?? 'xero',
      type: 'DAILY_BATCH_GROUP_B',
      referenceType: 'DailyBatch',
      referenceId: 'B-2026-01-02-cafebabe',
      status: options.status,
      payload: 'journalPayload' in options ? options.journalPayload : {
        lines: [{
          accountCode: options.accountCode ?? accountingSettings.allocatedInventoryAccount,
          credit: options.journalCredit ?? options.amount,
        }],
      },
    })
  }
}

/**
 * The WooCommerce monetary-only shape (no productId, no qty) that carries the whole remaining
 * order value — so `isFullRefundAmount` makes it FULL and the un-stage path is actually reached.
 * Every caller below asserts refundStatus === 'FULL' as well, because a total that quietly falls
 * short would make the whole assertion vacuous.
 */
function monetaryFullRefund(totalBase = 100) {
  return {
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase, lineKind: 'sale' as const }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
  }
}

test('the A2 amount is not evidence its journal POSTED — a CANCELLED A2 batch reverses nothing (o3d-o97 r3)', async () => {
  // A2 wrote £40 and the stamp in ONE UPDATE, which r2 read as proof a journal exists. It is not:
  // the batch log is created PENDING inside that transaction and the remote call is a LATER one.
  // Here it ended CANCELLED — the ordinary fate of a cross-connector orphan — so Allocated
  // Inventory was never debited a penny for this order.
  //
  // Reversing off the amount alone credited £40 to that account and debited £40 to Inventory,
  // overstating inventory by £40 against no matching entry anywhere. Now: nothing, the A2 stamp
  // survives so the standing invariants keep reporting it, and the refund says why.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'CANCELLED' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'no credit at all — the debit it would reverse was never raised')
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives the refusal')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /is CANCELLED, not SYNCED/)
})

test('a SYNCED A2 batch on the recorded ledger and account reverses the whole £40 (o3d-o97 r3)', async () => {
  // The mirror of the test above, and the proof the new gate is a gate rather than a refusal: same
  // fixture, same £40, but the journal reached the ledger it says it reached.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 40, 'the whole posted debit')
  assert.equal(findInventoryReversalDebit(result), 40)
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'and the debit being accounted for is what allows the un-stage')
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
  assert.equal(state.refunds[0].allocatedReliefAmount, 40, 'recorded on the refund, so a later pass need not re-derive it')
})

test('a PENDING A2 batch is queued, not posted, so nothing is reversed yet (o3d-o97 r3)', async () => {
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'PENDING' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(state.orders[0].refundStatus, 'FULL')
  assertWaitsForJournal(state, result)
})

test('the A2 record names WHICH LEDGER it was raised against, and a reversal will not cross ledgers (o3d-o97 r3)', async () => {
  // A2 debited Allocated Inventory in the ledger that was active then. The org has since switched
  // connectors, so this reversal would be raised in a DIFFERENT ledger — one that holds no debit
  // for this order. Crediting there moves £40 that ledger never held AND leaves the original
  // £40 debit standing, so the same mistake is made twice in opposite books.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    accountingSettings,
    activeAccountingConnector: OTHER_LEDGER,
    ...monetaryFullRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /A2 debited Allocated Inventory on xero/)
})

test('the A2 record names WHICH ACCOUNT it debited, and a re-mapped account is not credited (o3d-o97 r3)', async () => {
  // Allocated Inventory was account 1215 when A2 posted; the settings name 1210 today. The
  // reversal would credit 1210 — never debited for this order — while 1215 keeps the £40.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED', accountCode: '1215' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /A2 debited account 1215/)
})

/** The A2-staged four-unit order, with one journaled shipment that relieved 2 of the 4 units. */
function a2StagedWithJournaledShipment(): State {
  const state = a2StagedFourUnitState()
  state.orders[0].status = 'SHIPPED'
  state.shipments.push({
    id: 'shipment-1',
    orderId: 'order-1',
    status: 'SHIPPED',
    shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
    revenueRecognizedAmount: 50,
    cogsBatchAmount: 20,
    lines: [{
      id: 'shipment-line-1',
      lineId: 'line-1',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10, orderAllocationId: 'alloc-1', source: 'shipment' }],
    }],
  })
  return state
}

test("Group B's recorded relief survives stock-movement retention AND a revaluation (o3d-o97 r3)", async () => {
  // r2 valued Group B's relief from the CogsEntry dispatch rows, calling them immutable. They are
  // — right up until `retention_stock_movements_months` HARD-DELETES the StockMovement and its
  // CogsEntry children (data-retention.ts). Here they are gone AND layer-1 has since been revalued
  // from £10 to £4, which rewrote the shipment line's snapshot in place.
  //
  // With no CogsEntry rows to override it, the derivation valued the surviving snapshot at the new
  // £4: relief 2 × £4 = £8, residue £30 − £8 = £22 — £2 more than the account can give back, and
  // the wrong side of the £10 that IS owed. Group B's own record says £20, so the residue is £10.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.orders[0].allocationBatchAmount = 30
  state.allocations[0].allocationBatchAmount = 30
  state.allocations[0].qty = 3
  state.lines[0].qty = 3
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 4 }]
  // o3d-o97 r4: Group B's record, and the SYNCED journal that raised it.
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED' })
  state.shipments[0].lines[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 4, orderAllocationId: 'alloc-1', source: 'shipment' }]
  state.costLayers[0].unitCostBase = 4
  // Retention has swept the dispatch movement and its CogsEntry rows: state.movements is empty.

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 10, '£30 posted less the £20 Group B RECORDED it credited')
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

test('a journaled shipment whose dispatch cost rows were swept and never recorded its relief REFUSES (o3d-o97 r3)', async () => {
  // The same shipment with no recorded relief and no CogsEntry rows behind it. The only valuation
  // left is the CURRENT layer cost — the exact revaluation 6oyu.5 forbids — so the residue is not
  // computed at all rather than computed from a basis that expired.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.orders[0].allocationBatchAmount = 30
  state.lines[0].qty = 3

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'no figure is invented from an expired basis')
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the stamp survives so the order stays reportable')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /swept by stock-movement retention/)
})

test("a prior refund's RECORDED relief survives sync-log retention (o3d-o97 r3)", async () => {
  // r2 read a prior refund's relief off its UNEARNED_REV_REVERSAL sync log. That row is
  // HARD-DELETED by `retention_sync_logs_months` once it terminalises — and with the row gone the
  // relief read ZERO, so the residue reversed the WHOLE £40 again, double-crediting the £10 the
  // earlier refund had already taken out. The refund row records what it credited, and refund rows
  // are not swept.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  seedPriorAllocationRefund(state)
  state.refunds.find((refund) => refund.id === 'refund-prior')!.allocatedReliefAmount = 10
  // No accountingSyncLogs entry for refund-prior at all: retention has taken it.

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund(75) })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 30, '£40 posted less the £10 the earlier refund RECORDED it credited')
  // o3d-o97 r6: and it SAYS the £10 was counted from the record, because retention deletes CANCELLED
  // rows as well as SYNCED ones — so this absence is equally consistent with a relief that never
  // reached the ledger, and counting it silently is what retires yesterday's refusal.
  assert.match(
    String(state.refunds.find((refund) => refund.id !== 'refund-prior')!.allocationBasisUnresolved),
    /£10\.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal/,
  )
})

test('a prior refund that claimed allocated units with no surviving record REFUSES (o3d-o97 r3)', async () => {
  // The same prior refund with neither a recorded relief nor a sync row of any status. Reading
  // that silence as "it relieved nothing" is what credits the same £10 twice; reading it as
  // "it relieved everything" strands a debit. Neither is known, so nothing is reversed.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  seedPriorAllocationRefund(state)

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund(75) })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds.find((refund) => refund.id !== 'refund-prior')!.allocationBasisUnresolved), /no longer on record/)
})

test('a PARTIAL refund reverses the basis A2 POSTED, not the layers revalued since (o3d-o97 r3)', async () => {
  // A2 debited £40 for 4 units at £10 and pinned £40 on the allocation row itself. A landed-cost
  // correction then rewrote layer-1 to £18 and, with it, the row's costLayerSnapshot
  // (updateSnapshotsForCostLayerChange) — while posting to COGS/Inventory and NEVER to Allocated
  // Inventory. Three of the four units are then refunded.
  //
  // Valuing the reversal at the current pin credited 3 × £18 = £54 against an account holding £40:
  // £14 of it was never there, and the residue is floored at zero so a full refund would not have
  // clawed it back either. The posted basis is £40/4 = £10 a unit, so £30.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.allocations[0].allocationBatchAmount = 40
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 4, unitCostBase: 18 }]
  state.costLayers[0].unitCostBase = 18

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 3, totalBase: 40 }],
    reason: 'Three units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 30, '3 units at the £10 A2 debited them at, not the £18 they are worth today')
  assert.equal(findInventoryReversalDebit(result), 30)
})

test('a PARTIAL refund on a basis-less allocation row reverses the APPORTIONED A2 debit, not the revalued layer (o3d-o97 r4)', async () => {
  // THE LEGACY FALLBACK, WHICH r3 LEFT REACHABLE. The rebalancer re-pinned this order's allocation
  // AFTER A2 stamped it, so the ROW carries no posted amount of its own — which is also the state
  // of every allocation row in the database on the day the per-row column ships. r3 valued its
  // units at the CURRENT layer cost, the exact revaluation this round exists to stop, and relied on
  // the open-balance CAP to bound the damage. The cap only bites when the line total EXCEEDS the
  // balance, so it bounded nothing a partial under that ceiling did.
  //
  // A2 debited £40 for four units at £10; a landed-cost correction rewrote the layer to £18.
  // THREE units back: r3 valued them 3 x £18 = £54 and clamped to £40 — £10 more than the £30 those
  // units were debited at, and the fourth unit is left £0 of balance instead of its £10. Now the
  // units are priced from A2's own recorded £40 spread over the four units it covers: £30.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.allocations[0].allocationBatchAmount = null
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 4, unitCostBase: 18 }]
  state.costLayers[0].unitCostBase = 18

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 3, totalBase: 40 }],
    reason: 'Three units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    30,
    'the £40 A2 recorded, apportioned over the four units it covers — not £54, and not the £40 r3 clamped to',
  )
  assert.equal(findInventoryReversalDebit(result), 30)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the order stays staged and stays in both batch windows')
})

test('a basis-less partial UNDER the cap is no longer priced from the layer either (o3d-o97 r4)', async () => {
  // The half of the same defect the cap never reached. TWO units back, at r3's £18, is £36 — under
  // the £40 open balance, so nothing capped it at all: £36 credited and £36 debited to Inventory
  // for units A2 debited £20 for. £16 of inventory conjured from a price A2 never posted, and the
  // remaining two units, worth £20, left with £4 of balance.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.allocations[0].allocationBatchAmount = null
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 4, unitCostBase: 18 }]
  state.costLayers[0].unitCostBase = 18
  const client = createClient(state)

  const partial = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 25 }],
    reason: 'Two units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })
  assert.equal(partial.success, true)
  assert.equal(findAllocatedInventoryCredit(partial), 20, 'r3 sent £36 here, uncapped, against a £20 posted basis')

  // o3d-2sm1 r6: the caller queues the first refund's syncs and clears its obligation, as it does in
  // production before any second refund on the order can be created.
  settleRefundAccountingQueueing(state)

  // And the balance closes exactly: the full refund's residue takes the remaining £20, never £40.
  const full = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 75, lineKind: 'sale' }],
    reason: 'Goodwill remainder',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(full.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(full), 20, 'the remainder of the recorded £40')
  assert.equal(
    (findAllocatedInventoryCredit(partial) ?? 0) + (findAllocatedInventoryCredit(full) ?? 0),
    40,
    'the two refunds together credit Allocated Inventory exactly what A2 debited it',
  )
})

test("Group B's recorded relief is not relief until its journal POSTS — a queued one refuses (o3d-o97 r4)", async () => {
  // r3 gave Group B a durable relief column and then read it exactly the way it had just stopped
  // reading the A2 amount: recorded, therefore relieved. The figure is written for every shipment
  // the batch stamps, in the transaction that CREATES the journal PENDING — the remote call is a
  // later one.
  //
  // Relief is SUBTRACTED from the debit, so counting a journal that has not posted shrinks the open
  // balance and the refund credits less than the account holds. A2 debited £40 and Group B recorded
  // £20 of relief: r3 reversed £40 − £20 = £20, and if that Group B journal never posts, £20 of a
  // real debit is stranded — permanently, because a FULL refund closes both batch windows for ever.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'PENDING' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(state.orders[0].refundStatus, 'FULL')
  assertWaitsForJournal(state, result) // not £20: the open balance is not knowable while that credit is queued
})

test("a refusal WITHHOLDS the line reversal instead of un-capping it (o3d-o97 r4)", async () => {
  // r3's refusal had a hole in it that only opens when the refund has LINES. `openAllocatedContra`
  // is computed only when the basis resolved, and it is also the CAP — so a refusal left the cap
  // null and the line-driven reversal went out UNBOUNDED. The refusal did not withhold pounds; it
  // removed the ceiling on them.
  //
  // Here Group B's £20 credit is still queued, so how much of the £40 debit is open is unknown. The
  // refund's own lines claim £20 of allocated basis: r3 sent all £20 with nothing to bound it, on
  // the very pass that recorded "this refund could not account for the debit".
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'PENDING' })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 100 }],
    reason: 'All four units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assertWaitsForJournal(state, result)
})

test("a CANCELLED Group B journal is NOT evidence of no relief — it refuses (o3d-o97 r5)", async () => {
  // r4 made CANCELLED the one terminal status that counted as PROOF: relief of zero, so the whole
  // £40 came out. It is not proof. A row is marked CANCELLED by the cross-connector orphan sweep,
  // by `cancelPendingSalesInvoiceSyncForOrder`, and by an operator from the accounting-sync screen —
  // and a claimed row is retired without anyone being able to see whether the remote call had
  // already landed, because the processors POST BEFORE persisting SYNCED. It is the same class of
  // fact as FAILED (o3d-ju8t), which this branch already refuses to read as "nothing posted".
  //
  // Worked: A2 debited £40 and Group B recorded £20 of relief under a journal now CANCELLED.
  //   r3  subtracted the £20 and reversed £20 — and if the Group B journal never posted, £20 of a
  //       real debit stands for ever, both windows having closed on the full refund.
  //   r4  read CANCELLED as a proved zero and reversed £40 — and if those £20 DID land, Allocated
  //       Inventory is credited £20 it never held, in the opposite direction and just as silent.
  //   r5  neither. Nothing is credited, the A2 stamp survives so the standing invariant keeps
  //       reporting the order, and the refusal names the journal and its status.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'CANCELLED' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'neither r3\'s £20 nor r4\'s £40 — the open balance is not established')
  assert.equal(findInventoryReversalDebit(result), null)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives the refusal')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /for shipment shipment-1 is CANCELLED, not SYNCED/)
})

test("a SYNCED Group B journal on the recorded ledger nets its £20 exactly once (o3d-o97 r4)", async () => {
  // The gate is a gate, not a refusal: same fixture, same £20, but the credit reached the ledger.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 20, '£40 debited less the £20 Group B actually credited')
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'and the accounted-for debit allows the un-stage')
})

test("Group B's relief raised in ANOTHER LEDGER is not netted against this reversal (o3d-o97 r4)", async () => {
  // The third of r3's own three reasons, applied to relief. The £20 was credited to Allocated
  // Inventory on xero; this reversal would be raised on retired-ledger. Netting them treats a credit in
  // one set of books as if it had happened in another.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED', connector: OTHER_LEDGER })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', connector: 'xero' })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    accountingSettings,
    activeAccountingConnector: OTHER_LEDGER,
    ...monetaryFullRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /credited Allocated Inventory on xero/)
})

test("Group B's relief is NOT netted when no active connector can be named: the omitted connector refuses, it does not skip the ledger check", async () => {
  // `params.activeConnector && ...` used to guard both relief gates, so a caller that could not name the
  // active connector (none switched on) lost the cross-ledger check and the relief was netted on the
  // recorded amount alone. Absent now reads as a ledger that cannot be tied to the relief's own.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', connector: 'xero' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /credited Allocated Inventory on xero, but this reversal would be raised on a ledger that cannot be named/)
})

test("a recorded relief of more than half a penny that names NO journal is refused (o3d-o97 r4)", async () => {
  // Group B stamps the journal id whenever its journal carried a CR Allocated line, so a recorded
  // £20 with no id cannot have come from that writer at all. It is not evidence of a credit, and it
  // certainly is not evidence of one in the account this reversal would touch.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.shipments[0].allocatedReliefAmount = 20

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /names no journal/)
})

test("a sub-penny relief with no journal is a relief of ZERO, not a refusal (o3d-o97 r4)", async () => {
  // The one shape that legitimately records an amount and no id: the window's ROUNDED COGS total
  // was zero, so no CR Allocated line was raised and this shipment's share is necessarily
  // sub-penny. Zero relief is right to within half a penny, and refusing over £0.004 would strand
  // the whole £40.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.shipments[0].allocatedReliefAmount = 0.004

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 40, 'nothing was credited to Allocated Inventory, so all £40 is open')
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

test("a prior refund's QUEUED reversal is not relief either (o3d-o97 r4)", async () => {
  // The same rule one row along. The earlier refund RECORDED that it would credit £10, and its
  // journal is still sitting PENDING in the outbox. r3 counted it — its own comment argued a queued
  // reversal is work that completes — and reversed £40 − £10 = £30. If that reversal is then
  // cancelled, £10 of the debit is stranded with both batch windows already closed.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  seedPriorAllocationRefund(state)
  state.refunds.find((refund) => refund.id === 'refund-prior')!.allocatedReliefAmount = 10
  state.accountingSyncLogs?.push({
    id: 'prior-reversal-1',
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-prior',
    status: 'PENDING',
    payload: { lines: [{ accountCode: '1210', credit: 10 }] },
  })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund(75) })

  assert.equal(state.orders[0].refundStatus, 'FULL')
  assertWaitsForJournal(state, result) // not £30: how much is open is not knowable while that credit is queued
})

test('an order whose rows PARTLY recorded their basis apportions only the unrecorded remainder (o3d-o97 r4)', async () => {
  // Two rows: one A2 recorded £20 for its 3 units, one the rebalancer created afterwards with 1
  // unit and no record. The order's recorded debit is £40, so the unrecorded row's single unit is
  // worth the £20 REMAINDER — not a quarter of £40, and certainly not the £18 the layer says. The
  // figures are chosen so the layer answer (£20 + £18 = £38) is UNDER the £40 open balance: the cap
  // cannot mask the difference, which is exactly how r3's fallback escaped notice.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.allocations[0].qty = 3
  state.allocations[0].allocationBatchAmount = 20
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 18 }]
  state.allocations.push({
    id: 'alloc-2',
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 1,
    costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 18 }],
  })
  state.costLayers[0].unitCostBase = 18

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 40 }],
    reason: 'All four units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(
    findAllocatedInventoryCredit(result),
    40,
    '£20 from the row that recorded it plus the £20 remainder for the row that did not — never £20 + £18',
  )
})

// ---------------------------------------------------------------------------
// o3d-o97 r5 — A STATUS IS NOT A POSTING, ON EITHER SIDE OF THE CONTRA. Round 4 made every
// figure name the journal that was to carry it and then read the ANSWER off that journal's
// `status`. SYNCED says the ROW SETTLED, not what it credited; CANCELLED says the row was
// ABANDONED, not that nothing landed. What a journal did is in its own lines.
// ---------------------------------------------------------------------------

test("a SETTLED Group B journal whose lines credit Allocated Inventory NOTHING is refused (o3d-o97 r5)", async () => {
  // The exact shape r4 could not see. The shipment records £20 of relief and names a journal that
  // is SYNCED — r4 stopped there and netted the £20, reversing £40 − £20 = £20. But the journal it
  // names credits that account nothing at all: the account codes are read from settings at posting
  // time, so a re-mapped Allocated Inventory account (or a revenue-only window) produces exactly
  // this. Either the record or the journal is wrong, and reading the record subtracts £20 of relief
  // the ledger never received — permanently, because a full refund closes both windows.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', journalPayload: { lines: [{ accountCode: '4000', credit: 20 }] } })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'not r4\'s £20, and not £40 either')
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives the refusal')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /the journal it names credits nothing to 1210/)
})

test("a shipment recording MORE relief than its journal credited in total is refused (o3d-o97 r5)", async () => {
  // The other way the record and the journal can disagree, and the one that needs the batch shape
  // to see. `Shipment.allocatedReliefAmount` is ONE SHIPMENT'S SHARE of a whole day's Group B
  // journal, so it can never exceed that journal's own CR to Allocated Inventory. Here the shipment
  // claims £20 against a journal that credited £6 in total for every shipment in the window.
  // r4 netted the whole £20 off the £40 debit and reversed £20, so £14 of a real debit is stranded.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', journalCredit: 6 })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'not the £20 r4 subtracted from the £40')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /more than the £6\.00 its journal credited to 1210 in total/)
})

test("a Group B journal ROW raised on another ledger is refused even when the stamp says otherwise (o3d-o97 r5)", async () => {
  // r4 checked the connector RECORDED BESIDE THE AMOUNT — written by the same statement as the
  // amount, so only as right as that writer was. The journal row carries the ledger it was actually
  // raised into, and that is the ledger's own record of the fact. Here they disagree: the shipment
  // says xero, the row says the £20 was raised on retired-ledger, and this reversal goes to xero.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED' })
  state.accountingSyncLogs!.find((log) => log.id === 'gb-log-1')!.connector = 'retired-ledger'

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    accountingSettings,
    activeAccountingConnector: 'xero',
    ...monetaryFullRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'not the £20 the stamp claimed for this ledger')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /was raised on retired-ledger, but this reversal would be raised on xero/)
})

test("a prior refund's relief is the pounds its journal CREDITED, not the pounds its column claims (o3d-o97 r5)", async () => {
  // r4 took the VERDICT from the row and the AMOUNT from the column — which is the same
  // "SYNCED means it credited what I say it credited" inference in a smaller place. This journal is
  // raised for ONE refund, so its CR to Allocated Inventory IS what that refund relieved: £4, not
  // the £10 the column records. r4 subtracted £10 and reversed £30, crediting £6 of Allocated
  // Inventory that had never been debited back out of it. The proven answer leaves £36 open.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  seedPriorAllocationRefund(state)
  state.refunds.find((refund) => refund.id === 'refund-prior')!.allocatedReliefAmount = 10
  state.accountingSyncLogs?.push({
    id: 'prior-reversal-1',
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-prior',
    status: 'SYNCED',
    payload: { lines: [{ accountCode: '1200', debit: 4 }, { accountCode: '1210', credit: 4 }] },
  })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund(75) })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 36, '£40 debited less the £4 the journal actually credited — not the £10 recorded')
  assert.equal(findInventoryReversalDebit(result), 36)
})

test("a SETTLED A2 journal whose lines debit Allocated Inventory NOTHING is refused (o3d-o97 r5)", async () => {
  // The same rule on the debit side. The order records a £40 share of journal a2-log-1, which is
  // SYNCED — and whose lines debit that account nothing whatever. Reversing off the record alone
  // credits Allocated Inventory £40 it was never debited, which is precisely the harm r3 opened
  // this line of work over; r3 and r4 both stopped at the status.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED', journalLines: [{ accountCode: '4000', debit: 40 }] })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the stamp survives so the order stays reportable')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /its lines debit nothing to Allocated Inventory \(1210\)/)
})

test("an order claiming a bigger share than its A2 batch journal debited is refused (o3d-o97 r5)", async () => {
  // A share cannot exceed the batch it came from. The order records £40 of a day's A2 journal that
  // debited Allocated Inventory £25 in total for every order in that window.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 25 })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'not the £40 the order records')
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /records a £40\.00 share of an A2 journal that debited Allocated Inventory only £25\.00/)
})

test("a COMPACTED A2 DEBIT journal is REFUSED, where it used to authorise the whole recorded figure (o3d-i0o6 r4)", async () => {
  // o3d-i0o6 r4 (Codex round 3, HIGH 2) — AN EXISTING TEST THAT WAS PINNING THE DEFECT.
  //
  // This test used to read "a settled journal whose payload was COMPACTED off it still resolves to
  // the recorded figure", and it asserted that a compacted A2 DEBIT journal credits the whole
  // recorded £40 (less relief). Its reasoning was that illegible is "the same position as a row
  // retention deleted outright, which this branch already resolves to the recorded amount".
  //
  // BOTH HALVES OF THAT WERE WRONG, in one specific way: it imported a rule from the RELIEF side of
  // the contra onto the DEBIT side, where the polarity is reversed.
  //
  //   * The parity it claimed does not exist. When the A2 journal row is ABSENT,
  //     `proveAllocationDebitPosting` REFUSES ("no longer on record (retention) ... cannot be
  //     established") — it has never resolved a missing DEBIT journal to the recorded amount. The
  //     branch that does resolve an absence to the record is the one that counts RELIEF already
  //     credited, and counting relief moves LESS money, not more.
  //   * So "must not become a refusal" had the money-safety backwards. Refusing a compacted A2
  //     journal STRANDS £40 in Allocated Inventory — an understatement, on the books, that an
  //     operator is told about and can post by hand. Resolving it to the record CREDITS £40 out of
  //     a real account on the strength of a journal whose readable lines might have debited that
  //     account nothing, or a different account, or less than this order claims — and nobody is
  //     told, because the verdict was `posted`.
  //
  // An unreadable journal is not a journal that checks out; it is one that cannot be checked.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED', journalPayload: null })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', journalPayload: null })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'not the £20 the record alone would have authorised')
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the stamp survives so the order stays reportable')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /has settled but its lines are no longer readable \(evidence compaction\)/,
  )
})

test("a compacted GROUP B RELIEF journal is still counted from the record — the fix is a narrowing (o3d-o97 r5, o3d-i0o6 r4)", async () => {
  // THE HALF OF THE OLD TEST THAT WAS RIGHT, kept and made explicit. Relief is the other polarity:
  // counting a relief nobody can read REDUCES what this refund may credit, so resolving it to the
  // record is the money-safe reading and stays exactly as r5/r6 left it. Here the A2 DEBIT journal
  // IS readable and carries the £40, so the debit is proved; only the Group B relief journal has
  // been compacted, and its £20 is still counted — and still SAID to have been counted without the
  // journal, because silence is what lets retention turn an unproved relief into a resolved one.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 40 })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED', journalPayload: null })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 20, 'the proved £40 less the recorded £20')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /£20\.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal/,
  )
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /compacted off the row/)
})

// ---------------------------------------------------------------------------
// o3d-o97 r5 — AN ORDER-WIDE APPORTIONMENT IS NOT A PER-PRODUCT COST. r4 valued basis-less
// allocation rows by spreading the order's recorded A2 debit over their units and defended it
// as "bounded by the recorded debit and closed exactly by the residue". Both of those are
// FULL-refund facts: the cap only bites above the open balance, and the residue only runs on a
// full refund.
// ---------------------------------------------------------------------------

/**
 * £40 of A2 debit over two products whose real shares are £30 and £10, on rows the rebalancer
 * re-created after A2 stamped the order — so only the ORDER's £40 survives and the apportioned rate
 * (£10 a unit) is neither product's own.
 */
function a2StagedTwoProductBasislessState(): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 40,
    }],
    lines: [
      { id: 'line-x', orderId: 'order-1', productId: 'product-x', description: 'Expensive X', qty: 2, totalBase: 60 },
      { id: 'line-y', orderId: 'order-1', productId: 'product-y', description: 'Cheap Y', qty: 2, totalBase: 40 },
    ],
    allocations: [
      {
        id: 'alloc-x',
        orderId: 'order-1',
        lineId: 'line-x',
        productId: 'product-x',
        warehouseId: 'warehouse-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-x', qty: 2, unitCostBase: 15 }],
        // No allocationBatchAmount on either row: both were re-pinned after A2 stamped the order.
      },
      {
        id: 'alloc-y',
        orderId: 'order-1',
        lineId: 'line-y',
        productId: 'product-y',
        warehouseId: 'warehouse-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-y', qty: 2, unitCostBase: 5 }],
      },
    ],
    costLayers: [
      { id: 'layer-x', productId: 'product-x', poLineId: 'po-line-x', receivedQty: 2, unitCostBase: 15 },
      { id: 'layer-y', productId: 'product-y', poLineId: 'po-line-y', receivedQty: 2, unitCostBase: 5 },
    ],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  state.lines[1].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  return state
}

test('a PARTIAL refund whose apportionment pool spans two products refuses instead of blending (o3d-o97 r5)', async () => {
  // THE FINDING, worked. A2 debited £40: 2 units of X at £15 (£30) and 2 units of Y at £5 (£10).
  // Neither row records its share, so r4 spreads the £40 over the 4 units at £10 each.
  //
  // Refund the two CHEAP units: r4 credits Allocated Inventory 2 × £10 = £20 and debits Inventory
  // £20, for units A2 debited £10 for — £10 of inventory conjured from a rate no product ever had,
  // and X's real £30 share is left with £20 of balance. The cap never bites (£20 is under the £40
  // open balance) and the residue never runs (this is a partial), so nothing corrects either.
  const state = a2StagedTwoProductBasislessState()
  withRecordedA2Journal(state, { status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-y', productId: 'product-y', description: 'Cheap Y', qty: 2, totalBase: 40 }],
    reason: 'Both cheap units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'not r4\'s £20 for units worth £10')
  assert.equal(findInventoryReversalDebit(result), null)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the order stays staged and inside both batch windows')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /reverses 2 of the 4 such unit\(s\) spread across 2 separately-valued allocation rows \(2 product\(s\)\)/,
  )
  // The refusal an operator can SEE — r4 recorded a refusal only on a FULL refund, so this one
  // would have withheld £20 of credit and written nothing on the row the invariant report reads.
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /valued £20\.00 of allocated basis and NONE of it was credited/)
  assert.equal(state.refunds[0].allocatedReliefAmount, 0, 'and it records that it relieved nothing, so a later refund may take it all')
})

test('the same two-product order on a FULL refund still closes to exactly the recorded £40 (o3d-o97 r5)', async () => {
  // The proof the refusal above is a gate rather than a blanket ban on apportionment. Both LINES
  // are refunded here, so every one of the four units really is valued at the £10 blended rate and
  // the per-line split is as wrong as it was on the partial — but on a FULL refund the cap and the
  // residue between them close the order to precisely the open balance whatever that split was, so
  // the blend cannot move the TOTAL by a penny. Refusing here would strand the whole £40, because a
  // full refund closes both batch windows for ever.
  const state = a2StagedTwoProductBasislessState()
  withRecordedA2Journal(state, { status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [
      { lineId: 'line-x', productId: 'product-x', description: 'Expensive X', qty: 2, totalBase: 60 },
      { lineId: 'line-y', productId: 'product-y', description: 'Cheap Y', qty: 2, totalBase: 40 },
    ],
    reason: 'Everything back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 40, 'the whole recorded debit — 4 units at the £10 blend, capped and closed to £40')
  assert.equal(findInventoryReversalDebit(result), 40)
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'and the accounted-for debit allows the un-stage')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /valued by apportioning the order's recorded debit/,
    'the apportionment IS what valued these units, and the refund says so — a residue-only full refund would not reach it at all',
  )
})

test('a SINGLE-product apportionment pool still values a partial refund (o3d-o97 r5)', async () => {
  // The other edge of the same gate. One product, so the apportioned rate IS that product's own
  // average across the pool and k units of it are exactly k/n of its debit — nothing is fabricated
  // and there is nothing to refuse over. £40 over 4 units, two units back, £20.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  state.allocations[0].allocationBatchAmount = null
  state.allocations.push({
    id: 'alloc-2',
    orderId: 'order-1',
    lineId: 'line-1',
    productId: 'product-1',
    warehouseId: 'warehouse-1',
    qty: 0,
    costLayerSnapshot: [],
  })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 25 }],
    reason: 'Two units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 20, 'two of the four units the £40 covers')
})

// ---------------------------------------------------------------------------
// o3d-o97 r6 — WHAT AN ACCOUNT MOVED IS THE NET, NEVER ONE SIDE'S GROSS.
//
// r5 proved a figure out of the journal's own lines instead of its status, and then measured those
// lines one side at a time: the sum of DEBITS on the account for the A2 posting, the sum of CREDITS
// for the relief. A journal can touch one account on BOTH sides — these are whole-day batches built
// line by line, the reconciliation sweeps add their own rounding lines, and two settings roles
// mapped to one code put both halves of a pair on that code — and every reader of these figures is
// asking what the account MOVED.
// ---------------------------------------------------------------------------

test('an A2 journal that debits AND credits Allocated Inventory is bounded by the NET, not the gross debit (o3d-o97 r6)', async () => {
  // A2's journal debits Allocated Inventory £100 and credits it £80 in the same journal, so the
  // account moved £20. This order records a £40 share of that batch.
  //   gross: £40 <= £100, so the share "fits its batch", the basis resolves, and the full refund
  //     credits Allocated Inventory £40 out of a journal that put £20 into it.
  //   net:   £40 > £20, so it cannot have come from this journal — refused, nothing credited, and
  //     the £20 stays open and reported.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, {
    status: 'SYNCED',
    journalLines: [
      { accountCode: accountingSettings.allocatedInventoryAccount, debit: 100 },
      { accountCode: accountingSettings.allocatedInventoryAccount, credit: 80 },
    ],
  })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'gross-side reading credits £40 here')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /records a £40\.00 share of an A2 journal that debited Allocated Inventory only £20\.00 in total/,
  )
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the stamp survives so the invariant keeps reporting it')
})

test("a Group B journal that debits Allocated Inventory back is bounded by its NET credit (o3d-o97 r6)", async () => {
  // The relief side of the same defect. The batch credits Allocated Inventory £25 and debits it £10
  // — it relieved £15 — while the shipment records a £20 share of it.
  //   gross: £20 <= £25, so £20 of relief is netted off the £40 debit and the refund credits £20.
  //   net:   £20 > £15, so the record and the journal disagree — refused.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, {
    amount: 20,
    status: 'SYNCED',
    journalPayload: {
      lines: [
        { accountCode: accountingSettings.allocatedInventoryAccount, credit: 25 },
        { accountCode: accountingSettings.allocatedInventoryAccount, debit: 10 },
      ],
    },
  })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'gross-side reading credits £20 here')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /records £20\.00 of Allocated Inventory relief, more than the £15\.00 its journal credited/,
  )
})

// ---------------------------------------------------------------------------
// o3d-o97 r6 — RETENTION MUST NOT BE ABLE TO MANUFACTURE A RESOLUTION.
//
// A relief record whose journal was CANCELLED refuses while the row survives (r5). Retention then
// DELETES that row — CANCELLED is terminal — and from that moment the same record resolves to
// "posted" at the recorded amount. The pounds are the least-destructive reading and stay as they
// are; what must not stay is the SILENCE, which retires the refusal that stood yesterday, stops the
// standing invariant reporting the order, and makes the under-reversal permanent on a full refund.
// ---------------------------------------------------------------------------

test("a shipment's relief counted after retention deleted its journal is REPORTED, not silently resolved (o3d-o97 r6)", async () => {
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  // Recorded £20 of relief naming a journal row that no longer exists — which is exactly the state
  // a CANCELLED (never-posted) Group B journal reaches once it is past the retention cutoff.
  withRecordedGroupBRelief(state, { amount: 20, status: null })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 20, 'the pounds are unchanged: £40 recorded less the £20 recorded relief')
  const note = String(state.refunds[0].allocationBasisUnresolved)
  assert.match(note, /£20\.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal/)
  assert.match(note, /shipment shipment-1/, 'and it names WHICH record, so an operator knows what to go and settle')
  assert.match(note, /no longer on record \(retention\)/)
  assert.match(note, /the open balance may be overstated as relieved by up to that much/)
})

test('a proved relief writes no such note — the report is about UNREADABLE evidence only (o3d-o97 r6)', async () => {
  // The guard against the note becoming noise on every refund: the same £20, proved out of a
  // settled journal's own lines, resolves silently exactly as before.
  const state = a2StagedWithJournaledShipment()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  withRecordedGroupBRelief(state, { amount: 20, status: 'SYNCED' })

  const result = await createSalesOrderRefund(createClient(state), { orderId: 'order-1', activeAccountingConnector: 'xero', accountingSettings, ...monetaryFullRefund() })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 20)
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

// ---------------------------------------------------------------------------
// o3d-o97 r6 — A PRODUCT IS NOT A RATE. r5 kept the blend for a single-product pool because "the
// rate IS that product's own average across the pool". That holds only if every unit of the pool
// was debited at the same rate, and A2 values an allocation ROW, not a product: two rows of the
// same product pinned to different layers were valued separately and at different rates.
// ---------------------------------------------------------------------------

/**
 * £40 of A2 debit over ONE product held in TWO allocation rows whose real shares are £15 (3 units
 * off a £5 layer) and £25 (1 unit off a £25 layer). The rebalancer re-created both rows after A2
 * stamped the order, so neither records its own share and only the order's £40 survives — and the
 * blended rate is £10 a unit, which is neither row's.
 *
 * The line total is £40 of a £100 order, so refunding every unit is still a PARTIAL refund and the
 * full refund's residue never runs.
 */
function a2StagedOneProductTwoBasislessRows(): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 40,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 40 }],
    allocations: [
      {
        id: 'alloc-cheap',
        orderId: 'order-1',
        lineId: 'line-1',
        productId: 'product-1',
        warehouseId: 'warehouse-1',
        qty: 3,
        costLayerSnapshot: [{ costLayerId: 'layer-cheap', qty: 3, unitCostBase: 5 }],
      },
      {
        id: 'alloc-expensive',
        orderId: 'order-1',
        lineId: 'line-1',
        productId: 'product-1',
        warehouseId: 'warehouse-1',
        qty: 1,
        costLayerSnapshot: [{ costLayerId: 'layer-expensive', qty: 1, unitCostBase: 25 }],
      },
    ],
    costLayers: [
      { id: 'layer-cheap', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 3, unitCostBase: 5 },
      { id: 'layer-expensive', productId: 'product-1', poLineId: 'po-line-2', receivedQty: 1, unitCostBase: 25 },
    ],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  return state
}

test('a PARTIAL refund apportioning across TWO rows of ONE product refuses instead of blending (o3d-o97 r6)', async () => {
  // THE FINDING, worked. A2 debited £40: 3 units at £5 (£15) and 1 unit at £25. Neither row records
  // its share, so r5 sees one product, calls the £10 blended rate "that product's own average" and
  // lets a partial use it. One unit back is then £10 credited to Allocated Inventory for a unit A2
  // debited at either £5 or £25 — never £10 — and the cap does not bite (£10 is under the £40 open
  // balance) and the residue does not run (this is a partial), so nothing corrects it.
  const state = a2StagedOneProductTwoBasislessRows()
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 40 })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 10 }],
    reason: 'One unit back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, "not r5's £10 for a unit A2 never debited £10 for")
  assert.equal(findInventoryReversalDebit(result), null)
  assert.equal(state.refunds[0].allocatedReliefAmount, 0, 'it relieved nothing, so a later refund may take it all')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /reverses 1 of the 4 such unit\(s\) spread across 2 separately-valued allocation rows \(1 product\(s\)\)/,
    'the pool is one PRODUCT and two ROWS, and it is the rows that make the rate a fiction',
  )
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /remaining A2 debit of £40\.00/)
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the order stays staged and inside both batch windows')
})

test('a PARTIAL refund that empties the WHOLE pool still credits it — the total is exact (o3d-o97 r6)', async () => {
  // The other edge, and the reason the gate is not "two rows, always refuse". The residual IS the
  // pool's debit by construction, so taking every unit of every unrecorded row credits exactly £40
  // whatever the per-row split was — the split cancels in the sum. Still a PARTIAL refund (£40 of a
  // £100 order), so the full refund's residue is not what is saving it here.
  const state = a2StagedOneProductTwoBasislessRows()
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 40 })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 40 }],
    reason: 'All four units back',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), 40, 'exactly the recorded debit, from the four units that share it')
  assert.equal(findInventoryReversalDebit(result), 40)
})

test('the SAME inexact apportionment on a FULL refund is not refused — cap and residue close it (o3d-o97 r6)', async () => {
  // The gate has to be a gate, not a ban: this refund prices ONE of the pool's four units at the
  // same fictional £10 blend the test above refuses over — k=1, n=4, two separately-valued rows —
  // and it is allowed, because a FULL refund's cap and residue close the order to precisely the
  // open balance whatever the per-line split was. £10 from the line, £30 from the residue, £40 in
  // total: exactly the recorded debit. Refusing here would strand the whole £40 for ever, since a
  // full refund closes both daily-batch windows permanently.
  const state = a2StagedOneProductTwoBasislessRows()
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 40 })

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    lines: [
      { lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 10 },
      { lineId: null, productId: null, description: 'Monetary remainder', qty: 0, totalBase: 90, lineKind: 'sale' as const },
    ],
    reason: 'One unit back and the rest in cash',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL', 'a total that quietly fell short would make this vacuous')
  assert.equal(findAllocatedInventoryCredit(result), 40, 'the £10 blended line plus the £30 residue — exactly the recorded debit')
  assert.equal(findInventoryReversalDebit(result), 40)
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'the accounted-for debit allows the un-stage')
})

// ---------------------------------------------------------------------------------------------
// o3d-w00 (Codex r10 #2): THE FENCE'S SCOPE AND THE POSTER'S SCOPE ARE THE SAME SET OF LINES.
//
// r8/r9 skipped every refund line with no tax snapshot on the stated ground that "the credit-note
// poster refuses those on its own". It refuses nothing: queueRefundAccountingActions falls back to the
// line's re-derived sales tax type, then to the order's default, and finally posts the line with no tax
// code at all. The blind spot was exactly the rows the fence could not see — every legacy line written
// before the snapshot column existed, and every line created while credit-note posting was off.
// ---------------------------------------------------------------------------------------------

test('the retry fence prices a line with NO snapshot the way the poster will post it (o3d-w00 Codex r10 #2)', async () => {
  // OUTPUT2 edited to 5% since the refund was created, and this line carries no snapshot. The poster
  // re-derives OUTPUT2 from the sales line's own TaxRate and posts under it, so the credit note comes
  // to £10.50 against the £12.00 the customer's money says this line is worth — and the fence has to
  // see the same line the poster does.
  const state = retryFenceState(0.05)
  state.refundLines[0].accountingTaxType = null
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  const error = result.success === false ? result.error : ''
  assert.match(error, /This refund is recorded, but its credit note has NOT been raised/)
  assert.match(error, /returned 12\.00 of the customer's money/)
  assert.match(error, /credit note would come to 10\.50/, 're-derived at the code the poster will use')
  assert.equal(state.refunds[0].accountingRetryRequired, true, 'and stays visible for an operator')
})

test("a snapshot-less UNLINKED line is priced at the order default, as the poster prices it (o3d-w00 Codex r10 #2)", async () => {
  // No snapshot AND no sales line to re-derive from: the poster's last fallback is the accounting code
  // of the order's own default rate, which is the identity the invoice posted such a line under.
  const state = retryFenceState(0.05)
  state.refundLines[0].accountingTaxType = null
  state.refundLines[0].salesOrderLineId = null
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /credit note would come to 10\.50/)
})

test('the SNAPSHOT still wins wherever there is one (o3d-w00 Codex r9 #2 / r10 #2)', async () => {
  // The scopes are identical; the VALUES are not interchangeable. This line was snapshotted under a
  // zero-rated code and that is what its credit note posts under — re-deriving would find OUTPUT2 at
  // the 20% the line was sold at and wave through a credit note that comes to £10.00 against £12.00.
  const state = retryFenceState(0.2)
  state.refundLines[0].accountingTaxType = 'ZERORATEDOUTPUT'
  state.taxRates = [
    { name: 'Standard', accountingTaxType: 'OUTPUT2', rate: 0.2, active: true, usedFor: 'SALES' },
    { name: 'Zero', accountingTaxType: 'ZERORATEDOUTPUT', rate: 0, active: true, usedFor: 'SALES' },
  ]
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /credit note would come to 10\.00/)
})

// ---------------------------------------------------------------------------------------------
// o3d-w00 (Codex r10 #3): A BASE-ONLY ROW IS CREDITED IN FULL, SO IT IS WEIGHED IN FULL.
//
// The credit-note payload posts each line's BASE column when the order is in the base currency and its
// FOREIGN column otherwise, while both fences read the foreign column unconditionally.
// SalesOrderRefundLine.totalForeign is `Decimal @default(0)`, so a legacy row — or any caller that
// states only base money — is credited for real money the fence measured as zero: its per-leg check
// passed on a net of nothing and the aggregate dropped it outright.
// ---------------------------------------------------------------------------------------------

test('a base-only refund line is checked against what its credit note posts (o3d-w00 Codex r10 #3)', async () => {
  // £10.00 of zero-rated goods, stated as base money only. The order is in the base currency, so the
  // credit note posts that £10.00 under the order default (OUTPUT2, 20%) and comes to £12.00.
  const state = fallsBackToOrderDefaultState(0)
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ ...ITEMISED_SALE_REFUND, totalForeign: 0, chargedTaxForeign: 0 }],
    reason: 'Customer return',
    externalRefundId: 8811,
    creditNotePrefix: 'CN-',
    activeAccountingConnector: 'xero',
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.quarantine, true)
  const error = result.success === false ? result.error : ''
  assert.match(error, /returned 10\.00 of the customer's money/)
  assert.match(error, /credit note would come to 12\.00/)
  assert.equal(state.refunds.length, 0, 'nothing was created')
})

test('base-only rows reach the AGGREGATE drift check too (o3d-w00 Codex r10 #3)', async () => {
  // Three £1.00 lines charged at 19% posting under a 20% code: each is out by exactly one penny, which
  // the per-leg tolerance passes every time, and the three together are the drift the aggregate exists
  // to catch. Every refund line states base money only, so before this they weighed nothing at all.
  const base = baseState()
  const state = baseState({
    orders: [{
      ...base.orders[0],
      status: 'REFUNDED', refundStatus: 'FULL',
      totalBase: 3.57, taxBase: 0.57, taxRateName: 'Standard', currency: 'GBP',
      taxForeign: 0.57, shippingForeign: 0,
      revenueDeferredDate: new Date('2026-01-01'), unearnedRevenueAmount: 3.57,
    }],
    lines: [1, 2, 3].map((n) => ({
      id: `line-${n}`, orderId: 'order-1', productId: `product-${n}`, description: `Widget ${n}`,
      qty: 1, totalBase: 1, totalForeign: 1, taxForeign: 0.19,
      taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false },
    })),
    refunds: [{
      id: 'refund-1', orderId: 'order-1', creditNoteNumber: 'CN-2026-00001', externalRefundId: null,
      reason: 'Customer return', totalForeign: 3, totalBase: 3, returnWarehouseId: null,
      accountingRetryRequired: true, accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: null,
    }],
    refundLines: [1, 2, 3].map((n) => ({
      id: `refund-line-${n}`, refundId: 'refund-1', salesOrderLineId: `line-${n}`, productId: `product-${n}`,
      description: `Widget ${n}`, qty: 1, unitPriceForeign: 0, unitPriceBase: 1,
      // The defect in one field: real base money against the `@default(0)` foreign column.
      totalForeign: 0, totalBase: 1,
      accountingTaxType: 'OUTPUT2', reverseCharge: false, lineKind: 'sale',
    })),
    taxRates: [{ name: 'Standard', accountingTaxType: 'OUTPUT2', rate: 0.2, active: true, usedFor: 'SALES' }],
  })
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })

  assert.equal(result.success, false)
  const error = result.success === false ? result.error : ''
  assert.match(error, /across 3 parts of the order/, 'all three were weighed, not dropped')
  assert.match(error, /No single part is out by enough to be refused on its own/)
})

// ---------------------------------------------------------------------------
// o3d-ypkk — REFUNDING A PARTIALLY-SHIPPED ORDER AFTER GROUP A2 HAS RUN.
//
// A2 used to value an order from its SHIPMENT snapshots as soon as it carried any SHIPPED shipment
// and write an EMPTY `costLayerSnapshot` to every allocation row on it. The dispatched units were
// posted; the units still on the shelf were left with no recorded cost basis anywhere, silently.
// Nothing read the emptiness until someone refunded, at which point `consumeAllocationCostForLine`
// refused with "requested N unit(s) of allocation cost basis but only 0 available across recorded
// allocations" — a refusal with no operator remedy, because the basis had never been written.
//
// What A2 writes now is pinned on the LIVE writer in
// tests/accounting/daily-batch-a2-mixed-shipment.test.ts ('o3d-ypkk'). This is the other end of the
// same order: the refund that used to be the only thing that noticed. The allocation row is built
// with A2's OWN exported helper rather than a hand-written array, so a change to what A2 records
// moves this fixture with it instead of leaving it asserting a shape production no longer writes.
// ---------------------------------------------------------------------------

/** The layers the DISPATCH consumed: 6 units at £3, referred back to the allocation row (scjz.18). */
const YPKK_DISPATCHED_SNAPSHOT = [{
  costLayerId: 'layer-dispatched',
  qty: '6.000000',
  unitCostBase: '3.000000',
  shipmentLineId: 'shipment-line-1',
  source: 'shipment',
  orderAllocationId: 'alloc-1',
}]

/**
 * A partially-shipped, A2-staged order: 10 allocated, 6 dispatched at £3, 4 still on the shelf
 * pinned at £5. A2 debited Allocated Inventory £38 for it (£18 + £20) and Group B has since
 * credited £18 of that back for the dispatch, leaving £20 open — exactly the 4 unshipped units.
 */
function ypkkPartiallyShippedState(allocationSnapshot: unknown): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 38,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 10,
      totalBase: 100,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 60,
      cogsBatchAmount: 18,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        productId: 'product-1',
        qty: 6,
        costLayerSnapshot: YPKK_DISPATCHED_SNAPSHOT,
      }],
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 10,
      costLayerSnapshot: allocationSnapshot,
      allocationBatchAmount: 38,
    }],
    costLayers: [
      { id: 'layer-dispatched', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 6, unitCostBase: 3 },
      { id: 'layer-shelf', productId: 'product-1', poLineId: 'po-line-2', receivedQty: 4, unitCostBase: 5 },
    ],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  withRecordedA2Journal(state, { status: 'SYNCED', journalDebit: 38 })
  withRecordedGroupBRelief(state, { amount: 18, status: 'SYNCED' })
  return state
}

/** What Group A2 writes onto the row today: the 6 dispatched units RECORDED, then the 4 pinned. */
function ypkkA2AllocationSnapshot(): unknown[] {
  const recorded = takeShipmentAccountedEntries(
    [],
    [{ id: 'shipment-line-1', costLayerSnapshot: YPKK_DISPATCHED_SNAPSHOT as never }],
    toDecimal(6),
    'alloc-1',
  )
  return [
    // A2 stamps every entry it VALUES with what it posted for it (`withPostedUnitCost`), which is
    // what the reversal reads instead of a pin a later revaluation may have rewritten.
    ...recorded.map((entry) => ({ ...entry, postedUnitCostBase: entry.unitCostBase })),
    { costLayerId: 'layer-shelf', qty: '4.000000', unitCostBase: '5.000000', postedUnitCostBase: '5.000000' },
  ]
}

/** The whole line back: 6 dispatched units and the 4 that never left the shelf. */
const YPKK_WHOLE_LINE_REFUND = {
  lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 10, totalBase: 100 }],
  reason: 'Customer cancelled the rest',
  creditNotePrefix: 'CN-',
  returnWarehouseId: 'warehouse-returns',
}

test('o3d-ypkk: refunding a partially-shipped order finds a cost basis for the UNSHIPPED units', async () => {
  const state = ypkkPartiallyShippedState(ypkkA2AllocationSnapshot())

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    accountingSettings,
    ...YPKK_WHOLE_LINE_REFUND,
  })

  assert.equal(result.success, true)
  assert.equal(result.accountingWarning, undefined, 'the reversal staged — nothing refused')
  // o3d-2sm1 r6: staged is not queued. The obligation stands until the caller has queued the syncs.
  assert.equal(state.refunds[0]?.accountingRetryRequired, true, 'the row still owes its queueing')
  settleRefundAccountingQueueing(state)
  assert.equal(state.refunds[0]?.accountingRetryRequired, false, 'and owes nothing once that lands')

  // THE UNSHIPPED HALF. The 6 dispatched units were relieved off the front of the allocation
  // record by the shipment line that carries them, so the 4 units the refund values against the
  // allocation are exactly the ones still on the shelf — at the £5 A2 posted, not the £3 dispatch.
  assert.equal(
    findAllocatedInventoryCredit(result),
    20,
    'Allocated Inventory is credited the £20 A2 debited for the 4 unshipped units',
  )
  assert.equal(findInventoryReversalDebit(result), 20, 'against a matching Inventory debit')

  // THE SHIPPED HALF, so the test cannot pass by valuing everything from one source.
  const cogs = findCogsReversalSync(result)
  assert.ok(cogs, 'the 6 dispatched units still reverse their own COGS')
  assert.equal(findCogsReversalInventoryLine(result)?.debit, 18, 'at the £3 layers the dispatch consumed')

  // And the refund's own snapshot records both, which is what a later refund on this order reads.
  const refundSnapshot = state.refundLines[0]?.costLayerSnapshot as Array<{ source?: string; qty: unknown }>
  assert.deepEqual(
    refundSnapshot.map((entry) => [entry.source, String(entry.qty)]),
    [['shipment', '6.000000'], ['allocation', '4.000000']],
    'six units reversed against the shipment, four against the allocation',
  )
})

test('o3d-ypkk: the EMPTY snapshot A2 used to write is what made that refund impossible', async () => {
  // The counter-case, and the reason the test above is not vacuous: the ONLY difference is what
  // Group A2 left on the allocation row. With the empty stamp the pre-fix A2 wrote, the same
  // refund cannot value its unshipped units at all — and says so in the words operators reported.
  const state = ypkkPartiallyShippedState([])

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    accountingSettings,
    ...YPKK_WHOLE_LINE_REFUND,
  })

  assert.equal(result.success, true, 'the refund row itself still commits — the reversal is what fails')
  assert.match(
    String(result.accountingWarning),
    /requested 4\.0000 unit\(s\) of allocation cost basis but only 0\.0000 available across recorded allocations/,
    'the refusal names the units that have no basis anywhere',
  )
  assert.equal(findAllocatedInventoryCredit(result), null, 'and nothing is credited to Allocated Inventory')
  assert.equal(state.refunds[0]?.accountingRetryRequired, true, 'the row is left owing accounting for ever')
})

// ---------------------------------------------------------------------------
// o3d-2sm1 — A REVERSAL THAT WAS STAGED AND NEVER SENT.
//
// `stageRefundAccountingReversals` ran its OWN transaction, and on a full refund that transaction
// commits the un-stage: `revenueDeferredDate`, `revenueDeferredBatchRef` and the whole A2
// attribution nulled. Only AFTER it returned did a second statement persist `accountingRetrySyncs`
// and clear `accountingRetryRequired`.
//
// Lose the process between the two and the refund is left owing accounting with nothing recorded —
// and `retrySalesOrderRefundAccounting` read the now-null deferral as "this order never owed a
// reversal", returned SUCCESS with an empty list, and let its caller clear the flag. The COGS
// reversal, the unearned reversal and the allocation reversal were dropped in silence, and the one
// record that would have brought anyone back was cleared behind them.
//
// The two writes are now ONE transaction, so the staging that produced the syncs and the record of
// them commit together or not at all. What follows pins both halves: that the un-stage goes back
// when the persist fails, and that a row already in the broken state is refused rather than
// reported complete.
// ---------------------------------------------------------------------------

/** An A2/A1-staged order with a shipped, journaled line — a full refund of it owes all three reversals. */
function sm1StagedState(): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      revenueDeferredBatchRef: 'A1-2026-01-01-deadbeef',
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-01-01-deadbeef',
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 50,
      cogsBatchAmount: 10,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        productId: 'product-1',
        qty: 1,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  state.lines[0].taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  return state
}

/**
 * A client whose ONLY failing write is the one that records what staging produced. Everything
 * inside the staging transaction — including its own `salesOrderRefund.update` for
 * `allocatedReliefAmount` — succeeds, which is what makes this the o3d-2sm1 window rather than
 * o3d-mrwu's (that one crashes before staging, and its test fails every refund update).
 */
function clientFailingOnlyTheSyncPersist(state: State): RefundServiceClient {
  const client = createClient(state)
  const realUpdate = client.salesOrderRefund.update.bind(client.salesOrderRefund)
  client.salesOrderRefund.update = (async (args: { data: Record<string, unknown> }) => {
    if ('accountingRetrySyncs' in args.data) {
      throw new Error('connection lost before the staged syncs were recorded')
    }
    return realUpdate(args as never)
  }) as unknown as typeof client.salesOrderRefund.update
  return client
}

test('o3d-2sm1: a persist that never lands takes the un-stage down with it', async () => {
  const state = sm1StagedState()

  const result = await createSalesOrderRefund(clientFailingOnlyTheSyncPersist(state), {
    orderId: 'order-1',
    // The whole order back: one dispatched unit (COGS to reverse) and one that never shipped
    // (unearned revenue to reverse), so all the reversal types this window can lose are in play.
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    returnWarehouseId: 'warehouse-returns',
    accountingSettings,
  })

  assert.equal(result.success, true, 'the refund row itself is committed by an earlier transaction')
  assert.equal(state.orders[0].refundStatus, 'FULL', 'and it IS the full refund that un-stages the order')

  // THE POINT. Staging computed the reversals and un-staged the order in one transaction; the
  // statement that records what it produced is in that same transaction, so its failure rolls the
  // un-stage back. The evidence a reversal is owed is still on the order.
  assert.notEqual(state.orders[0].revenueDeferredDate, null, 'the A1 deferral is still standing')
  assert.equal(state.orders[0].revenueDeferredBatchRef, 'A1-2026-01-01-deadbeef', 'ref and stamp together')
  assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'and so is the A2 stamp')
  assert.equal(state.refunds[0]?.accountingRetryRequired, true, 'the refund still owes its accounting')
  assert.equal(state.refunds[0]?.accountingRetrySyncs ?? null, null, 'and nothing was recorded for it')

  // AND IT IS ACTUALLY RECOVERABLE — the reversal is re-derived and returned, not reported as
  // "nothing to do". This is the assertion the pre-fix code failed: it returned success with [].
  const retry = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: state.refunds[0]!.id,
    accountingSettings,
  })
  assert.equal(retry.success, true)
  assert.deepEqual(
    retry.success ? retry.accountingSyncs.map((sync) => sync.type).sort() : [],
    ['COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'],
    'the retry stages the COGS reversal and the unearned/allocation reversal it owed all along',
  )
})

test('o3d-2sm1: a retry REFUSES a reversal that was staged and never recorded, instead of reporting success', async () => {
  // A row left behind by a build without the transaction above, reconstructed exactly: staging
  // COMMITTED (it wrote `reversalStagingState` in the same transaction as the un-stage, so the
  // order's stamps are gone) and the syncs were never recorded (`accountingRetrySyncs` NULL).
  const state = sm1StagedState()
  state.orders[0].revenueDeferredDate = null
  state.orders[0].revenueDeferredBatchRef = null
  state.orders[0].inventoryAllocatedDate = null
  state.orders[0].refundStatus = 'FULL'
  state.refunds.push({
    id: 'refund-1',
    orderId: 'order-1',
    creditNoteNumber: 'CN-2026-00001',
    externalRefundId: null,
    reason: 'Goodwill full refund',
    totalForeign: 100,
    totalBase: 100,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    accountingRetryRequired: true,
    accountingWarning: null,
    accountingRetrySyncs: null,
    allocatedReliefAmount: 20,
    // The witness the staging transaction wrote one statement before the un-stage. This — not the
    // nullable amount beside it — is what makes the row a PROVEN loss rather than an unreadable one.
    reversalStagingState: REVERSAL_STAGING_STAGED,
  })
  state.refundLines.push({
    id: 'refund-line-1',
    refundId: 'refund-1',
    salesOrderLineId: null,
    productId: null,
    description: 'Monetary refund',
    qty: 0,
    unitPriceForeign: 0,
    unitPriceBase: 0,
    totalForeign: 100,
    totalBase: 100,
  })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.equal(result.success, false, 'reporting success here is what dropped the reversal')
  assert.match(
    String(result.success ? '' : result.error),
    /staged but the record of them was never written/,
    'and the refusal says which of the two writes went missing',
  )
  assert.equal(
    state.refunds[0]?.accountingRetryRequired,
    true,
    'the obligation survives the retry — a failed retry is what keeps the row in front of an operator',
  )
})

test('o3d-2sm1: a refund whose staging genuinely staged NOTHING is still retried, not refused', async () => {
  // The counter-guard. A fully-shipped chargeback stages no reversal at all (scjz.70 keeps the COGS
  // as a loss) and a failed credit-note enqueue then re-flags the row. Its staging DID record
  // itself — `accountingRetrySyncs` is an empty LIST, not a NULL — so the retry must re-queue the
  // credit note exactly as before rather than refusing it as a lost reversal.
  const state = sm1StagedState()
  state.orders[0].revenueDeferredDate = null
  state.orders[0].refundStatus = 'FULL'
  state.refunds.push({
    id: 'refund-1',
    orderId: 'order-1',
    creditNoteNumber: 'CN-2026-00001',
    externalRefundId: null,
    reason: 'Payment reversed (chargeback)',
    totalForeign: 100,
    totalBase: 100,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    chargeback: true,
    accountingRetryRequired: true,
    accountingWarning: 'Refund was created, but accounting queueing failed',
    accountingRetrySyncs: [],
    allocatedReliefAmount: 0,
    // Its staging DID commit — it just had nothing to stage.
    reversalStagingState: REVERSAL_STAGING_STAGED,
  })

  const staged = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })
  assert.equal(staged.success, true, 'an empty LIST is staging that ran and staged nothing')
  assert.deepEqual(staged.success ? staged.accountingSyncs : null, [])

  // And the other direction: a refund whose staging demonstrably never ran — the witness written at
  // INSERT is still standing, and nothing has promoted it — is likewise not a lost reversal, even
  // with `accountingRetrySyncs` NULL. This is the half that keeps the refusal from being blanket.
  state.refunds[0].accountingRetrySyncs = null
  state.refunds[0].allocatedReliefAmount = null
  state.refunds[0].reversalStagingState = REVERSAL_STAGING_NOT_STAGED
  const neverStaged = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })
  assert.equal(neverStaged.success, true, 'nothing was staged, so nothing was lost')
  assert.deepEqual(neverStaged.success ? neverStaged.accountingSyncs : null, [])
})

/* --------------------------------------------------------------------------------------------
 * o3d-2sm1 ROUND 6 (Codex HIGH) — THE SAME DEFECT, ONE SEAM ALONG.
 *
 * Round 5 put the un-stage and the record of what it staged in ONE transaction, so staging can no
 * longer commit with nothing recorded behind it. But that transaction ALSO wrote
 * `accountingRetryRequired: false`, and the caller does not queue those syncs until later, outside
 * it. So the obligation was discharged one whole phase before the thing that discharges it had
 * happened, and a crash in between left a refund that owed accounting, had no queued work, and no
 * longer carried the flag that would bring anyone back to it.
 *
 * The flag is now held through the caller's queueing phase. These pin that.
 * ------------------------------------------------------------------------------------------ */

test('o3d-2sm1 r6: a crash after the staging transaction commits and before queueing lands leaves the obligation standing', async () => {
  const state = sm1StagedState()

  // Everything the SERVICE does succeeds: staging computes the reversals, un-stages the order, and
  // records the sync list — all in one commit. Then the process dies. Nothing in this test calls
  // `queueRefundAccountingActions` or `clearRefundAccountingRetryState`, because that is exactly the
  // crash being modelled: the caller never got that far.
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    returnWarehouseId: 'warehouse-returns',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  // THE UN-STAGE COMMITTED, which is what makes this window dangerous rather than merely untidy:
  // the stamps a retry would re-derive the reversals from are gone for good.
  assert.equal(state.orders[0].revenueDeferredDate, null, 'the A1 deferral is gone')

  const refund = state.refunds[0]!
  // THE FIX, AS A FACT ABOUT THE ROW. Under round 5 this read `false`, and every route back in was
  // shut by it: the retry refuses on `!accountingRetryRequired`, `reversalRecordVerdict` answers
  // `nothing-lost` from the cleared flag alone, and the invariant query is bounded by it.
  assert.equal(refund.accountingRetryRequired, true, 'the refund still owes its accounting')
  assert.deepEqual(
    (refund.accountingRetrySyncs as Array<{ type: string }>).map((sync) => sync.type).sort(),
    ['COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'],
    'and it carries the record of exactly what a retry has to queue',
  )
  // AND IT IS NOT ACCUSED OF LOSING ONE. The recorded list decides the verdict before the witness is
  // consulted, so a stale flag is never reported as a staged-and-lost reversal.
  assert.equal(reversalRecordVerdict(refund as never), 'nothing-lost')

  // RECOVERABLE, which is the whole point of holding the flag: the retry re-queues precisely the
  // syncs the crash left unqueued.
  const retry = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: refund.id,
    accountingSettings,
  })
  assert.equal(retry.success, true)
  assert.deepEqual(
    retry.success ? retry.accountingSyncs.map((sync) => sync.type).sort() : [],
    ['COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'],
    'the reversals the crash left unqueued are re-queued, not re-derived — the stamps are gone',
  )

  // THE COUNTERFACTUAL, ON THE SAME ROW. Clear the flag where the staging transaction used to clear
  // it and the identical refund becomes unreachable: the one recovery route refuses outright, and
  // the reversals are lost with no error anywhere.
  refund.accountingRetryRequired = false
  const cleared = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: refund.id,
    accountingSettings,
  })
  assert.equal(cleared.success, false)
  assert.match(
    String(cleared.success ? '' : cleared.error),
    /No failed refund accounting action is pending/,
    'a flag cleared before queueing shuts the only door back in',
  )
})

test('o3d-2sm1 r6: the staging transaction writes no discharge of its own', async () => {
  // The obligation must not be taken down by any write the SERVICE makes — not in the staging
  // transaction and not after it. `createRefund` is the only thing that may do it, and only once
  // `queueRefundAccountingActions` has returned with every sync row committed.
  const state = sm1StagedState()
  const client = createClient(state)
  const written: Array<Record<string, unknown>> = []
  const realUpdate = client.salesOrderRefund.update.bind(client.salesOrderRefund)
  client.salesOrderRefund.update = (async (args: { data: Record<string, unknown> }) => {
    written.push(args.data)
    return realUpdate(args as never)
  }) as unknown as typeof client.salesOrderRefund.update

  const result = await createSalesOrderRefund(client, {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.ok(
    written.some((data) => 'accountingRetrySyncs' in data),
    'the staging transaction still records what it staged',
  )
  assert.ok(
    !written.some((data) => data.accountingRetryRequired === false),
    'but nothing the service writes discharges the obligation — that is the caller\'s, after queueing',
  )
})

test('o3d-2sm1: staging that produced no syncs RECORDS the empty list rather than leaving NULL', async () => {
  // The column has to be able to tell the two apart, or the refusal above cannot exist: `DbNull`
  // for an empty list made "staged nothing" and "never recorded" the same stored value, which is
  // the o3d-clxw shape — an empty field is not a zero.
  const state = sm1StagedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Payment reversed (chargeback)',
    creditNotePrefix: 'CN-',
    accountingSettings,
    chargeback: true,
  })

  assert.equal(result.success, true)
  assert.deepEqual(result.success ? result.accountingSyncs : null, [], 'a fully-shipped chargeback stages no reversal')
  assert.deepEqual(
    state.refunds[0]?.accountingRetrySyncs,
    [],
    'and the row says so with a written empty list, not an absence',
  )
})

// ---------------------------------------------------------------------------
// o3d-2sm1, Codex r1 (CRITICAL) — THE ROWS THAT PREDATE EVERY COLUMN THE ANSWER WAS BUILT ON.
//
// Round 1 decided "was a reversal staged and never recorded?" with
// `allocatedReliefAmount != null && accountingRetrySyncs == null`. Both columns are nullable, were
// never backfilled, and were both added AFTER the two-commit window they were being asked about.
// A row written before them answers NULL/NULL — which that predicate read as FALSE, i.e. "staging
// never committed, carry on". The genuinely lost legacy reversal, the exact row the check exists
// for, was waved through; so was the legacy row that never staged anything. The answer was
// uninformative in both directions, and on the retry path "carry on" means reporting success and
// letting `retryRefundAccounting` write `accountingRetryRequired: false` — which erases the last
// durable trace of the loss AND the invariant query's own bound.
//
// The two fixtures below are DELIBERATELY SEPARATE and describe genuinely different histories. One
// really did lose a staged reversal; the other never staged one. In the database they are identical
// — that is the finding — so the fix cannot be to guess between them. It is to say so, which both
// tests assert, and to keep the flag standing so the row is still there to be decided by hand.
// ---------------------------------------------------------------------------

/**
 * A PRE-WITNESS ROW WHOSE REVERSAL WAS GENUINELY LOST. The order was A1-deferred and A2-staged; a
 * full refund's staging computed all three reversals, un-staged the order (both stamps gone,
 * `refundStatus: 'FULL'`) and the process died before the syncs were recorded. Because the row
 * predates `accounting_allocated_relief_amount` as well, even the relief figure the round-1
 * predicate leaned on is absent — which is precisely why it read the row as "nothing was staged".
 */
function sm1PreWitnessLostRow(): State {
  const state = sm1StagedState()
  state.orders[0].revenueDeferredDate = null
  state.orders[0].revenueDeferredBatchRef = null
  state.orders[0].inventoryAllocatedDate = null
  state.orders[0].refundStatus = 'FULL'
  state.refunds.push({
    id: 'refund-1',
    orderId: 'order-1',
    creditNoteNumber: 'CN-2026-00001',
    externalRefundId: null,
    reason: 'Goodwill full refund',
    totalForeign: 100,
    totalBase: 100,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    accountingRetryRequired: true,
    accountingWarning: null,
    accountingRetrySyncs: null,
    // Written before EITHER column existed. Not "zero relief" and not "no witness recorded" — no
    // writer was ever able to speak for this row at all.
    allocatedReliefAmount: null,
  })
  state.refundLines.push({
    id: 'refund-line-1',
    refundId: 'refund-1',
    salesOrderLineId: null,
    productId: null,
    description: 'Monetary refund',
    qty: 0,
    unitPriceForeign: 0,
    unitPriceBase: 0,
    totalForeign: 100,
    totalBase: 100,
  })
  return state
}

/**
 * A PRE-WITNESS ROW THAT NEVER STAGED ANYTHING. A different history entirely: this order was never
 * revenue-deferred and never A2-staged, so no reversal was ever owed. The refund is flagged only
 * because the credit-note enqueue failed afterwards — the shape `credit-note-order-discount` and
 * the external-fulfillment writer both produce. It is a PARTIAL refund, so nothing un-staged
 * anything; the order's null deferral date is original, not a residue.
 */
function sm1PreWitnessNeverStagedRow(): State {
  const state = baseState({})
  state.orders[0].refundStatus = 'PARTIAL'
  state.refunds.push({
    id: 'refund-1',
    orderId: 'order-1',
    creditNoteNumber: 'CN-2026-00002',
    externalRefundId: null,
    reason: 'Partial goodwill',
    totalForeign: 40,
    totalBase: 40,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    accountingRetryRequired: true,
    accountingWarning: 'Refund was created, but accounting queueing failed',
    accountingRetrySyncs: null,
    allocatedReliefAmount: null,
  })
  state.refundLines.push({
    id: 'refund-line-1',
    refundId: 'refund-1',
    salesOrderLineId: null,
    productId: null,
    description: 'Monetary refund',
    qty: 0,
    unitPriceForeign: 0,
    unitPriceBase: 0,
    totalForeign: 40,
    totalBase: 40,
  })
  return state
}

test('o3d-2sm1 Codex r1: a PRE-WITNESS row whose staged reversal was lost is NOT waved through as "nothing was staged"', async () => {
  // THE REGRESSION. Under round 1 this returned success with an empty sync list, and its caller
  // then cleared `accountingRetryRequired` — the loss the whole issue is about, re-run by the fix
  // that was meant to catch it, on the only rows that can still be in that state.
  const state = sm1PreWitnessLostRow()
  assert.equal(state.refunds[0].allocatedReliefAmount, null, 'the round-1 discriminator is absent')
  assert.equal(state.refunds[0].reversalStagingState, undefined, 'and so is the witness — it predates both')

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.equal(result.success, false, 'success here is what drops the reversal and clears the flag behind it')
  assert.match(
    String(result.success ? '' : result.error),
    /predates the record of whether its accounting reversals were staged/,
    'and it refuses on the honest ground — undecidable, not "staged and lost"',
  )
  assert.equal(
    state.refunds[0]?.accountingRetryRequired,
    true,
    'the flag survives, so the row stays inside the invariant query that reports it',
  )
  assert.equal(state.refunds[0]?.accountingRetrySyncs ?? null, null, 'and nothing was invented onto the row')
})

test('o3d-2sm1 Codex r1: a PRE-WITNESS row that never staged anything gets the SAME answer, and it is not called a loss', async () => {
  // THE OTHER DIRECTION, on its own fixture and its own history — a partial refund on an order that
  // was never revenue-deferred, so no reversal was ever owed. In the database it is byte-identical
  // to the row above, which is the finding: no predicate can separate them. What it must not do is
  // pick one and assert it. It refuses on the same undecidable ground, and the wording never claims
  // a reversal was staged.
  const state = sm1PreWitnessNeverStagedRow()
  assert.equal(state.orders[0].revenueDeferredDate, null, 'never deferred — nothing was ever owed here')

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
  })

  assert.equal(result.success, false)
  const error = String(result.success ? '' : result.error)
  assert.match(error, /predates the record of whether its accounting reversals were staged/)
  assert.doesNotMatch(
    error,
    /staged but the record of them was never written/,
    'the confirmed-loss wording is reserved for rows that carry the witness',
  )
  assert.match(error, /if nothing was owed, clear this flag by hand/, 'and the remedy for THIS history is named')
  assert.equal(state.refunds[0]?.accountingRetryRequired, true, 'refusing costs an operator a manual clear, not the record')
})

test('o3d-2sm1 Codex r1: the witness is written at INSERT and promoted by the staging transaction', async () => {
  // What makes the three states distinguishable GOING FORWARD, and why a NULL can be read as "this
  // row predates the column" rather than "nothing was staged": every row minted from here on says
  // which it is, from the moment it exists.
  const state = sm1StagedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(result.success, true)
  assert.equal(
    state.refunds[0]?.reversalStagingState,
    REVERSAL_STAGING_STAGED,
    'staging committed, so the witness it wrote one statement before the un-stage is standing',
  )
  assert.equal(state.orders[0].revenueDeferredDate, null, 'and the un-stage it commits with did happen')
})

test('o3d-2sm1 Codex r1: a staging that rolls back leaves the witness at NOT_STAGED', async () => {
  // The witness is only proof because it shares the staging transaction's fate. The persist fails,
  // the transaction rolls back, and the row is left saying exactly what is true of it: born under
  // code that keeps the column, nothing staged. A retry then re-derives from the stamps the
  // rollback preserved — no refusal, because there is nothing undecidable about this row.
  const state = sm1StagedState()

  await createSalesOrderRefund(clientFailingOnlyTheSyncPersist(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })

  assert.equal(
    state.refunds[0]?.reversalStagingState,
    REVERSAL_STAGING_NOT_STAGED,
    'the promotion rolled back with the staging that wrote it',
  )
  assert.equal(state.refunds[0]?.accountingRetryRequired, true, 'and the row still owes its accounting')

  const retry = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: state.refunds[0]!.id,
    accountingSettings,
  })
  assert.equal(retry.success, true, 'a witnessed never-staged row is recoverable, not refused')
})

// ---------------------------------------------------------------------------------------------
// o3d-i0o6 r2 — THE STAMP IS A LIFECYCLE MARKER, NOT EVIDENCE THAT A DEBIT POSTED.
//
// `inventoryAllocatedDate` says "Group A2 still has work to do on this order". The DECLARED
// allocation rewrite CLEARS IT ON PURPOSE — so A2 comes back and posts the increment — and
// deliberately KEEPS `allocationBatchAmount` and the whole journal attribution, because those are
// the record of what A2 has already debited. r1 gated both the proof and the open-balance
// calculation on that stamp, so in the state the rewrite leaves behind:
//
//   * the proof never ran, and a FAILED / CANCELLED / cross-ledger A2 journal produced a
//     full-value credit against a debit that never posted in these books; and
//   * the open balance was never computed, so the cap was ABSENT — and an absent cap is not a
//     smaller ceiling, it is no ceiling, so even a VALID journal could be over-credited.
//
// The state is reached below by running `resetAllocationAccountingIfStaged` itself.
// ---------------------------------------------------------------------------------------------

/**
 * Put `state` through the DECLARED allocation rewrite — the caller states the set it is about to
 * write, that set holds quantity nothing has accounted, so A2 is handed the order back.
 *
 * Everything here is a double for the transaction, never for the decision: the rewrite reads the
 * order's own stamp and attribution, the persisted rows' pinned layers and the A2 journal's status
 * out of `state`, and whatever it decides to write is applied back onto `state`.
 */
async function unstageThroughDeclaredAllocationRewrite(state: State, declaredQty: number): Promise<void> {
  const order = state.orders[0]
  const tx = {
    salesOrder: {
      findUnique: async () => ({
        inventoryAllocatedDate: order.inventoryAllocatedDate,
        allocationBatchAmount: order.allocationBatchAmount,
        allocationBatchSyncLogId: order.allocationBatchSyncLogId ?? null,
      }),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(order, data)
        return {}
      },
    },
    shipment: { findFirst: async () => null },
    shipmentLine: { findMany: async () => [] },
    accountingSyncLog: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = (state.accountingSyncLogs ?? []).find((candidate) => (candidate as { id?: string }).id === where.id)
        // o3d-3la07: a fixture that names no ledger-standing column means the connector's own writeback.
        return row ? { settlementBasis: null, abandonedBeforeRemoteCall: null, externalTransactionId: null, ...row } : null
      },
    },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => data },
    // No return cases on these orders.
    returnCase: { findMany: async () => [], count: async () => 0 },
    returnCaseReceipt: { count: async () => 0, findMany: async () => [] },
    salesOrderRefundLine: { findMany: async () => [] },
    orderAllocation: {
      findMany: async () => state.allocations.map((row) => ({
        lineId: row.lineId,
        productId: row.productId,
        warehouseId: row.warehouseId,
        costLayerSnapshot: row.costLayerSnapshot,
      })),
      updateMany: async () => ({ count: 0 }),
    },
  }
  await resetAllocationAccountingIfStaged(
    tx as unknown as Parameters<typeof resetAllocationAccountingIfStaged>[0],
    'order-1',
    {
      nextAllocations: state.allocations.map((row) => ({
        lineId: row.lineId,
        productId: row.productId,
        warehouseId: row.warehouseId,
        qty: toDecimal(declaredQty),
      })),
    },
  )
}

/** Everything the rewrite is supposed to have done, asserted so the tests below cannot go vacuous. */
function assertStampClearedAttributionKept(state: State): void {
  assert.equal(
    state.orders[0].inventoryAllocatedDate,
    null,
    'the declared rewrite really did clear the A2 stamp — if it did not, the tests below are about nothing',
  )
  assert.equal(state.orders[0].allocationBatchAmount, 40, 'and really did keep the recorded debit')
  assert.equal(state.orders[0].allocationBatchSyncLogId, 'a2-log-1', 'and the journal the debit was staged into')
  assert.equal(state.orders[0].allocationBatchConnector, 'xero', 'and the ledger it was raised on')
  assert.equal(state.orders[0].allocationBatchAccountCode, accountingSettings.allocatedInventoryAccount)
}

/** The refund's own lines, valuing all four allocated units — so there is a line basis to over-credit. */
function fourUnitLineRefund() {
  return {
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 4, totalBase: 100 }],
    reason: 'All four units back',
    creditNotePrefix: 'CN-',
  }
}

test('o3d-i0o6 r2: a rewrite that cleared the A2 stamp does not waive the PROOF — a CANCELLED journal still reverses nothing', async () => {
  // A2 recorded £40 under journal a2-log-1, and that journal was CANCELLED: nothing was debited to
  // Allocated Inventory for this order. An ordinary allocation edit then added quantity, which
  // cleared the stamp and kept the record. Gated on the stamp, the refund asked no question at all
  // and credited the lines' whole £40 to an account that never held a penny of it.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'CANCELLED' })
  await unstageThroughDeclaredAllocationRewrite(state, 6)
  assertStampClearedAttributionKept(state)

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    accountingSettings,
    ...fourUnitLineRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    null,
    'nothing is credited — the question is asked of the ATTRIBUTION, which the rewrite kept, not of the stamp it cleared',
  )
  assert.equal(findInventoryReversalDebit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /is CANCELLED, not SYNCED/)
})

test('o3d-i0o6 r2: a rewrite that cleared the A2 stamp does not waive the CAP either', async () => {
  // The other half, and the one a VALID journal reaches. A2 debited £24 for this order; the
  // allocation row still records the £40 basis an earlier, larger pass wrote, so the refund's lines
  // value £40. Gated on the stamp, the open balance was never computed — and an absent cap is not a
  // higher ceiling, it is none, so all £40 went out against a £24 debit.
  const state = a2StagedFourUnitState()
  state.orders[0].allocationBatchAmount = 24
  withRecordedA2Journal(state, { status: 'SYNCED' })
  await unstageThroughDeclaredAllocationRewrite(state, 6)
  assert.equal(state.orders[0].inventoryAllocatedDate, null, 'the rewrite cleared the stamp')
  assert.equal(state.orders[0].allocationBatchAmount, 24, 'and kept the £24 A2 actually debited')

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    accountingSettings,
    ...fourUnitLineRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    24,
    'capped at what A2 debited and nothing has relieved — never the £40 the lines valued',
  )
  assert.equal(findInventoryReversalDebit(result), 24, 'and the contra matches it')
})

test('o3d-i0o6 r2: the CONTROL — the same rewrite still lets a fully proved debit reverse in full', async () => {
  // The gate is a gate. Same cleared stamp, same preserved attribution, a SYNCED journal on the
  // recorded ledger and account, and the whole £40 comes back out.
  const state = a2StagedFourUnitState()
  withRecordedA2Journal(state, { status: 'SYNCED' })
  await unstageThroughDeclaredAllocationRewrite(state, 6)
  assertStampClearedAttributionKept(state)

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    activeAccountingConnector: 'xero',
    accountingSettings,
    ...fourUnitLineRefund(),
  })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 40)
  assert.equal(state.refunds[0].allocationBasisUnresolved ?? null, null, 'and nothing is withheld')
})

/**
 * o3d-i0o6 r3 (Codex round 2, HIGH 2) — AN UNPROVABLE ATTRIBUTION AUTHORISES NOTHING.
 *
 * r2's stated achievement was that "a refusal and an unprovable state both cap at £0.00". The
 * `unattributed` verdict contradicted it: its own definition is that the posting and the ledger
 * CANNOT be established, and the cap read its `recordedDebit` as a ceiling. Two unprovable states,
 * two different ceilings, and the more ignorant one was the more permissive.
 *
 * r3 removes the figure from the verdict rather than removing the read: `recordedDebit` now exists
 * on `posted` and on nothing else, so a caller that caps on an unprovable verdict does not compile.
 * What is testable at runtime is the consequence — nothing credited, and the reason on the row.
 */
test('o3d-i0o6 r3: an A2 debit whose passes are not on record credits NOTHING, and says why', async () => {
  const state = a2StagedAllocatedState()
  // The pre-history row: an amount, no recorded passes, no journal named. Reachable two ways — an
  // order staged before either set of columns existed, and (see the daily-batch incremental-pass
  // suite) a later A2 pass whose window rounded to zero and nulled the attribution beside it.
  state.orders[0].allocationBatchPasses = null
  state.orders[0].allocationBatchSyncLogId = null
  state.orders[0].allocationBatchConnector = null
  state.orders[0].allocationBatchAccountCode = null

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(
    findAllocatedInventoryCredit(result),
    null,
    'NOT £20: an amount whose passes nobody recorded is not evidence any of it reached a ledger',
  )
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /named no journal, so whether that debit reached a ledger — and which ledger — cannot be established/,
    'and the operator is told the truth rather than shown a fabricated £0.00 open balance',
  )
  assert.notEqual(
    state.orders[0].inventoryAllocatedDate,
    null,
    'the A2 stamp and its attribution survive, so the standing invariants keep reporting the order',
  )
})

test('o3d-i0o6 r3: a partial refund on an unprovable A2 debit reverses nothing either', async () => {
  // The cap, not just the residue. A partial refund's LINES valued £10 of allocated basis here, and
  // under r2 the unprovable verdict's recorded figure was the ceiling those £10 fitted inside.
  const state = a2StagedAllocatedState()
  state.orders[0].allocationBatchPasses = null
  state.orders[0].allocationBatchSyncLogId = null

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 40 }],
    reason: 'Partial return',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL')
  assert.equal(findAllocatedInventoryCredit(result), null, 'the £10 the lines valued is withheld, not credited')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /valued £10\.00 of allocated basis and NONE of it was credited/,
    'and the refusal names what it cost, on the row an operator reconciles against',
  )
})

/**
 * o3d-i0o6 r3 (Codex round 2, HIGH 1) — THE PIN TRAVELS ON THE REQUEST.
 *
 * The proof establishes the debit against ONE connector and the journal's account codes come from
 * that connector's settings. The request is the only thing that crosses from staging to the
 * hand-off that queues it — and, through `accountingRetrySyncs`, to a retry days later — so the
 * connector has to be on the request or the enqueue resolves it again for itself.
 */
test('o3d-i0o6 r3: the staged allocation credit names the ledger its debit was PROVED on', async () => {
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const reversal = result.success && result.accountingSyncs.find((sync) => sync.type === 'UNEARNED_REV_REVERSAL')
  assert.ok(reversal, 'the allocation credit was staged')
  assert.equal(findAllocatedInventoryCredit(result), 20, 'and it really does credit Allocated Inventory')
  assert.equal(
    reversal.connector,
    'xero',
    'pinned to the proved ledger, so the facade enqueue cannot resolve a different one later',
  )
  // And it SURVIVES the persist/replay round trip, which is where a field a parser does not name
  // silently disappears.
  const persisted = state.refunds[0].accountingRetrySyncs as Array<Record<string, unknown>>
  const persistedReversal = persisted.find((sync) => sync.type === 'UNEARNED_REV_REVERSAL')
  assert.equal(persistedReversal?.connector, 'xero', 'the retry replays it on the same ledger')
})

/**
 * o3d-j625 — AND THE CHART TRAVELS TOO, WHICH IS A DIFFERENT FACT FROM THE PIN.
 *
 * The pin says which BOOKS the credit belongs in and is present only where a debit was proved. The
 * chart says whose ACCOUNT NUMBERS are on the page, and that is true of every staged journal —
 * `settings.inventoryAccount`, `settings.cogsAccount`, `settings.unearnedRevenueAccount`,
 * `settings.allocatedInventoryAccount` are one connector's codes, read once at staging. An unpinned
 * unearned-only reversal had NOTHING at all naming its chart, so the hand-off (or a retry days later)
 * resolved the active connector afresh and wrote one connector's row carrying the other's codes.
 */
test('o3d-j625: every staged reversal names the chart its account codes came from, pinned or not', async () => {
  // `sm1StagedState` is the fixture that stages BOTH reversal types. A fixture that stages only one of
  // them would let a "for every staged sync" loop pass while examining a single type, which is how this
  // test first passed under a mutation that stripped the COGS reversal's chart.
  const state = sm1StagedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Customer cancelled',
    creditNotePrefix: 'CN-',
    returnWarehouseId: 'warehouse-returns',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const staged = result.success ? result.accountingSyncs : []
  // THE PRECONDITION, ASSERTED: both account-code-bearing reversals are really in this list.
  assert.deepEqual(
    staged.map((sync) => sync.type).sort(),
    ['COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'],
    'the fixture must stage both reversal types, or the loop below examines one of them',
  )
  for (const sync of staged) {
    assert.equal(
      sync.chartConnector,
      'xero',
      `${sync.type} was staged from Xero's chart and must say so \u2014 otherwise the hand-off resolves the `
      + 'connector again and can write the other one\u2019s row with these codes',
    )
  }

  // AND IT IS PERSISTED. `accountingRetrySyncs` is what crosses to a retry days later.
  const persisted = state.refunds[0].accountingRetrySyncs as Array<Record<string, unknown>>
  assert.equal(persisted.length, 2)
  for (const sync of persisted) {
    assert.equal(sync.chartConnector, 'xero', `${String(sync.type)} lost its chart on the way to the database`)
  }
})

/**
 * o3d-j625 — AND THE CHART SURVIVES THE READ BACK, WHICH IS A DIFFERENT ASSERTION FROM THE WRITE.
 *
 * The test above proves the chart is WRITTEN to `accountingRetrySyncs`. It says nothing about the read:
 * `parseRefundAccountingRetrySyncs` rebuilds each request field by field and silently drops anything it
 * does not name, and that half is only reached by the RETRY. A mutation that deleted the chart from the
 * parser left the write-side test green — this is the assertion that catches it, and its absence is why
 * the round-trip claim was, for one round, a claim about the wrong half.
 */
test('o3d-j625: a retry replays the staged chart, so it re-queues on the connector the codes came from', async () => {
  const persistedSyncs = [{
    type: 'COGS_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal',
    // Staged from Xero's chart, days ago. The two account codes below are Xero's.
    chartConnector: 'xero' as const,
    payload: {
      date: '2026-01-03',
      reference: 'COGS reversal: SO-1',
      lines: [
        { accountCode: '1200', description: 'COGS reversal: SO-1', debit: 20 },
        { accountCode: '5000', description: 'COGS reversal: SO-1', credit: 20 },
      ],
    },
  }]
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null,
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Full return',
      totalForeign: 100,
      totalBase: 100,
      returnWarehouseId: null,
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: persistedSyncs,
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 100,
      totalBase: 100,
    }],
  })
  withRecordedA2Journal(state, { status: 'SYNCED' })

  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const replayed = result.success ? result.accountingSyncs : []
  assert.equal(replayed.length, 1, 'precondition: the persisted sync was read back at all')
  assert.equal(
    replayed[0].chartConnector,
    'xero',
    'the parser must name the chart, or the retry queues this journal by whatever connector is active '
    + 'when someone presses the button while its account codes stay Xero\u2019s',
  )
})

/**
 * o3d-j625 r2 (Codex HIGH 2) — `null` AND ABSENT MEAN DIFFERENT THINGS, AND THE ROUND TRIP MUST NOT
 * COLLAPSE ONE INTO THE OTHER.
 *
 * Staging with no active accounting connector persists `chartConnector: null` — a POSITIVE STATEMENT
 * that nothing was switched on when the codes were read, so the codes are the empty-string defaults and
 * the enqueue must write nothing. r1's parser narrowed to the two known ids only, which turned that
 * `null` into an ABSENT property on the way back — and absent meant "unchartered", i.e. resolve the
 * active connector again. The consequence is the one that costs money: if the first hand-off failed and
 * a connector was switched ON before the retry, the replay resolved the NEW connector and queued the
 * stored EMPTY account codes into its books; the obligation ledger then had a real queued row to settle
 * against and `accountingRetryRequired` was cleared over a document that can never post.
 *
 * THIS DRIVES THE PERSISTED ROUND TRIP, which is the half r1's own M7 mutation was green on: its test
 * asserted the WRITE (`accountingRetrySyncs` carries the chart) and said nothing about the READ, so a
 * mutation deleting the chart from the parser left it passing.
 */
test('o3d-j625 r2: a staged `null` chart survives the persisted round trip AS `null`, not as an absence', async () => {
  const persistedSyncs = [{
    type: 'UNEARNED_REV_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    idempotencyKey: 'sales-order-refund:refund-1:unearned-reversal',
    // STAGED WITH NO ACTIVE CONNECTOR. Hence the empty account codes below: there was no chart to read.
    chartConnector: null,
    payload: {
      date: '2026-01-03',
      reference: 'Unearned reversal: SO-1',
      lines: [
        { accountCode: '', description: 'Unearned reversal: SO-1', debit: 100 },
        { accountCode: '', description: 'Unearned reversal: SO-1', credit: 100 },
      ],
    },
  }]
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'REFUNDED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: null,
      allocationBatchAmount: 20,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-2026-00001',
      externalRefundId: null,
      reason: 'Full return',
      totalForeign: 100,
      totalBase: 100,
      returnWarehouseId: null,
      accountingRetryRequired: true,
      accountingWarning: 'Previous accounting queueing failed',
      accountingRetrySyncs: persistedSyncs,
    }],
    refundLines: [{
      id: 'refund-line-1',
      refundId: 'refund-1',
      salesOrderLineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: 2,
      unitPriceForeign: 50,
      unitPriceBase: 50,
      totalForeign: 100,
      totalBase: 100,
    }],
  })
  withRecordedA2Journal(state, { status: 'SYNCED' })

  // A CONNECTOR IS SWITCHED ON BEFORE THE RETRY — which is the whole scenario. Under r1 this is where
  // the empty codes went.
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-1',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const replayed = result.success ? result.accountingSyncs : []
  assert.equal(replayed.length, 1, 'precondition: the persisted sync was read back at all')
  // THE PROPERTY MUST BE PRESENT. `assert.equal(x, null)` under node:assert/strict already rejects
  // `undefined`, but the key's PRESENCE is the fact the enqueue's required parameter turns on, and an
  // absent key is exactly what r1 produced — so it is asserted directly rather than inferred.
  assert.ok(
    'chartConnector' in replayed[0],
    'the parser dropped `chartConnector` entirely. Absent means "unchartered" to the enqueue, which '
    + 'resolves the active connector again and queues these EMPTY account codes into its books',
  )
  assert.equal(
    replayed[0].chartConnector,
    null,
    '`null` must come back as `null`: it says nothing was switched on when the codes were read, so the '
    + 'enqueue writes nothing. Any other value is a claim about a chart that was never read.',
  )
})

test('o3d-j625: an UNPINNED journal still carries a chart \u2014 the two facts are independent', async () => {
  // The pin is absent because nothing was proved; the account codes are still Xero's. Before this, that
  // combination was the one with no attribution at all.
  const state = a2StagedAllocatedState()
  state.orders[0].allocationBatchAmount = 0
  state.orders[0].allocationBatchPasses = []
  state.allocations = []

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  const reversal = result.success && result.accountingSyncs.find((sync) => sync.type === 'UNEARNED_REV_REVERSAL')
  assert.ok(reversal)
  assert.equal(reversal.connector, undefined, 'nothing pins it: no debit was proved')
  assert.equal(reversal.chartConnector, 'xero', 'but its account codes are still Xero\u2019s, and it says so')
})

test('o3d-i0o6 r3: a journal carrying NO allocation credit is left unpinned', async () => {
  // The UNEARNED_REV_REVERSAL carries both reversals and only one of them has a proof behind it.
  // An unearned-revenue-only journal was reckoned against no particular ledger, and pinning it to
  // one this proof happens to name would refuse postings the proof says nothing about.
  const state = a2StagedAllocatedState()
  state.orders[0].allocationBatchAmount = 0
  state.orders[0].allocationBatchPasses = []
  state.allocations = []

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const reversal = result.success && result.accountingSyncs.find((sync) => sync.type === 'UNEARNED_REV_REVERSAL')
  assert.ok(reversal, 'the unearned reversal is still staged')
  assert.equal(findAllocatedInventoryCredit(result), null, 'with no allocation credit in it')
  assert.equal(reversal.connector, undefined, 'so nothing pins it')
})

/**
 * o3d-i0o6 r6 — WHAT THE PIN IS, AND WHAT IT IS NOT, NOW THAT THE GROUP A1 LEDGER PROOF IS WITHDRAWN.
 *
 * Codex round 4 read the r3 pin as an assumption about the GROUP A1 half beside the allocation
 * credit: A1 defers when the order is PAID and A2 reclassifies when it is ALLOCATED, so a connector
 * switch in between would make one pin speak for two provenances and send the unearned-revenue debit
 * into books that never credited the liability. r5 answered it by establishing A1's ledger on its own
 * evidence. That is withdrawn (o3d-vr9j), because the premise does not hold:
 *
 *   `proveAllocationDebitPosting` REFUSES every pass and every journal whose connector is not the
 *   `activeConnector` it was asked about, and returns that same target as `provedOnConnector`. So the
 *   pin is the connector this refund is being staged against, or there is no pin. It can never be a
 *   historical ledger, and pinning to the ACTIVE connector routes the A1 lines to exactly the
 *   connector an unpinned enqueue would have resolved for them.
 *
 * These two tests are that claim: the A2 side of it lives in
 * `daily-batch-a2-incremental-pass-proof.test.ts` ("a `posted` verdict never names a ledger other
 * than the one it was asked about"), and this is the refund-shaped half of it.
 */
test('o3d-i0o6 r6: a journal carrying BOTH reversals is ONE journal, pinned to the ACTIVE connector, with the unearned half in full', async () => {
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })

  assert.equal(result.success, true)
  const reversals = result.success ? result.accountingSyncs.filter((sync) => sync.type === 'UNEARNED_REV_REVERSAL') : []
  assert.equal(reversals.length, 1, 'ONE journal — the two halves are not split apart')
  assert.equal(reversals[0].idempotencyKey, 'sales-order-refund:refund-1:unearned-reversal', 'under the key every existing row and retry already carries')
  assert.equal(reversals[0].connector, 'xero', 'pinned to the ledger the allocation debit was proved on, which IS the active one')

  const lines = (reversals[0].payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines
  const unearnedDebit = lines.find((line) => line.accountCode === accountingSettings.unearnedRevenueAccount && line.debit != null)
  assert.equal(unearnedDebit?.debit, 100, 'the A1 half is reversed IN FULL — the pin withholds nothing from it')
  assert.equal(findAllocatedInventoryCredit(result), 20, 'and the A2 half is in the same journal')
  assert.equal(state.orders[0].revenueDeferredDate, null, 'the A1 stamp comes off, because the liability really was taken back')
  assert.equal(
    state.refunds[0].allocationBasisUnresolved,
    null,
    'and nothing is reported as withheld: there is no A1 refusal to raise, only an A1 reversal that posted',
  )
})

test('o3d-i0o6 r6: a refund staged against the connector A2 did NOT post on stages no pin and no credit', async () => {
  // The other half of the claim, from the refund's side: there is no path that produces a pin naming
  // a ledger other than `activeAccountingConnector`. A2's journal is on Xero; the books are now
  // on another connector; the proof refuses rather than handing back a Xero pin, so the allocation credit is
  // withheld and the journal that goes out is pinned to nothing at all.
  const state = a2StagedAllocatedState()

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: OTHER_LEDGER,
  })

  assert.equal(result.success, true)
  const reversals = result.success ? result.accountingSyncs.filter((sync) => sync.type === 'UNEARNED_REV_REVERSAL') : []
  assert.equal(reversals.length, 1)
  assert.equal(reversals[0].connector, undefined, 'NOT pinned to xero — a pin is only ever the connector the proof was asked about')
  assert.equal(findAllocatedInventoryCredit(result), null, 'and the allocation credit is withheld, not moved to another ledger')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /debited Allocated Inventory on xero, but this reversal would be raised on retired-ledger/,
    'with the cross-ledger refusal named for an operator',
  )
})

// o3d-j625 r6 (review H4) — THE REFUND KINDS ARE AUTO because "Retry refund accounting" hands back the
// SAME postings the refused attempt asked for: the persisted syncs, keyed as before. Whatever queues them
// creates rows that clear the refusal (createAccountingSyncLogRow). Driven through the real retry.
test('[o3d-j625 r6 H4] Retry refund accounting raises the SAME refund postings the refused attempt asked for', async () => {
  const { accountingPostingKey } = await import('@/lib/accounting/posting-key')
  const persisted = [
    ...CREDIT_NOTE_SYNC,
    {
      type: 'COGS_REVERSAL' as const, referenceType: 'SalesOrderRefund', referenceId: 'refund-1',
      idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal', payload: { lines: [] },
    },
    {
      type: 'UNEARNED_REV_REVERSAL' as const, referenceType: 'SalesOrderRefund', referenceId: 'refund-1',
      idempotencyKey: 'sales-order-refund:refund-1:unearned-reversal', payload: { lines: [] },
    },
  ]
  const retried = await retrySalesOrderRefundAccounting(createClient(retryFenceState(0.2, persisted)), {
    refundId: 'refund-1',
    accountingSettings,
    creditNotePostingEnabled: true,
  })
  assert.equal(retried.success, true, `PRECONDITION: the retry succeeded (${retried.success === false ? retried.error : ''})`)
  const keysOf = (syncs: Array<Record<string, unknown>>) => syncs.map((sync) => JSON.stringify(accountingPostingKey(sync as never))).sort()
  const handedBack = retried.success ? retried.accountingSyncs as unknown as Array<Record<string, unknown>> : []
  for (const type of ['CREDIT_NOTE', 'COGS_REVERSAL', 'UNEARNED_REV_REVERSAL']) {
    assert.deepEqual(
      keysOf(handedBack.filter((sync) => sync.type === type)),
      keysOf(persisted.filter((sync) => sync.type === type) as unknown as Array<Record<string, unknown>>),
      `${type}: the retry raises the posting the refused attempt asked for`,
    )
  }
})

// ---------------------------------------------------------------------------------------------------
// o3d-zvec.21 — a WooCommerce refund of UNSHIPPED quantity releases demand and reservation, and does NOT
// restock; only quantity that actually shipped is ever restocked.
//
// Trunk passed the default returns warehouse for ANY quantity refund, so (a) an entirely unshipped order
// was refused with "Cannot return refunded stock before the order has shipped" and (b) an unshipped line
// on a partly shipped order THREW "no shipment line exists" out of the fallback return-row builder — in
// both cases the whole refund (credit note included) failed for want of a restock nobody asked for.
// ---------------------------------------------------------------------------------------------------

const UNSHIPPED_LINE_QTY = 5
const UNSHIPPED_UNIT_PRICE = 20

/** One 5-unit line (20 each), all 5 allocated, `shippedQty` of them already in a SHIPPED shipment. */
function unshippedRefundState(shippedQty: number, overrides: Partial<State> = {}): State {
  return baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: 'WC-9001',
      orderNumber: 'SO-1',
      status: shippedQty > 0 ? 'PARTIALLY_SHIPPED' : 'ALLOCATED',
      fxRateToBase: 1,
      totalBase: UNSHIPPED_LINE_QTY * UNSHIPPED_UNIT_PRICE,
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
    }],
    lines: [{
      id: 'line-1',
      orderId: 'order-1',
      productId: 'product-1',
      description: 'Product 1',
      qty: UNSHIPPED_LINE_QTY,
      totalBase: UNSHIPPED_LINE_QTY * UNSHIPPED_UNIT_PRICE,
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-main',
      qty: UNSHIPPED_LINE_QTY,
      costLayerSnapshot: [],
    }],
    shipments: shippedQty > 0
      ? [{
          id: 'shipment-1',
          orderId: 'order-1',
          status: 'SHIPPED',
          shipmentJournalDate: null,
          revenueRecognizedAmount: null,
          cogsBatchAmount: null,
          lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: shippedQty, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: shippedQty, unitCostBase: 10 }] }],
        }]
      : [],
    ...overrides,
  })
}

/** The refund-service client with the release-backstop outbox made OBSERVABLE (the default double is a sink). */
function outboxObservingClient(state: State) {
  const client = createClient(state) as unknown as {
    integrationOutbox: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> }
  }
  const outbox: Array<Record<string, unknown>> = []
  client.integrationOutbox.create = async ({ data }) => {
    outbox.push(data)
    return data
  }
  return { client: client as unknown as RefundServiceClient, outbox }
}

function wooRefundInput(qty: number, externalRefundId: number, extra: Record<string, unknown> = {}) {
  return {
    orderId: 'order-1',
    lines: [{
      lineId: 'line-1',
      productId: 'product-1',
      description: 'Product 1',
      qty,
      totalBase: qty * UNSHIPPED_UNIT_PRICE,
    }],
    reason: 'WooCommerce refund',
    returnWarehouseId: 'warehouse-returns',
    externalRefundId,
    creditNotePrefix: 'CN-',
    ...extra,
  }
}

const shippedUnits = (state: State) => state.shipments
  .filter((shipment) => shipment.status === 'SHIPPED')
  .reduce((sum, shipment) => sum + shipment.lines.reduce((lineSum, line) => lineSum + line.qty, 0), 0)
const stockOnHand = (state: State) => state.stockLevels.reduce((sum, level) => sum + level.quantity, 0)

test('[o3d-zvec.21 a] a Woo refund of an entirely UNSHIPPED line commits, releases demand, and restocks nothing', async () => {
  const state = unshippedRefundState(0)
  assert.equal(shippedUnits(state), 0, 'PRECONDITION: nothing has shipped')
  assert.equal(state.allocations[0].qty, 5, 'PRECONDITION: the units are allocated (a live reservation exists)')
  const { client, outbox } = outboxObservingClient(state)

  const result = await createSalesOrderRefund(client, wooRefundInput(2, 9001))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  assert.equal(state.refunds.length, 1, 'the credit note was raised')
  assert.equal(state.refunds[0].returnWarehouseId, null, 'no return warehouse is recorded: nothing came back')
  assert.equal(state.movements.length, 0, 'NO stock movement')
  assert.equal(stockOnHand(state), 0, 'NO restock')
  assert.deepEqual(result.success && result.returnedRows, [])
  assert.equal(result.success && result.releaseEligible, true, 'demand/reservation release is scheduled')
  assert.equal(outbox.filter((row) => row.operation === 'refund.reservation-release').length, 1, 'exactly one release backstop row')
  assert.equal(state.orders[0].refundStatus, 'PARTIAL')
  assert.equal(state.orders[0].status, 'ALLOCATED', 'the lifecycle status is untouched')
})

test('[o3d-zvec.21 a2] the same unshipped refund WITH accounting staging also commits and restocks nothing', async () => {
  const state = unshippedRefundState(0)
  state.orders[0].revenueDeferredDate = new Date('2026-01-01T00:00:00.000Z')
  state.orders[0].unearnedRevenueAmount = 100
  assert.equal(shippedUnits(state), 0, 'PRECONDITION: nothing has shipped')
  assert.ok(state.orders[0].revenueDeferredDate, 'PRECONDITION: the accounting staging path runs')

  const result = await createSalesOrderRefund(createClient(state), wooRefundInput(2, 9002, { accountingSettings }))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  assert.equal(state.refunds[0].returnWarehouseId, null)
  assert.equal(state.movements.length, 0)
  assert.equal(stockOnHand(state), 0)
})

test('[o3d-zvec.21 b] ship 3 of 5 then a Woo refund of ALL 5: only the 3 shipped units are restocked, the 2 unshipped are released', async () => {
  const state = unshippedRefundState(3)
  assert.equal(shippedUnits(state), 3, 'PRECONDITION: exactly 3 of 5 shipped')
  const { client, outbox } = outboxObservingClient(state)

  const result = await createSalesOrderRefund(client, wooRefundInput(5, 9003))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  const restocked = state.movements.filter((movement) => movement.referenceType === 'SalesOrderRefund')
  assert.equal(restocked.reduce((sum, movement) => sum + movement.qty, 0), 3, 'restock is capped at what shipped — never the 2 unshipped')
  assert.equal(stockOnHand(state), 3)
  assert.equal(result.success && result.releaseEligible, true, 'the unshipped remainder releases demand/reservation')
  assert.equal(outbox.filter((row) => row.operation === 'refund.reservation-release').length, 1)
  assert.equal(state.orders[0].refundStatus, 'FULL')
})

test('[o3d-zvec.21 b2] ship a DIFFERENT line, refund the wholly unshipped one: no throw, no restock, release scheduled', async () => {
  const state = unshippedRefundState(0)
  state.lines.push({
    id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 10,
  })
  state.allocations.push({
    id: 'alloc-2', orderId: 'order-1', lineId: 'line-2', productId: 'product-2', warehouseId: 'warehouse-main', qty: 1, costLayerSnapshot: [],
  })
  state.orders[0].totalBase = 110
  state.orders[0].status = 'PARTIALLY_SHIPPED'
  state.shipments.push({
    id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
    revenueRecognizedAmount: null, cogsBatchAmount: null,
    lines: [{ id: 'shipment-line-2', lineId: 'line-2', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] }],
  })
  assert.equal(
    state.shipments[0].lines.some((line) => line.lineId === 'line-1'),
    false,
    'PRECONDITION: the REFUNDED line (line-1) has no shipment line, though the order HAS a shipment — the exact "no shipment line exists" shape',
  )
  const { client, outbox } = outboxObservingClient(state)

  const result = await createSalesOrderRefund(client, wooRefundInput(5, 9004))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  assert.equal(state.movements.length, 0, 'the shipped unit of the OTHER line is not touched either')
  assert.equal(state.refunds[0].returnWarehouseId, null)
  assert.equal(outbox.filter((row) => row.operation === 'refund.reservation-release').length, 1)
})

test('[o3d-zvec.21 c] a FULL Woo refund of an entirely unshipped order is refundStatus=FULL, lifecycle untouched, nothing restocked', async () => {
  const state = unshippedRefundState(0)
  assert.equal(shippedUnits(state), 0, 'PRECONDITION: nothing has shipped')
  const { client, outbox } = outboxObservingClient(state)

  const result = await createSalesOrderRefund(client, wooRefundInput(5, 9005))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  assert.equal(state.orders[0].status, 'ALLOCATED', 'the lifecycle status is NOT moved by a full refund')
  assert.equal(state.movements.length, 0)
  assert.equal(result.success && result.newStatus, 'REFUNDED')
  assert.equal(outbox.filter((row) => row.operation === 'refund.reservation-release').length, 1, 'a full refund still releases the reservation')
})

test('[o3d-zvec.21 d] replaying the same Woo refund id releases once, restocks once, raises one credit note', async () => {
  const state = unshippedRefundState(3)
  assert.equal(shippedUnits(state), 3, 'PRECONDITION: partly shipped, so there IS something to restock and something to release')
  const { client, outbox } = outboxObservingClient(state)
  const input = wooRefundInput(5, 9006)

  const first = await createSalesOrderRefund(client, input)
  assert.equal(first.success, true)
  const afterFirst = {
    refunds: state.refunds.length,
    refundLines: state.refundLines.length,
    movements: state.movements.length,
    stock: stockOnHand(state),
    outbox: outbox.length,
  }
  assert.equal(afterFirst.outbox, 1, 'PRECONDITION: the first delivery did schedule a release')
  assert.equal(afterFirst.stock, 3, 'PRECONDITION: the first delivery did restock the shipped units')

  const second = await createSalesOrderRefund(client, input)

  assert.equal(second.success, true)
  assert.equal(second.success && second.replayed, true, 'the second delivery was recognised as a replay')
  assert.equal(state.refunds.length, afterFirst.refunds, 'no second credit note')
  assert.equal(state.refundLines.length, afterFirst.refundLines)
  assert.equal(state.movements.length, afterFirst.movements, 'no second restock')
  assert.equal(stockOnHand(state), afterFirst.stock)
  assert.equal(outbox.length, afterFirst.outbox, 'no second release')
})

test('[o3d-zvec.21 e] CONTROL: a Woo refund of a fully SHIPPED line restocks exactly as before', async () => {
  const state = unshippedRefundState(5)
  assert.equal(shippedUnits(state), 5, 'PRECONDITION: the whole line shipped')
  const { client } = outboxObservingClient(state)

  const result = await createSalesOrderRefund(client, wooRefundInput(2, 9007))

  assert.equal(result.success, true, `refund must not throw / fail (${result.success ? '' : result.error})`)
  assert.equal(state.refunds[0].returnWarehouseId, 'warehouse-returns', 'the return warehouse is still recorded for shipped stock')
  assert.equal(state.movements.length, 1)
  assert.equal(state.movements[0].qty, 2)
  assert.equal(state.movements[0].toWarehouseId, 'warehouse-returns')
  assert.equal(stockOnHand(state), 2)
})

test('[o3d-zvec.21 e2] CONTROL: an OPERATOR-recorded return of unshipped stock is still refused (explicit request, not a storefront refund)', async () => {
  const state = unshippedRefundState(0)
  assert.equal(shippedUnits(state), 0, 'PRECONDITION: nothing has shipped')
  const input = wooRefundInput(2, 9008)
  delete (input as { externalRefundId?: number }).externalRefundId

  const result = await createSalesOrderRefund(createClient(state), input)

  assert.deepEqual(result, { success: false, error: 'Cannot return refunded stock before the order has shipped' })
  assert.equal(state.refunds.length, 0)
})

test('[o3d-zvec.21 f] a refund over-stating shipped units (ship 3, refund 5) never restocks more than shipped, however often it is retried', async () => {
  const state = unshippedRefundState(3)
  assert.equal(shippedUnits(state), 3, 'PRECONDITION: 3 shipped')
  const first = await createSalesOrderRefund(createClient(state), wooRefundInput(3, 9009))
  assert.equal(first.success, true)
  assert.equal(stockOnHand(state), 1, 'PRECONDITION: the first refund cancelled the 2 unshipped units and returned 1')

  // A second, distinct refund of the remaining 2 units: both had shipped.
  const second = await createSalesOrderRefund(createClient(state), wooRefundInput(2, 9010))

  assert.equal(second.success, true, `refund must not throw / fail (${second.success ? '' : second.error})`)
  assert.equal(stockOnHand(state), 3, 'the 3 shipped units and no more: 5 refunded, 3 restocked')
  assert.equal(state.refunds[1].returnWarehouseId, 'warehouse-returns')
})

test('[o3d-zvec.21 g] the accounting RETRY of a Woo refund covering a shipped AND a wholly-unshipped line does not throw and does not restock twice', async () => {
  const state = unshippedRefundState(3)
  state.lines.push({ id: 'line-2', orderId: 'order-1', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 10 })
  state.allocations.push({
    id: 'alloc-2', orderId: 'order-1', lineId: 'line-2', productId: 'product-2', warehouseId: 'warehouse-main', qty: 1,
    costLayerSnapshot: [{ costLayerId: 'layer-2', qty: 1, unitCostBase: 4, orderAllocationId: 'alloc-2', source: 'allocation' }],
  })
  state.orders[0].totalBase = 110
  const created = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(5, 9011),
    lines: [
      // All 5 of line 1, of which 3 shipped: 2 are cancelled and 3 returned.
      { lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 5, totalBase: 100 },
      { lineId: 'line-2', productId: 'product-2', description: 'Product 2', qty: 1, totalBase: 10 },
    ],
  })
  assert.equal(created.success, true, `PRECONDITION: creation succeeded (${created.success ? '' : created.error})`)
  assert.equal(shippedUnits(state), 3, 'PRECONDITION: line-2 never shipped')
  assert.equal(state.shipments[0].lines.some((line) => line.lineId === 'line-2'), false, 'PRECONDITION: line-2 has NO shipment line')
  assert.equal(stockOnHand(state), 3, 'PRECONDITION: only the shipped line-1 units were restocked at creation')
  assert.equal(state.refunds[0].returnWarehouseId, 'warehouse-returns', 'PRECONDITION: the persisted refund carries a return warehouse, so the retry reaches the return-row builder')
  assert.equal(state.refunds[0].externalRefundId, 9011, 'PRECONDITION: it is a storefront refund')
  // Give the staging the cost basis a really-journaled order has, so the retry gets as far as the return
  // rows (the thing under test) instead of stopping on an unrelated "cannot reverse COGS" refusal.
  state.costLayers.push(
    { id: 'layer-1', productId: 'product-1', poLineId: null, receivedQty: 5, unitCostBase: 4 },
    { id: 'layer-2', productId: 'product-2', poLineId: null, receivedQty: 1, unitCostBase: 4 },
  )
  // The shipment is SHIPPED but not yet journaled (the normal state until the daily batch runs), so the
  // staging prices the refund from the ALLOCATIONS and yields no shipment-source rows: the retry must
  // therefore build its return rows from the physical shipment — the fallback builder under test.
  assert.equal(state.shipments[0].shipmentJournalDate, null, 'PRECONDITION: the shipment is not journaled')
  state.allocations[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 5, unitCostBase: 4, orderAllocationId: 'alloc-1', source: 'allocation' }]
  state.refunds[0].accountingRetryRequired = true
  state.orders[0].revenueDeferredDate = new Date('2026-01-01T00:00:00.000Z')
  state.orders[0].unearnedRevenueAmount = 110

  const retried = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: state.refunds[0].id,
    accountingSettings,
    creditNotePostingEnabled: false,
  })

  assert.equal(retried.success, true, `retry must not throw on the unshipped line (${retried.success ? '' : retried.error})`)
  assert.equal(stockOnHand(state), 3, 'the retry did not restock a second time (idempotent) and never restocked line-2')
})

test('[o3d-zvec.21 h] two lines of the SAME product: successive refunds of line A never restock line B\'s shipped unit', async () => {
  // Line A orders 2 and ships 1; line B (same product) orders 1 and ships 1. The product shipped 2 in
  // total, but only ONE of those units belongs to A.
  const state = unshippedRefundState(0)
  state.lines[0].qty = 2
  state.lines[0].totalBase = 40
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1 (B)', qty: 1, totalBase: 20 })
  state.orders[0].totalBase = 60
  state.shipments.push({
    id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
    revenueRecognizedAmount: null, cogsBatchAmount: null,
    lines: [
      { id: 'shipment-line-a', lineId: 'line-1', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
      { id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
    ],
  })
  assert.equal(shippedUnits(state), 2, 'PRECONDITION: the product shipped 2 units in total')
  assert.equal(state.shipments[0].lines.find((line) => line.lineId === 'line-1')?.qty, 1, 'PRECONDITION: only ONE of them belongs to line A')
  const refundA = (externalRefundId: number) => createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, externalRefundId),
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 }],
  })

  // A shop refund cancels the unshipped unit first, so it is the SECOND refund of A that reaches the shipped one.
  const first = await refundA(9021)
  assert.equal(first.success, true)
  assert.equal(stockOnHand(state), 0, 'PRECONDITION: the first refund cancelled A\'s unshipped unit')
  assert.equal(state.refunds[0].returnWarehouseId, null, 'and records no return warehouse')

  const second = await refundA(9022)

  assert.equal(second.success, true, `refund must not fail (${second.success ? '' : second.error})`)
  assert.equal(stockOnHand(state), 1, 'the second refund returns A\'s one shipped unit and never B\'s')
})

test('[o3d-zvec.21 i] an earlier UNLINKED return that took line B\'s unit does not exhaust line A\'s cap', async () => {
  // A and B share a product and each shipped 1. The unlinked refund names B in its description, so the
  // builder returns B's unit. A later LINKED refund of A must still get A's own unit back.
  const state = unshippedRefundState(0)
  state.lines[0].qty = 1
  state.lines[0].totalBase = 20
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1 (B)', qty: 1, totalBase: 20 })
  // One uniform tax identity, so the unlinked (itemised-by-description) refund is not quarantined as un-taxable.
  for (const line of state.lines) line.taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
  state.orders[0].totalBase = 40
  state.shipments.push({
    id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
    revenueRecognizedAmount: null, cogsBatchAmount: null,
    lines: [
      { id: 'shipment-line-a', lineId: 'line-1', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
      { id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
    ],
  })
  assert.equal(shippedUnits(state), 2, 'PRECONDITION: A and B each shipped one unit')

  const unlinked = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, 9031),
    lines: [{ productId: 'product-1', description: 'Product 1 (B)', qty: 1, totalBase: 20 }],
  })
  assert.equal(unlinked.success, true, `PRECONDITION: the unlinked refund recorded (${unlinked.success ? '' : unlinked.error})`)
  assert.equal(state.refundLines[0].salesOrderLineId ?? null, null, 'PRECONDITION: that refund line carries no sales-order-line link')
  assert.equal(stockOnHand(state), 1, 'PRECONDITION: it returned one unit (B\'s)')

  const linked = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, 9032),
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 }],
  })

  assert.equal(linked.success, true, `refund must not fail (${linked.success ? '' : linked.error})`)
  assert.equal(stockOnHand(state), 2, 'A\'s own shipped unit is still returnable')
})

test('[o3d-zvec.21 j] successive one-kit refunds of a part-shipped kit (accounting staged) restock only what shipped', async () => {
  // Kit orders 2 (1 kit = 2 of comp-1), ONE kit shipped = 2 component units. The first one-kit refund
  // returns both components through the accounting snapshot; the second refers to the UNSHIPPED kit and
  // falls back to the builder, which must see that no shipped component is left.
  const state = baseState({
    orders: [{
      id: 'order-1', externalOrderNumber: 'WC-9001', orderNumber: 'SO-1', status: 'PARTIALLY_SHIPPED',
      fxRateToBase: 1, totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'), allocationBatchAmount: 40,
    }],
    lines: [{ id: 'line-1', orderId: 'order-1', productId: 'kit-1', description: 'Kit', qty: 2, totalBase: 100 }],
    productGraph: {
      'kit-1': { type: 'KIT', productComponents: [{ componentId: 'comp-1', qty: 2, component: { sku: 'COMP-1', type: 'SIMPLE', oversellAllowed: false } }] },
    },
    allocations: [{
      id: 'alloc-1', orderId: 'order-1', lineId: 'line-1', productId: 'comp-1', warehouseId: 'warehouse-main', qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10, orderAllocationId: 'alloc-1', source: 'allocation' }],
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 50, cogsBatchAmount: 20,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', productId: 'comp-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'comp-1', poLineId: 'po-line-1', receivedQty: 4, unitCostBase: 10 }],
  })
  assert.equal(shippedUnits(state), 2, 'PRECONDITION: one kit shipped = 2 component units')
  const refundOneKit = (externalRefundId: number) => createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, externalRefundId),
    lines: [{ lineId: 'line-1', productId: 'kit-1', description: 'Kit', qty: 1, totalBase: 50 }],
    accountingSettings,
  })

  const first = await refundOneKit(9041)
  assert.equal(first.success, true, `PRECONDITION: first refund recorded (${first.success ? '' : first.error})`)
  // A shop refund cancels the unshipped kit first, so it is the SECOND refund that reaches the shipped one.
  assert.equal(stockOnHand(state), 0, 'PRECONDITION: the first refund cancelled the unshipped kit')
  // The queued accounting of the first refund completes before the second is raised (that gate is not under test).
  for (const refund of state.refunds) refund.accountingRetryRequired = false

  const second = await refundOneKit(9042)

  assert.equal(second.success, true, `refund must not fail (${second.success ? '' : second.error})`)
  assert.equal(stockOnHand(state), 2, 'the second refund returns the one shipped kit and no more')
})

test('[o3d-zvec.21 k] same product AND description, different PRICES: an unlinked refund priced for B takes B\'s stock and B\'s COGS, and the cap debits B', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1', externalOrderNumber: 'WC-9001', orderNumber: 'SO-1', status: 'SHIPPED',
      fxRateToBase: 1, totalBase: 50,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 50,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'), allocationBatchAmount: 10,
    }],
    lines: [
      { id: 'line-a', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } },
      { id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 30, taxRate: { accountingTaxType: 'OUTPUT2', reverseCharge: false } },
    ],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 50, cogsBatchAmount: 10,
      lines: [
        { id: 'shipment-line-a', lineId: 'line-a', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-a', qty: 1, unitCostBase: 4 }] },
        { id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-b', qty: 1, unitCostBase: 6 }] },
      ],
    }],
    costLayers: [
      { id: 'layer-a', productId: 'product-1', poLineId: 'po-a', receivedQty: 1, unitCostBase: 4 },
      { id: 'layer-b', productId: 'product-1', poLineId: 'po-b', receivedQty: 1, unitCostBase: 6 },
    ],
  })
  assert.equal(state.lines[0].description, state.lines[1].description, 'PRECONDITION: identical descriptions')
  assert.notEqual(state.lines[0].totalBase, state.lines[1].totalBase, 'PRECONDITION: different prices')
  const snapshotLines = (refundIndex: number) => (state.refundLines[refundIndex].costLayerSnapshot as Array<{ shipmentLineId: string }>).map((entry) => entry.shipmentLineId)

  const unlinked = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, 9051),
    lines: [{ productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 30 }],
    accountingSettings,
  })
  assert.equal(unlinked.success, true, `PRECONDITION: unlinked refund recorded (${unlinked.success ? '' : unlinked.error})`)
  assert.equal(state.refundLines[0].salesOrderLineId ?? null, null, 'PRECONDITION: the refund line has no link')
  assert.deepEqual(snapshotLines(0), ['shipment-line-b'], 'COGS: the price-matched line B is reversed')
  for (const refund of state.refunds) refund.accountingRetryRequired = false

  const linked = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, 9052),
    lines: [{ lineId: 'line-a', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 }],
    accountingSettings,
  })

  assert.equal(linked.success, true, `refund must not fail (${linked.success ? '' : linked.error})`)
  assert.deepEqual(snapshotLines(1), ['shipment-line-a'], 'COGS: the linked refund reverses A')
  assert.equal(stockOnHand(state), 2, 'STOCK: both shipped units came back, B\'s then A\'s (the cap debited B, not A)')
  assert.deepEqual(state.movements.map((movement) => movement.qty), [1, 1])
})

for (const variant of ['linked', 'unlinked'] as const) {
  test(`[o3d-zvec.21 m-${variant}] a quantity-2 refund across two shipped quantity-1 lines of one product returns BOTH units`, async () => {
    const state = unshippedRefundState(0)
    state.lines[0].qty = 1
    state.lines[0].totalBase = 20
    state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 })
    for (const line of state.lines) line.taxRate = { accountingTaxType: 'OUTPUT2', reverseCharge: false }
    state.orders[0].totalBase = 40
    state.shipments.push({
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
      revenueRecognizedAmount: null, cogsBatchAmount: null,
      lines: [
        { id: 'shipment-line-a', lineId: 'line-1', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
        { id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
      ],
    })
    assert.equal(shippedUnits(state), 2, 'PRECONDITION: two units shipped, one per line')
    assert.equal(state.lines.every((line) => line.qty === 1), true, 'PRECONDITION: each line ordered 1, so one line cannot absorb the refund alone')

    const result = await createSalesOrderRefund(createClient(state), {
      ...wooRefundInput(2, 9061),
      lines: [{
        ...(variant === 'linked' ? { lineId: 'line-1' } : {}),
        productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 40,
      }],
    })

    assert.equal(result.success, true, `refund must not fail (${result.success ? '' : result.error})`)
    assert.equal(stockOnHand(state), 2, 'both shipped units are returnable: the refund continues into the second line, as the COGS split does')
  })
}

test('[o3d-zvec.21 n] a line\'s UNSHIPPED share is consumed before the refund moves on: ordered 2 / shipped 1, then another line shipped 1', async () => {
  const state = unshippedRefundState(0)
  state.lines[0].qty = 2
  state.lines[0].totalBase = 40
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 })
  state.orders[0].totalBase = 60
  state.shipments.push({
    id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
    revenueRecognizedAmount: null, cogsBatchAmount: null,
    lines: [
      { id: 'shipment-line-a', lineId: 'line-1', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
      { id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] },
    ],
  })
  assert.equal(shippedUnits(state), 2, 'PRECONDITION: A shipped 1 of its 2, B shipped its 1')

  const result = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(2, 9062),
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 40 }],
  })

  assert.equal(result.success, true, `refund must not fail (${result.success ? '' : result.error})`)
  assert.equal(stockOnHand(state), 1, 'A\'s refund of 2 is its shipped 1 + its unshipped 1: B\'s shipped unit is not touched')
})

test('[o3d-zvec.21 o] an earlier refund that restocked NOTHING is still replayed: unshipped-then-combined refunds across two same-product lines', async () => {
  // A orders 2, ships none; B (same product) orders 1, ships 1. Refund 1 of A first: nothing shipped on
  // A, so it records NO return warehouse. A later 2-unit refund sorted to A takes A's remaining unit and
  // then B's shipped unit, as the COGS split does.
  const state = unshippedRefundState(0)
  state.lines[0].qty = 2
  state.lines[0].totalBase = 40
  state.lines.push({ id: 'line-b', orderId: 'order-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 })
  state.orders[0].totalBase = 60
  state.shipments.push({
    id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: null,
    revenueRecognizedAmount: null, cogsBatchAmount: null,
    lines: [{ id: 'shipment-line-b', lineId: 'line-b', productId: 'product-1', qty: 1, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 1, unitCostBase: 10 }] }],
  })
  assert.equal(shippedUnits(state), 1, 'PRECONDITION: only B\'s unit shipped; A shipped nothing')

  const first = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(1, 9071),
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 20 }],
  })
  assert.equal(first.success, true, `PRECONDITION: first refund recorded (${first.success ? '' : first.error})`)
  assert.equal(state.refunds[0].returnWarehouseId, null, 'PRECONDITION: the first refund restocked nothing and recorded no return warehouse')
  assert.equal(stockOnHand(state), 0)

  const second = await createSalesOrderRefund(createClient(state), {
    ...wooRefundInput(2, 9072),
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 40 }],
  })

  assert.equal(second.success, true, `refund must not fail (${second.success ? '' : second.error})`)
  assert.equal(stockOnHand(state), 1, 'A has 1 unit left, then B\'s shipped unit: exactly one unit comes back')
})


// ===========================================================================================
// o3d-3la07 (M7 / M8) - A PRIOR REVERSAL AN OPERATOR ASSERTED IS NOT RELIEF THE REFUND CAN NET.
//
// Every relief figure here is read off a journal's OWN payload lines (`proveJournalPosting`). An
// operator-typed document id settles a row (SYNCED + OPERATOR_ASSERTION + id = ASSERTED_POSTED) without
// IMS ever reading the ledger, and its payload is what was QUEUED - so it proves no AMOUNT. The refund
// therefore treats it as UNRESOLVED (the existing refusal: nothing is credited, the A2 stamp survives,
// the refund row says why) instead of netting a figure nobody read. Visible effect: a refund PARKS more
// often (under-relief) where an operator settled a reversal by hand.
// ===========================================================================================

const COMPLETE_REFUND: Parameters<typeof createSalesOrderRefund>[1] = {
  orderId: 'order-1',
  lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
  reason: 'Goodwill full refund',
  creditNotePrefix: 'CN-',
  accountingSettings,
  activeAccountingConnector: 'xero',
}

const STANDING_REVERSALS: Array<{
  standing: string
  status: string
  columns: { externalTransactionId?: string | null; settlementBasis?: string | null; abandonedBeforeRemoteCall?: boolean | null }
  resolves: boolean
  /** The Allocated Inventory credit when it resolves (default 10: A2's 20 less the 10 the reversal posted). */
  credit?: number
}> = [
  { standing: 'CONFIRMED_POSTED', status: 'SYNCED', columns: { externalTransactionId: 'JNL-R1' }, resolves: true },
  { standing: 'ASSERTED_POSTED', status: 'SYNCED', columns: { externalTransactionId: 'TYPED-R1', settlementBasis: 'OPERATOR_ASSERTION' }, resolves: false },
  { standing: 'ASSERTED_NOT_POSTED', status: 'CANCELLED', columns: { settlementBasis: 'OPERATOR_ASSERTION' }, resolves: false },
  { standing: 'PROVEN_NOT_POSTED', status: 'CANCELLED', columns: { settlementBasis: 'VERIFIED_REVERSAL' }, resolves: true, credit: 20 },
  { standing: 'UNKNOWN', status: 'SYNCED', columns: { settlementBasis: 'SOMETHING_NEW' }, resolves: false },
  { standing: 'LIVE_WORK', status: 'PENDING', columns: {}, resolves: false },
]

for (const testCase of STANDING_REVERSALS) {
  test(`[o3d-3la07 M8] ALLOCATION_REVERSAL ${testCase.standing}: the refund ${testCase.resolves ? `RESOLVES (credits the open £${testCase.credit ?? 10})` : 'is UNRESOLVED (credits nothing)'}`, async () => {
    const state = a2StagedWithOrphanReversalState()
    seedPostedAllocationReversal(state, testCase.status, testCase.columns)
    const seeded = state.accountingSyncLogs?.find((log) => log.id === 'alloc-reversal-1')
    assert.equal(seeded?.status, testCase.status, 'PRECONDITION: the reversal row is seeded in the standing under test')

    const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

    // A row that can still post is waited for, not written off with a note.
    if (testCase.standing === 'LIVE_WORK') return assertWaitsForJournal(state, result)
    assert.equal(result.success, true)
    assert.equal(findAllocatedInventoryCredit(result), testCase.resolves ? (testCase.credit ?? 10) : null, `standing ${testCase.standing}`)
    if (testCase.resolves) {
      assert.equal(state.refunds[0].allocationBasisUnresolved, null)
    } else {
      assert.match(String(state.refunds[0].allocationBasisUnresolved), /Allocated Inventory reversal journal\(s\) recorded /)
      assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives so the order stays reportable')
    }
    console.log(`M8 ALLOCATION_REVERSAL ${testCase.standing}: credit=${findAllocatedInventoryCredit(result)} unresolved=${state.refunds[0].allocationBasisUnresolved != null}`)
  })
}

// Per-attempt reversal relief: the recorded `allocationReversalAmount` counts every attempt at enqueue time, so a
// PROVEN-never-posted attempt must come off it. Connector switched away and back: the first attempt (xero, cancelled
// by a verified reversal) never posted; the second (a later, confirmed one) did.
test('[per-attempt relief] a proven-never-posted order-level reversal is NOT relief: the full refund credits the pounds it never moved, and assumes nothing', async () => {
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'CANCELLED', { settlementBasis: 'VERIFIED_REVERSAL' })

  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 20, 'the whole A2 debit is still open (a null note below also proves nothing was assumed)')
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

test('[per-attempt relief] connector switch-and-return: one never-posted attempt (£10) plus one confirmed (£10): only the confirmed one is relief', async () => {
  const state = a2StagedWithOrphanReversalState()
  state.orders[0].allocationReversalAmount = 20
  seedPostedAllocationReversal(state, 'CANCELLED', { settlementBasis: 'VERIFIED_REVERSAL' })
  const second = { ...state.accountingSyncLogs!.find((log) => log.id === 'alloc-reversal-1')!, id: 'alloc-reversal-2', status: 'SYNCED', settlementBasis: null, externalTransactionId: 'JNL-R2' }
  state.accountingSyncLogs = [...state.accountingSyncLogs!, second]

  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 10, 'A2 20 less the one reversal that actually posted (10)')
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

test('[per-attempt relief] a never-posted attempt whose amount cannot be read still leaves the refund UNRESOLVED', async () => {
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'CANCELLED', { settlementBasis: 'VERIFIED_REVERSAL' })
  const row = state.accountingSyncLogs!.find((log) => log.id === 'alloc-reversal-1')!
  row.payload = null

  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /Allocated Inventory reversal journal\(s\) recorded /)
})

test('[per-attempt relief] the real production shape (CANCELLED, abandonedBeforeRemoteCall) is never-posted too: the refund credits the open £20', async () => {
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'CANCELLED', { abandonedBeforeRemoteCall: true })

  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), 20)
  assert.equal(state.refunds[0].allocationBasisUnresolved, null)
})

test('[per-attempt relief] a never-posted attempt journaled on a RE-MAPPED Allocated Inventory account stays UNRESOLVED (never read as 0 and assumed)', async () => {
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'CANCELLED', { settlementBasis: 'VERIFIED_REVERSAL' })
  const row = state.accountingSyncLogs!.find((log) => log.id === 'alloc-reversal-1')!
  row.payload = { lines: [
    { accountCode: accountingSettings.inventoryAccount, debit: 10 },
    { accountCode: 'OLD-ALLOCATED-ACCOUNT', credit: 10 },
  ] }

  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })

  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.match(String(state.refunds[0].allocationBasisUnresolved), /Allocated Inventory reversal journal\(s\) recorded /)
})

test('[o3d-3la07 M8] ISOLATING ARM: the asserted reversal has perfectly LEGIBLE lines and is still unresolved (legibility is not standing); the SAME lines confirmed resolve', async () => {
  const asserted = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(asserted, 'SYNCED', { externalTransactionId: 'TYPED-R1', settlementBasis: 'OPERATOR_ASSERTION' })
  const confirmed = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(confirmed, 'SYNCED', { externalTransactionId: 'JNL-R1' })

  const assertedResult = await createSalesOrderRefund(createClient(asserted), { ...COMPLETE_REFUND })
  const confirmedResult = await createSalesOrderRefund(createClient(confirmed), { ...COMPLETE_REFUND })

  const lines = (asserted.accountingSyncLogs?.find((log) => log.id === 'alloc-reversal-1')?.payload as { lines: unknown[] }).lines
  assert.equal(lines.length, 2, 'PRECONDITION: the asserted row carries legible journal lines')
  assert.deepEqual(lines, (confirmed.accountingSyncLogs?.find((log) => log.id === 'alloc-reversal-1')?.payload as { lines: unknown[] }).lines, 'identical lines on both rows')
  assert.equal(findAllocatedInventoryCredit(assertedResult), null)
  assert.match(String(asserted.refunds[0].allocationBasisUnresolved), /SYNCED on an operator's assertion/)
  assert.match(String(asserted.refunds[0].allocationBasisUnresolved), /not a connector-confirmed posting/)
  assert.equal(findAllocatedInventoryCredit(confirmedResult), 10)
  console.log('M8 isolating arm: identical legible lines; asserted -> unresolved, confirmed -> credit 10')
})

test('[o3d-3la07 M8] a PRIOR REFUND reversal journal an operator asserted is UNRESOLVED, not netted (the same journal confirmed nets £10)', async () => {
  const run = async (columns: { externalTransactionId?: string | null; settlementBasis?: string | null }) => {
    const state = a2StagedFourUnitState()
    seedPriorAllocationRefund(state)
    state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
      connector: 'xero',
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-prior',
      status: 'SYNCED',
      ...columns,
      payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
    }]
    const result = await createSalesOrderRefund(createClient(state), {
      ...COMPLETE_REFUND,
      lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 75, lineKind: 'sale' }],
    })
    return { state, result }
  }
  const confirmed = await run({ externalTransactionId: 'JNL-P1' })
  assert.equal(findAllocatedInventoryCredit(confirmed.result), 30, 'PRECONDITION: the confirmed journal is netted')
  const asserted = await run({ externalTransactionId: 'TYPED-P1', settlementBasis: 'OPERATOR_ASSERTION' })
  assert.equal(findAllocatedInventoryCredit(asserted.result), null, 'nothing is credited against an unproved relief')
  assert.match(String(asserted.state.refunds.find((refund) => refund.id !== 'refund-prior')?.allocationBasisUnresolved), /prior refund refund-prior claimed allocated units and its reversal journal is SYNCED on an operator's assertion/)
  console.log('M8 prior-refund journal: confirmed -> 30, asserted -> unresolved')
})

test('[o3d-3la07 M7] an ORDER-LEVEL UNEARNED_REV_REVERSAL an operator asserted is UNRESOLVED, not counted as relief (confirmed counts)', async () => {
  const run = async (columns: { externalTransactionId?: string | null; settlementBasis?: string | null }, status = 'SYNCED') => {
    const state = a2StagedFourUnitState()
    state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
      connector: 'xero',
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      status,
      ...columns,
      payload: { lines: [{ accountCode: '1210', credit: 10 }] },
    }]
    const result = await createSalesOrderRefund(createClient(state), {
      ...COMPLETE_REFUND,
      lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    })
    return { state, result }
  }
  const confirmed = await run({ externalTransactionId: 'JNL-O1' })
  assert.equal(findAllocatedInventoryCredit(confirmed.result), 30, 'PRECONDITION: the confirmed order-level reversal is counted as £10 relief')
  const pending = await run({}, 'PENDING')
  assert.equal(findAllocatedInventoryCredit(pending.result), 30, 'a queued reversal keeps counting, exactly as it always has')
  const asserted = await run({ externalTransactionId: 'TYPED-O1', settlementBasis: 'OPERATOR_ASSERTION' })
  assert.equal(findAllocatedInventoryCredit(asserted.result), null, 'an asserted figure is not netted: the balance is unresolved')
  assert.match(String(asserted.state.refunds[0].allocationBasisUnresolved), /order-level Allocated Inventory reversal journal was settled as posted by an OPERATOR/)
  console.log('M7 order-level: confirmed -> 30, pending -> 30, asserted -> unresolved')
})

test('[owner decision C] a refund whose unearned reversal rests on an operator-asserted journal PARKS it: nothing reversed, nothing double-reversed, no-asserted-rows unchanged, confirmed released into the arithmetic', async () => {
  const run = async (columns: { externalTransactionId?: string | null; settlementBasis?: string | null }, confirmed = false) => {
    const state = a2StagedFourUnitState()
    state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
      id: 'rev-prior',
      connector: 'xero',
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      status: 'SYNCED',
      ...columns,
      // Debits the UNEARNED REVENUE account (2100): £30 already reversed out of the deferral.
      payload: { lines: [{ accountCode: '2100', debit: 30 }] },
    }]
    if (confirmed) state.journalConfirmations = ['rev-prior']
    const result = await createSalesOrderRefund(createClient(state), {
      ...COMPLETE_REFUND,
      lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    })
    const unearned = result.success
      ? (result.accountingSyncs.find((sync) => sync.type === 'UNEARNED_REV_REVERSAL')?.payload as { lines?: Array<{ accountCode?: string; debit?: number }> } | undefined)
        ?.lines?.find((line) => line.accountCode === '2100')?.debit ?? null
      : null
    return { state, unearned }
  }
  const actionsOf = (state: State, action: string) => (state.activityLogs as Array<{ action?: string; level?: string }>).filter((entry) => entry.action === action)
  const parkAction = 'refund_unearned_reversal_parked_operator_asserted'

  // No asserted rows: unchanged.
  const connectorRow = await run({ externalTransactionId: 'JNL-U1' })
  assert.equal(connectorRow.unearned, 70, 'PRECONDITION: £100 deferred less £30 already reversed')
  assert.equal(connectorRow.state.refunds[0].unearnedReversalParkedAmount ?? null, null, 'nothing parked')
  assert.equal(actionsOf(connectorRow.state, parkAction).length, 0)

  // Asserted and unconfirmed: PARKED.
  const asserted = await run({ externalTransactionId: 'TYPED-U1', settlementBasis: 'OPERATOR_ASSERTION' })
  assert.equal(asserted.unearned, null, 'the unearned reversal is NOT staged (no UNEARNED_REV_REVERSAL debit to 2100)')
  assert.equal(asserted.state.refunds[0].unearnedReversalParkedAmount, 70, 'what it would have reversed is parked on the refund')
  assert.equal(asserted.state.refunds[0].unearnedReversedAmount, 0, 'the durable reversed figure is 0 while parked')
  const parks = actionsOf(asserted.state, parkAction)
  assert.equal(parks.length, 1, 'the refund says so, once')
  assert.equal(parks[0].level, 'WARNING')

  // Asserted and CONFIRMED: not held, the arithmetic is the connector row's.
  const confirmed = await run({ externalTransactionId: 'TYPED-U1', settlementBasis: 'OPERATOR_ASSERTION' }, true)
  assert.equal(confirmed.unearned, 70)
  assert.equal(confirmed.state.refunds[0].unearnedReversalParkedAmount ?? null, null)
  assert.equal(actionsOf(confirmed.state, parkAction).length, 0, 'a confirmed row never parks')
  console.log(`owner decision C: connector=${connectorRow.unearned} asserted=${asserted.unearned} (parked ${asserted.state.refunds[0].unearnedReversalParkedAmount}) confirmed=${confirmed.unearned}`)
})

// ===========================================================================================
// o3d-3la07 (Codex round 1, HIGH) - A REFUND WITHHELD ON AN OPERATOR-ASSERTED JOURNAL MUST BE LOUD AND ACCURATE.
//
// There is no supported action yet that records confirmed amount evidence for an asserted journal, and on a FULL
// refund there is no "next refund". So the withheld reversal is (a) listed by the standing critical invariant
// `sales_order_refund_allocation_basis_unresolved` (its note is the refund's allocationBasisUnresolved, which
// now carries the exact manual steps), and (b) announced AT THE MOMENT IT IS WITHHELD by a WARNING ActivityLog
// row naming the refund and order. Only an ASSERTED journal gets the remedy text and the row; every other
// unresolved standing keeps its own wording (the table below pins both directions).
// ===========================================================================================

function assertedWithheldLogs(state: State): Array<{ action?: string; level?: string; entityId?: string }> {
  return (state.activityLogs as Array<{ action?: string; level?: string; entityId?: string }>)
    .filter((entry) => entry.action === 'refund_allocation_reversal_withheld_asserted_journal')
}

for (const testCase of STANDING_REVERSALS) {
  const asserted = testCase.standing === 'ASSERTED_POSTED'
  test(`[o3d-3la07 HIGH] ALLOCATION_REVERSAL ${testCase.standing}: ${asserted ? 'withheld LOUDLY with the manual steps and one WARNING row' : testCase.resolves ? 'resolves, nothing to announce' : 'unresolved in its own words, NO asserted-journal remedy or row'}`, async () => {
    const state = a2StagedWithOrphanReversalState()
    seedPostedAllocationReversal(state, testCase.status, testCase.columns)
    assert.equal(state.accountingSyncLogs?.find((log) => log.id === 'alloc-reversal-1')?.status, testCase.status, 'PRECONDITION: seeded standing')

    const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })
    assert.equal(result.success, true)

    const note = String(state.refunds[0].allocationBasisUnresolved ?? '')
    assert.equal(note.includes('WHAT TO DO:'), asserted, `remedy text iff asserted (${testCase.standing})`)
    assert.equal(assertedWithheldLogs(state).length, asserted ? 1 : 0, `loud row iff asserted (${testCase.standing})`)
    if (asserted) {
      assert.match(note, /DR Inventory \/ CR Allocated Inventory/)
      assert.match(note, /Confirm in ledger/)
      assert.doesNotMatch(note, /next refund resolves/i)
      const [row] = assertedWithheldLogs(state)
      assert.equal(row.level, 'WARNING')
      assert.equal(row.entityId, 'order-1')
      assert.notEqual(state.orders[0].inventoryAllocatedDate, null, 'the A2 stamp survives, so the standing finding keeps listing it')
    }
    console.log(`HIGH ALLOCATION_REVERSAL ${testCase.standing}: remedy=${note.includes('WHAT TO DO:')} loudRows=${assertedWithheldLogs(state).length}`)
  })
}

test('[o3d-3la07 HIGH] an OPERATOR-ASSERTED A2 BATCH JOURNAL on a FULL refund is withheld loudly (the stranded case); the confirmed journal is not', async () => {
  const run = async (columns: { settlementBasis: string | null; externalTransactionId: string | null }) => {
    const state = a2StagedAllocatedState()
    const a2 = state.accountingSyncLogs?.find((log) => log.type === 'DAILY_BATCH_INVENTORY_ALLOC')
    assert.ok(a2, 'PRECONDITION: the fixture seeds an A2 batch journal')
    Object.assign(a2, columns)
    const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })
    assert.equal(result.success, true)
    return { state, result }
  }
  const confirmed = await run({ settlementBasis: null, externalTransactionId: 'JNL-A2' })
  assert.equal(findAllocatedInventoryCredit(confirmed.result), 20, 'PRECONDITION: confirmed journal reverses the whole £20')
  assert.equal(assertedWithheldLogs(confirmed.state).length, 0)

  const asserted = await run({ settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-A2' })
  assert.equal(asserted.state.orders[0].refundStatus, 'FULL', 'a FULL refund: there is no next refund')
  assert.equal(findAllocatedInventoryCredit(asserted.result), null, 'nothing is credited')
  assert.notEqual(asserted.state.orders[0].inventoryAllocatedDate, null)
  const note = String(asserted.state.refunds[0].allocationBasisUnresolved)
  assert.match(note, /OPERATOR typing in a document id/)
  assert.match(note, /WHAT TO DO: open the journal in Xero, then on the Sync page use "Confirm in ledger"/)
  assert.doesNotMatch(note, /no screen yet|does not resolve it/, 'the remedy is a real action now, and says so')
  assert.match(note, /Do NOT credit it by hand as well/, 'a full refund is released by IMS itself once confirmed')
  assert.match(note, /Recorded A2 debit £20\.00/, 'and it names the recorded figure')
  assert.equal(assertedWithheldLogs(asserted.state).length, 1)

  // After the audited "verified in ledger" action the same journal reads as a ledger fact (OPERATOR_CONFIRMED + id, SYNCED): the refund is no longer withheld.
  const confirmedByOperator = await run({ settlementBasis: 'OPERATOR_CONFIRMED', externalTransactionId: 'TYPED-A2' })
  assert.equal(findAllocatedInventoryCredit(confirmedByOperator.result), 20, 'a journal checked in the ledger on the record is proved: the whole £20 is credited')
  assert.equal(assertedWithheldLogs(confirmedByOperator.state).length, 0, 'and nothing is withheld')
  // ...but only the exact shape the one writer produces: the same basis on a row that is not SYNCED proves nothing.
  const unconfirmedShape = await run({ settlementBasis: 'OPERATOR_CONFIRMED', externalTransactionId: null })
  assert.equal(findAllocatedInventoryCredit(unconfirmedShape.result), null, 'OPERATOR_CONFIRMED with no document is not a shape IMS writes: nothing is credited')
  console.log('HIGH A2 journal: confirmed credit 20, no row; asserted FULL refund -> note with steps + 1 WARNING row')
})


// Codex round 3 (HIGH): a PARTIAL refund withheld on an asserted A2 journal prescribes the LESSER of what its lines value
// and the open balance (recorded debit less relief), by the same expressions the posting path caps with.
async function partialAssertedRun(opts: { a2Amount?: number; lineQty: number; refundTotal: number }) {
  const state = a2StagedFourUnitState()
  if (opts.a2Amount !== undefined) state.orders[0].allocationBatchAmount = opts.a2Amount
  const a2 = state.accountingSyncLogs?.find((log) => log.type === 'DAILY_BATCH_INVENTORY_ALLOC')
  assert.ok(a2, 'PRECONDITION: the fixture seeds an A2 batch journal')
  Object.assign(a2, { settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-A2' })
  const result = await createSalesOrderRefund(createClient(state), {
    ...COMPLETE_REFUND,
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: opts.lineQty, totalBase: opts.refundTotal }],
  })
  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL', 'PRECONDITION: a PARTIAL refund')
  return { state, note: String(state.refunds[0].allocationBasisUnresolved) }
}

test('[Codex r3 HIGH] NON-binding: a partial refund of 1 unit (£10) against a £40 open balance prescribes £10.00', async () => {
  const { note, state } = await partialAssertedRun({ lineQty: 1, refundTotal: 25 })
  assert.match(note, /Refunded units value £10\.00; open A2 balance £40\.00 \(recorded debit £40\.00 less relief already credited £0\.00\); credit the LESSER: DR Inventory \/ CR Allocated Inventory £10\.00/)
  assert.match(note, /Do NOT credit more than the open balance/)
  assert.match(note, /deduct it/)
  assert.equal(assertedWithheldLogs(state).length, 1)
  console.log('r3 non-binding: credit 10.00 of open 40.00')
})

test('[Codex r3 HIGH] BINDING cap: lines value £40 but the A2 debit was only £24 -> prescribes £24.00, never £40.00', async () => {
  const { note } = await partialAssertedRun({ a2Amount: 24, lineQty: 4, refundTotal: 25 })
  assert.match(note, /Refunded units value £40\.00; open A2 balance £24\.00 \(recorded debit £24\.00 less relief already credited £0\.00\); credit the LESSER: DR Inventory \/ CR Allocated Inventory £24\.00/)
  assert.doesNotMatch(note, /CR Allocated Inventory £40/, 'never the uncapped figure')
  console.log('r3 binding: lines 40, A2 24 -> credit 24.00')
})

test('[Codex r3 HIGH] relief already credited reduces the open balance the text states (partial with prior relief)', async () => {
  const state = a2StagedFourUnitState()
  seedPriorAllocationRefund(state)
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    connector: 'xero', type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-prior', status: 'SYNCED',
    payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
  }]
  const a2 = state.accountingSyncLogs.find((log) => log.type === 'DAILY_BATCH_INVENTORY_ALLOC')
  Object.assign(a2 as object, { settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-A2' })
  const result = await createSalesOrderRefund(createClient(state), {
    ...COMPLETE_REFUND,
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 25 }],
  })
  assert.equal(result.success, true)
  const note = String(state.refunds.find((refund) => refund.id !== 'refund-prior')?.allocationBasisUnresolved)
  assert.match(note, /open A2 balance £30\.00 \(recorded debit £40\.00 less relief already credited £10\.00\)/)
  assert.match(note, /credit the LESSER: DR Inventory \/ CR Allocated Inventory £10\.00/)
})

test('[Codex r3 HIGH] NO FIGURE: a relief that is itself unresolved (asserted reversal) -> the partial remedy prescribes no figure', async () => {
  // Four units pinned and debited, one refunded: three still ship and need only three pins, so relief IS due on this one.
  const state = a2StagedFourUnitState()
  state.orders[0].allocationReversalAmount = 10
  seedPostedAllocationReversal(state, 'SYNCED', { externalTransactionId: 'TYPED-R1', settlementBasis: 'OPERATOR_ASSERTION' })
  const result = await createSalesOrderRefund(createClient(state), {
    ...COMPLETE_REFUND,
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 25 }],
  })
  assert.equal(result.success, true)
  assert.notEqual(state.orders[0].refundStatus, 'FULL', 'PRECONDITION: partial')
  const note = String(state.refunds[0].allocationBasisUnresolved)
  assert.match(note, /could not establish the figure for this refund, so none is given/)
  assert.doesNotMatch(note, /credit the LESSER: DR/)
  assert.equal(assertedWithheldLogs(state).length, 1)
  console.log('r3 no figure: relief unresolved -> no figure prescribed')
})

test('a partial refund that leaves the only pinned unit still to send owes no Allocated relief, so nothing is withheld', async () => {
  // Two ordered, one already taken off the allocation: the refunded unit is the one with no pin, and the pinned one ships.
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'SYNCED', { externalTransactionId: 'TYPED-R1', settlementBasis: 'OPERATOR_ASSERTION' })
  const result = await createSalesOrderRefund(createClient(state), {
    ...COMPLETE_REFUND,
    externalRefundId: 4711,
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 25 }],
  })
  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null)
  assert.equal(state.refunds[0].allocationBasisUnresolved ?? null, null)
  assert.equal(assertedWithheldLogs(state).length, 0)
})

test('[Codex r3 HIGH] FULL refund states the open balance with its figures (recorded debit less relief already credited)', async () => {
  const state = a2StagedWithOrphanReversalState()
  seedPostedAllocationReversal(state, 'SYNCED', { externalTransactionId: 'JNL-R1' })
  const a2 = state.accountingSyncLogs?.find((log) => log.type === 'DAILY_BATCH_INVENTORY_ALLOC')
  Object.assign(a2 as object, { settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-A2' })
  const result = await createSalesOrderRefund(createClient(state), { ...COMPLETE_REFUND })
  assert.equal(result.success, true)
  assert.equal(state.orders[0].refundStatus, 'FULL')
  const note = String(state.refunds[0].allocationBasisUnresolved)
  assert.match(note, /CR Allocated Inventory, the open A2 balance £10\.00 \(recorded debit £20\.00 less relief already credited £10\.00\); capped at the open balance and raised once/)
  console.log('r3 full: open 10.00 = debit 20.00 less relief 10.00')
})

/* --------------------------------------------------------------------------------------------
 * o3d-fj4m - A PRIOR REFUND THAT STILL OWES ITS ACCOUNTING HAS NO "JOURNAL RETENTION DELETED".
 *
 * `allocatedReliefAmount` is written at STAGING, before any enqueue. The reader of a later refund treats
 * "recorded relief, no journal on record" as retention having deleted a terminal row, and counts it. For a
 * prior refund whose `accountingRetryRequired` is still set that reading is wrong: the journal was never
 * queued (or its queue never answered), and counting the amount credits Allocated Inventory against relief
 * that was never raised. The refund is refused (the order's open balance is unresolved) until that refund's
 * accounting is retried.
 *
 * Reached through the RETRY of the current refund: a NEW refund is blocked while a prior one owes its
 * accounting (scjz.22), so these drive the re-stage a retry performs. Every case asserts and prints its
 * precondition; the three isolate the flag from the journal.
 * ------------------------------------------------------------------------------------------ */

function priorRefundOwingState(options: { priorFlag: boolean; priorRow?: 'synced'; rows?: Array<Record<string, unknown>> }): State {
  const state = a2StagedFourUnitState()
  seedPriorAllocationRefund(state)
  const prior = state.refunds.find((refund) => refund.id === 'refund-prior')!
  prior.allocatedReliefAmount = 10
  prior.accountingRetryRequired = options.priorFlag
  if (options.priorRow === 'synced') {
    state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
      connector: 'xero',
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-prior',
      status: 'SYNCED',
      payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
    }]
  }
  for (const extra of options.rows ?? []) {
    state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
      connector: 'xero',
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-prior',
      payload: { lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '1210', credit: 10 }] },
      ...extra,
    } as never]
  }
  // THE CURRENT refund: a full monetary refund whose staging is being re-derived by a retry.
  state.orders[0].refundStatus = 'FULL'
  state.refunds.push({
    id: 'refund-2',
    orderId: 'order-1',
    creditNoteNumber: 'CN-000002',
    externalRefundId: null,
    reason: 'Goodwill full refund',
    totalForeign: 75,
    totalBase: 75,
    returnWarehouseId: null,
    totalsBasis: 'NET',
    accountingRetryRequired: true,
    accountingRetrySyncs: null,
    reversalStagingState: REVERSAL_STAGING_NOT_STAGED,
  })
  state.refundLines.push({
    id: 'refund-2-line-1',
    refundId: 'refund-2',
    salesOrderLineId: null,
    productId: null,
    description: 'Monetary refund',
    qty: 0,
    unitPriceForeign: 0,
    unitPriceBase: 0,
    totalForeign: 75,
    totalBase: 75,
  })
  return state
}

async function retryRefund2(state: State) {
  const result = await retrySalesOrderRefundAccounting(createClient(state), {
    refundId: 'refund-2',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })
  if (!result.success && result.waiting) return { credit: null, note: '', waiting: true }
  assert.equal(result.success, true, 'PRECONDITION: the retry re-staged the current refund')
  const sync = result.success ? result.accountingSyncs.find((entry) => entry.type === 'UNEARNED_REV_REVERSAL') : undefined
  const lines = (sync?.payload as { lines?: Array<{ accountCode?: string; credit?: number }> } | undefined)?.lines ?? []
  const credit = lines.find((line) => line.accountCode === accountingSettings.allocatedInventoryAccount && line.credit != null)?.credit ?? null
  return { credit, note: String(state.refunds.find((refund) => refund.id === 'refund-2')!.allocationBasisUnresolved ?? ''), waiting: false }
}

test('[o3d-fj4m] a prior refund that STILL OWES its accounting, with no journal on record, is REFUSED as relief - not counted as retention', async () => {
  const state = priorRefundOwingState({ priorFlag: true })
  const prior = state.refunds.find((refund) => refund.id === 'refund-prior')!
  assert.equal(prior.accountingRetryRequired, true)
  assert.equal(state.accountingSyncLogs?.some((row) => row.referenceId === 'refund-prior'), false, 'PRECONDITION: no journal row exists for the prior refund')
  const { credit, note } = await retryRefund2(state)
  console.log(`o3d-fj4m reader (flagged, no row): credit=${credit} note=${note.slice(0, 120)}`)
  assert.equal(credit, null, 'nothing is credited against an open balance that cannot be established')
  assert.match(note, /prior refund refund-prior recorded £10\.00 of Allocated Inventory relief and STILL OWES its accounting/)
  assert.doesNotMatch(note, /no longer on record \(retention\)/, 'it is not read as retention')
})

test('[o3d-fj4m] (control) the SAME prior refund with the flag CLEARED is still counted from its record, with the retention note', async () => {
  const state = priorRefundOwingState({ priorFlag: false })
  assert.equal(state.refunds.find((refund) => refund.id === 'refund-prior')!.accountingRetryRequired, false)
  const { credit, note } = await retryRefund2(state)
  console.log(`o3d-fj4m reader (cleared, no row): credit=${credit}`)
  assert.equal(credit, 30, '£40 posted less the £10 the earlier refund RECORDED it credited (the o3d-o97 r3 reading is unchanged)')
  assert.match(note, /counted from its own record because its reversal journal is no longer on record \(retention\)/)
})

test('[o3d-fj4m] (isolating) a flagged prior refund WITH its journal on record is resolved against the journal, not refused', async () => {
  const state = priorRefundOwingState({ priorFlag: true, priorRow: 'synced' })
  const { credit, note } = await retryRefund2(state)
  console.log(`o3d-fj4m reader (flagged, SYNCED row): credit=${credit}`)
  assert.equal(credit, 30, 'the journal exists and is legible: £40 less its own £10')
  assert.doesNotMatch(note, /STILL OWES/, 'the flag does not override a journal that stands')
})

/* --------------------------------------------------------------------------------------------
 * o3d-fj4m (Codex round 3 on #733) - MIXED STANDINGS: THE AMOUNT READER AND THE DISCHARGE AGREE.
 *
 * A reversal posting can have several attempts. Attempts PROVEN never to have reached the ledger are not part
 * of what posted (the shared predicate `rowsThatMayHaveReachedLedger`); the amount is proved from the rest,
 * and every non-CONFIRMED attempt among the rest still makes it unproved (asserted / unknown / live: never
 * loosened). Each arm asserts the standings of its fixture rows and prints the case.
 * ------------------------------------------------------------------------------------------ */

const NOT_POSTED = { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: null }
const CONFIRMED = { status: 'SYNCED', externalTransactionId: 'JNL-1', abandonedBeforeRemoteCall: null, settlementBasis: null }
const ASSERTED = { status: 'SYNCED', externalTransactionId: 'TYPED-1', abandonedBeforeRemoteCall: null, settlementBasis: 'OPERATOR_ASSERTION' }
const UNKNOWN_FAILED = { status: 'FAILED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null }
const LIVE = { status: 'PENDING', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null }

const MIXED_ARMS: Array<{ name: string; rows: Array<Record<string, unknown>>; standings: string[]; credit: number | null }> = [
  { name: 'PROVEN_NOT_POSTED only', rows: [NOT_POSTED], standings: ['PROVEN_NOT_POSTED'], credit: 40 },
  { name: 'CONFIRMED_POSTED only', rows: [CONFIRMED], standings: ['CONFIRMED_POSTED'], credit: 30 },
  { name: 'PROVEN_NOT_POSTED + CONFIRMED_POSTED', rows: [NOT_POSTED, CONFIRMED], standings: ['PROVEN_NOT_POSTED', 'CONFIRMED_POSTED'], credit: 30 },
  { name: 'CONFIRMED_POSTED + ASSERTED_POSTED', rows: [CONFIRMED, ASSERTED], standings: ['CONFIRMED_POSTED', 'ASSERTED_POSTED'], credit: null },
  { name: 'CONFIRMED_POSTED + UNKNOWN', rows: [CONFIRMED, UNKNOWN_FAILED], standings: ['CONFIRMED_POSTED', 'UNKNOWN'], credit: null },
  { name: 'CONFIRMED_POSTED + LIVE_WORK', rows: [CONFIRMED, LIVE], standings: ['CONFIRMED_POSTED', 'LIVE_WORK'], credit: null },
  { name: 'PROVEN_NOT_POSTED + LIVE_WORK', rows: [NOT_POSTED, LIVE], standings: ['PROVEN_NOT_POSTED', 'LIVE_WORK'], credit: null },
]
for (const arm of MIXED_ARMS) {
  test(`[o3d-fj4m mixed] refund #2 with a prior reversal set of ${arm.name} ${arm.credit === null ? 'is withheld (unproved)' : `credits £${arm.credit}`}`, async () => {
    const { ledgerStanding } = await import('@/lib/domain/accounting/ledger-standing')
    assert.deepEqual(arm.rows.map((row) => ledgerStanding(row as never)), arm.standings, 'PRECONDITION: the fixture rows have the standings the arm names')
    const state = priorRefundOwingState({ priorFlag: false, rows: arm.rows })
    const { credit, waiting } = await retryRefund2(state)
    // Every attempt that is unproved can still post: the retry waits. An assertion never settles, so that one finishes with its note.
    assert.equal(waiting, arm.standings.includes('LIVE_WORK') || arm.standings.includes('UNKNOWN'))
    console.log(`o3d-fj4m mixed ${arm.name}: credit=${credit}`)
    assert.equal(credit, arm.credit)
  })
}

test('[shadow] a prior refund whose reversal journal was a SHADOW is not counted from the record once retention has deleted the row: the durable shadow record keeps it unresolved', async () => {
  const shadow = { destination: 'xero', operation: 'inventory.journals', subject_type: 'SalesOrderRefund', subject_id: 'refund-prior' }
  const expired = priorRefundOwingState({ priorFlag: false })
  expired.shadowRecords = [shadow]
  const held = await retryRefund2(expired)
  console.log(`shadow reader (row expired, record present): credit=${held.credit} note=${held.note.slice(0, 140)}`)
  assert.equal(held.credit, null, 'nothing is credited against an open balance that cannot be established')
  assert.match(held.note, /reversal journal IMS recorded as a SHADOW instead of sending/)
  assert.doesNotMatch(held.note, /counted from its own record/)
  // CONTROL: the same expired row with NO shadow record is still the ordinary retention reading, and another refund's record does not apply.
  for (const records of [[], [{ ...shadow, subject_id: 'refund-other' }], [{ ...shadow, destination: 'woocommerce' }]]) {
    const state = priorRefundOwingState({ priorFlag: false })
    state.shadowRecords = records
    const control = await retryRefund2(state)
    assert.equal(control.credit, 30, 'CONTROL: counted from its own record, as before')
    assert.match(control.note, /counted from its own record because its reversal journal is no longer on record \(retention\)/)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Refund in transit (slice 1): a refund of shipped goods that have not come back is a DOCUMENT, not stock.
//
// What these pin, each with a mutation that turns it red (see the table in help-docs/refund-in-transit.md):
//   * OFF (the default) is the legacy behaviour byte for byte: restock at refund, COGS reversal debits Inventory.
//   * ON creates one expectation per refund and NO movement / stock level / cost layer, and the COGS reversal debits
//     Stock in Transit with a marker that drives the matching transit sub-ledger row.
//   * The mode is decided once and read back from the refund, never from the live setting.
// ---------------------------------------------------------------------------------------------------------------
const IN_TRANSIT_SETTING = 'refund_returns_in_transit_enabled'
const transitSettings: AccountingSettings = { ...accountingSettings, transitAccount: '1250' }

function shippedStateForTransit(overrides: Partial<State> = {}): State {
  return baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 20,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
    ...overrides,
  })
}

async function refundOneUnit(state: State, settings: AccountingSettings = transitSettings) {
  return createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings: settings,
  })
}

function cogsReversalLines(result: Awaited<ReturnType<typeof createSalesOrderRefund>>) {
  const sync = findCogsReversalSync(result)
  const payload = sync.payload as { _returnInTransit?: boolean; lines: Array<{ accountCode: string; debit?: number; credit?: number }> }
  return { payload, debit: payload.lines.find((line) => line.debit != null), credit: payload.lines.find((line) => line.credit != null) }
}

test('[in transit] OFF is the legacy path: restocked at refund, COGS reversal debits Inventory, no document', async () => {
  const state = shippedStateForTransit()
  const result = await refundOneUnit(state)
  assert.equal(result.success, true)
  assert.equal(state.refunds[0].returnInTransit, false, 'the refund records that it was NOT routed in transit')
  assert.equal(state.movements.length, 1, 'restocked at refund time')
  assert.equal(state.stockLevels[0].quantity, 1)
  assert.equal(result.success && result.returnedRows.length, 1)
  const { payload, debit } = cogsReversalLines(result)
  assert.equal(debit?.accountCode, '1200', 'Inventory')
  assert.equal(payload._returnInTransit, undefined, 'no marker on a legacy payload')
  assert.equal(state.returnExpectations, undefined)
})

for (const value of ['True', 'TRUE', '1', 'yes', '', ' true']) {
  test(`[in transit] the switch reads exactly 'true': ${JSON.stringify(value)} is OFF`, async () => {
    const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: value } })
    const result = await refundOneUnit(state)
    assert.equal(result.success, true)
    assert.equal(state.refunds[0].returnInTransit, false)
    assert.equal(state.movements.length, 1)
    assert.equal(state.returnExpectations, undefined)
  })
}

test('[in transit] ON: one document, NO movement / stock level / cost layer, COGS reversal debits Stock in Transit', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const result = await refundOneUnit(state)
  assert.equal(result.success, true)
  assert.equal(state.refunds[0].returnInTransit, true)

  // Nothing returned is on hand, so nothing can be allocated or pushed.
  assert.equal(state.movements.length, 0, 'no RETURN_INBOUND movement')
  assert.equal(state.stockLevels.length, 0, 'no stock level change')
  assert.equal(state.costLayers.length, 1, 'only the seeded dispatch layer: no return cost layer')
  assert.equal(result.success && result.returnedRows.length, 0, 'the post-commit allocator / stock push see nothing')

  // The document.
  assert.equal(state.returnExpectations?.length, 1)
  const expectation = state.returnExpectations![0]
  assert.equal(expectation.refundId, 'refund-1')
  assert.match(String(state.refunds[0].creditNoteNumber), /^CN-\d{4}-00001$/)
  assert.equal(expectation.reference, `RX-${state.refunds[0].creditNoteNumber}`)
  assert.equal(expectation.expectedWarehouseId, 'warehouse-returns')
  assert.equal(expectation.lines.length, 1)
  assert.equal(expectation.lines[0].refundLineId, 'refund-line-1')
  assert.equal(expectation.lines[0].qty, '1.000000')
  assert.equal(expectation.lines[0].transitValueBase, '10.000000')
  assert.deepEqual(expectation.lines[0].costSnapshot, [{ qty: '1.000000', unitCostBase: '10.000000', poLineId: 'po-line-1', sourceCostLayerId: 'layer-1' }])

  // The ledger: same amount, same date, same key, only the DEBIT account moves.
  const { payload, debit, credit } = cogsReversalLines(result)
  assert.equal(debit?.accountCode, '1250', 'Stock in Transit')
  assert.equal(debit?.debit, 10)
  assert.equal(credit?.accountCode, '5000', 'COGS')
  assert.equal(credit?.credit, 10)
  assert.equal(payload._returnInTransit, true)
  assert.equal(findCogsReversalSync(result).idempotencyKey, 'sales-order-refund:refund-1:cogs-reversal')
  assert.equal(expectation.transitJournalKey, 'sales-order-refund:refund-1:cogs-reversal', 'the document names the journal that debited transit for it')
  assert.equal(expectation.transitDebitBase, '10.000000')
  assert.equal(state.activityLogs.some((entry) => (entry as { action?: string }).action === 'return_expectation_value_mismatch'), false)
})

test('[in transit] ON but no Stock in Transit account: fails closed - no Inventory fallback, document left unvalued, refund left owing its accounting', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const result = await refundOneUnit(state, { ...accountingSettings, transitAccount: '  ' })
  assert.equal(result.success, true)
  assert.match(result.success ? (result.accountingWarning ?? '') : '', /refund_in_transit_account_not_configured/)
  assert.equal(state.refunds[0].accountingRetryRequired, true)
  assert.equal((state.returnExpectations as unknown[] | undefined)?.length, 1, 'the document is there from the refund transaction, unvalued')
  assert.equal((state.returnExpectations as NonNullable<State['returnExpectations']>)[0].valuedAt, null)
  assert.equal(state.movements.length, 0, 'and it did not fall back to restocking')
  assert.equal(state.stockLevels.length, 0)
})

test('[in transit] the mode is decided ONCE: a switch flipped off before the retry does not change the refund (and the retry is idempotent)', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const first = await refundOneUnit(state, { ...accountingSettings, transitAccount: '' })
  assert.equal(first.success, true)
  assert.equal(state.refunds[0].returnInTransit, true)

  state.settings[IN_TRANSIT_SETTING] = 'false' // the operator switches it off between the attempt and the retry
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const retry = await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
    assert.equal(retry.success, true)
    assert.equal(retry.success && retry.returnedRows.length, 0, 'the retry never restocks an in-transit refund')
    const sync = retry.success ? retry.accountingSyncs.find((entry) => entry.type === 'COGS_REVERSAL') : undefined
    const payload = sync?.payload as { _returnInTransit?: boolean; lines: Array<{ accountCode: string; debit?: number }> }
    assert.equal(payload._returnInTransit, true)
    assert.equal(payload.lines.find((line) => line.debit != null)?.accountCode, '1250', 'still Stock in Transit')
  }
  assert.equal(state.movements.length, 0)
  assert.equal(state.stockLevels.length, 0)
  assert.equal(state.returnExpectations?.length, 1, 'one document per refund however many times it is retried')
})

test('[in transit] a LEGACY refund retried while the switch is ON stays legacy: it restocks and debits Inventory', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'false' } })
  const created = await refundOneUnit(state, transitSettings)
  assert.equal(created.success, true)
  state.settings[IN_TRANSIT_SETTING] = 'true'
  const retry = await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(retry.success, true)
  assert.equal(state.refunds[0].returnInTransit, false)
  assert.equal(state.returnExpectations, undefined, 'no document for a refund that was never routed in transit')
  const sync = retry.success ? retry.accountingSyncs.find((entry) => entry.type === 'COGS_REVERSAL') : undefined
  const payload = sync?.payload as { _returnInTransit?: boolean; lines: Array<{ accountCode: string; debit?: number }> }
  assert.equal(payload._returnInTransit, undefined)
  assert.equal(payload.lines.find((line) => line.debit != null)?.accountCode, '1200')
})

test('[in transit] a chargeback is never in transit (the customer keeps the goods): no document, no marker', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Chargeback',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings: transitSettings,
    chargeback: true,
  })
  assert.equal(result.success, true)
  assert.equal(state.refunds[0].returnInTransit, false)
  assert.equal(state.returnExpectations, undefined)
  assert.equal(result.success && result.accountingSyncs.some((entry) => entry.type === 'COGS_REVERSAL'), false)
})

test('[in transit] a refund that returns nothing (no return warehouse) is not in transit even with the switch ON', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Goodwill',
    creditNotePrefix: 'CN-',
    accountingSettings: transitSettings,
  })
  assert.equal(result.success, true)
  assert.equal(state.refunds[0].returnInTransit, false)
  assert.equal(state.returnExpectations, undefined)
  // o3d-hqvrp.26: nothing is coming back, so the shipped COGS is not reversed at all (no Inventory debit, no transit debit).
  assert.equal(result.success && result.accountingSyncs.some((entry) => entry.type === 'COGS_REVERSAL'), false)
})

test('[in transit] ON with accounting off: a document with NO ledger link (nothing sits in transit in the books)', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  state.orders[0].revenueDeferredDate = null // no revenue deferral: refund staging does not run
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    creditNotePrefix: 'CN-',
    accountingSettings: transitSettings,
  })
  assert.equal(result.success, true)
  assert.equal(state.movements.length, 0)
  // Without staging there are no snapshot rows, so the document is built from the fallback rows (no cost).
  const expectation = state.returnExpectations?.[0]
  assert.ok(expectation)
  assert.equal(expectation.transitJournalKey, null)
  assert.equal(expectation.transitDebitBase, null)
  assert.ok(expectation.valuedAt, 'nothing will ever price it, so it is valued at creation')
})

test('[in transit] recordRefundTransitFromSync writes the positive transit row, once, only for a queued non-shadow marked journal', async () => {
  const rows: Array<Record<string, unknown>> = []
  const client = {
    transitSubledgerMovement: {
      upsert: async ({ create, where }: { create: Record<string, unknown>; where: { idempotencyKey: string } }) => {
        if (!rows.some((row) => row.idempotencyKey === where.idempotencyKey)) rows.push(create)
      },
    },
  } as unknown as RefundServiceClient
  const sync = (over: Record<string, unknown> = {}, payloadOver: Record<string, unknown> = {}) => ({
    type: 'COGS_REVERSAL' as const,
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-9',
    idempotencyKey: 'sales-order-refund:refund-9:cogs-reversal',
    payload: { date: '2026-03-04', _cogsReversalBase: 12.345678, _returnInTransit: true, lines: [{ accountCode: '1250', debit: 12.35 }, { accountCode: '5000', credit: 12.35 }], ...payloadOver },
    ...over,
  }) as never

  await recordRefundTransitFromSync(client, sync(), { queued: true })
  await recordRefundTransitFromSync(client, sync(), { queued: true, reason: 'already-queued' }) // retry: idempotent
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sourceType, 'CUSTOMER_RETURN_IN_TRANSIT')
  assert.equal(rows[0].sourceRef, 'refund-9')
  assert.equal(rows[0].idempotencyKey, 'sales-order-refund:refund-9:cogs-reversal')
  assert.equal(String(rows[0].baseDelta), '12.345678', 'the 6dp base, positive: transit is debited')
  assert.equal((rows[0].journalDate as Date).toISOString().slice(0, 10), '2026-03-04')

  const before = rows.length
  await recordRefundTransitFromSync(client, sync({ idempotencyKey: 'k-a' }), { queued: false })
  await recordRefundTransitFromSync(client, sync({ idempotencyKey: 'k-b' }), { queued: true, reason: 'shadowed' })
  await recordRefundTransitFromSync(client, sync({ idempotencyKey: 'k-c' }, { _returnInTransit: undefined }), { queued: true })
  await recordRefundTransitFromSync(client, sync({ idempotencyKey: 'k-d', type: 'UNEARNED_REV_REVERSAL' }), { queued: true })
  await recordRefundTransitFromSync(client, sync({ idempotencyKey: 'k-e' }, { _returnInTransit: 'true' }), { queued: true })
  assert.equal(rows.length, before, 'not queued / shadowed / unmarked / other type / non-boolean marker: no row')
})

test('[in transit] returnExpectationTransitLinkFromSyncs reads the staged journal, and only a marked COGS reversal', () => {
  const marked = { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'r1', idempotencyKey: 'k1', payload: { _returnInTransit: true, _cogsReversalBase: 7.5, lines: [] } }
  const legacy = { ...marked, idempotencyKey: 'k2', payload: { _cogsReversalBase: 7.5, lines: [] } }
  const other = { ...marked, type: 'UNEARNED_REV_REVERSAL', idempotencyKey: 'k3' }
  assert.deepEqual(returnExpectationTransitLinkFromSyncs([other, legacy, marked] as never), { journalKey: 'k1', debitBase: 7.5 })
  assert.equal(returnExpectationTransitLinkFromSyncs([legacy, other] as never), null)
  assert.equal(returnExpectationTransitLinkFromSyncs([]), null)
  assert.equal(returnExpectationTransitLinkFromSyncs([{ ...marked, payload: { _returnInTransit: true, lines: [] } }] as never), null, 'no positive base: no link')
})

// ---------------------------------------------------------------------------------------------------------------
// Refund in transit: the document is written in the refund's OWN transaction, so there is no committed refund
// without it, and the staging transaction values it in the commit that persists the staged syncs.
// ---------------------------------------------------------------------------------------------------------------
test('[in transit atomic] a failed document write rolls the WHOLE refund back: no refund, no lines, no credit note counter', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  state.failExpectationWrite = 'create'
  await assert.rejects(() => refundOneUnit(state), /injected: expectation write failed/)
  assert.equal(state.refunds.length, 0, 'no refund committed without its document')
  assert.equal(state.refundLines.length, 0)
  assert.equal(state.returnExpectations, undefined)
  assert.equal(state.movements.length, 0)
  // And with the fault gone, the same call succeeds: nothing was left half-done.
  state.failExpectationWrite = undefined
  const again = await refundOneUnit(state)
  assert.equal(again.success, true)
  assert.equal((state.returnExpectations as unknown[] | undefined)?.length, 1)
})

test('[in transit atomic] the document exists the moment the refund does, valued only by the staging that follows', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  // Staging fails (no Stock in Transit account): the refund and its document are committed, the document UNVALUED,
  // and the refund is left owing its accounting - the existing obligation that brings a retry.
  const first = await refundOneUnit(state, { ...accountingSettings, transitAccount: '' })
  assert.equal(first.success, true)
  assert.equal(state.refunds.length, 1)
  assert.equal(state.refunds[0].accountingRetryRequired, true)
  assert.equal(state.returnExpectations?.length, 1, 'returned goods are never without an expectation')
  assert.equal(state.returnExpectations![0].valuedAt, null, 'not yet valued')
  assert.equal(state.returnExpectations![0].transitJournalKey, null)

  const retry = await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(retry.success, true)
  assert.equal(state.returnExpectations?.length, 1, 'the retry values the existing document, it does not add one')
  const doc = state.returnExpectations![0]
  assert.ok(doc.valuedAt)
  assert.equal(doc.transitJournalKey, 'sales-order-refund:refund-1:cogs-reversal')
  assert.equal(doc.transitDebitBase, '10.000000')
  assert.equal(doc.lines[0].transitValueBase, '10.000000')
  assert.deepEqual(doc.lines[0].costSnapshot, [{ qty: '1.000000', unitCostBase: '10.000000', poLineId: 'po-line-1', sourceCostLayerId: 'layer-1' }])
})

test('[in transit atomic] a failure while VALUING the document rolls the staging back with it: no persisted syncs, refund still owing', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  state.failExpectationWrite = 'settle-line'
  const result = await refundOneUnit(state)
  assert.equal(result.success, true)
  assert.match(result.success ? (result.accountingWarning ?? '') : '', /injected: expectation line write failed/)
  assert.equal(state.refunds[0].accountingRetryRequired, true)
  assert.equal(state.refunds[0].accountingRetrySyncs ?? null, null, 'the staged syncs were not persisted without the valued document')
  assert.equal(state.returnExpectations?.[0].valuedAt, null)
  assert.equal(state.returnExpectations?.[0].transitJournalKey, null)
  // Recovery: the fault clears, the retry values it.
  state.failExpectationWrite = undefined
  const retry = await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(retry.success, true)
  assert.ok(state.returnExpectations?.[0].valuedAt)
})

test('[in transit atomic] a normal in-transit refund is valued by its own staging (no retry needed) and a webhook replay adds nothing', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const input = {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Customer return',
    returnWarehouseId: 'warehouse-returns',
    externalRefundId: 777,
    creditNotePrefix: 'CN-',
    accountingSettings: transitSettings,
  }
  const first = await createSalesOrderRefund(createClient(state), input)
  assert.equal(first.success, true)
  assert.ok(state.returnExpectations![0].valuedAt)
  assert.equal(state.returnExpectations![0].transitJournalKey, 'sales-order-refund:refund-1:cogs-reversal')
  const replay = await createSalesOrderRefund(createClient(state), input)
  assert.equal(replay.success && replay.replayed, true)
  assert.equal(state.refunds.length, 1)
  assert.equal(state.returnExpectations?.length, 1)
})

test('[in transit atomic] valuing re-states the lines from the staged rows (staged quantity wins) and drops lines staging does not have', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  await refundOneUnit(state, { ...accountingSettings, transitAccount: '' })
  const doc = state.returnExpectations![0]
  // Pretend the refund-time lines were wider than what staging prices: an extra line and a different quantity.
  doc.lines[0].qty = '5.000000'
  doc.lines.push({ id: 'rxl-extra', refundLineId: 'refund-line-1', productId: 'other-product', sku: 'OTHER', qty: '1.000000', qtyReceived: '0', qtyWrittenOff: '0', costSnapshot: [], transitValueBase: '0.000000' })
  await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.deepEqual(doc.lines.map((line) => [line.productId, line.qty]), [['product-1', '1.000000']])
})

test('[in transit atomic] a valued document is never rewritten by a later retry; an unvalued one with accounted quantity is refused', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  await refundOneUnit(state)
  const doc = state.returnExpectations![0]
  const valuedAt = doc.valuedAt
  doc.lines[0].qty = '1.000000'
  doc.lines[0].transitValueBase = '99.000000' // a later edit must survive: first write wins once valued
  await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(doc.lines[0].transitValueBase, '99.000000')
  assert.equal(doc.valuedAt, valuedAt)

  const broken = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  await refundOneUnit(broken, { ...accountingSettings, transitAccount: '' })
  broken.returnExpectations![0].lines[0].qtyReceived = '1.000000'
  const retry = await retrySalesOrderRefundAccounting(createClient(broken), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(retry.success, false)
  assert.equal(broken.returnExpectations![0].valuedAt, null)
})

test('[in transit atomic] an in-transit refund of a build that predates the in-transaction document gets one from the retry', async () => {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  await refundOneUnit(state, { ...accountingSettings, transitAccount: '' })
  state.returnExpectations = undefined // the earlier build never wrote one
  const retry = await retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })
  assert.equal(retry.success, true)
  assert.equal((state.returnExpectations as unknown[] | undefined)?.length, 1)
  assert.ok((state.returnExpectations as unknown as NonNullable<State['returnExpectations']>)[0].valuedAt)
})

// ---------------------------------------------------------------------------------------------------------------
// Persisted-sync replay of an in-transit refund: the Stock in Transit journal is never handed back for replay
// unless a VALUED return expectation stands behind it (rebuilt from the refund's own snapshot when an earlier
// build never wrote it; refused when it cannot be).
// ---------------------------------------------------------------------------------------------------------------
async function inTransitRefundWithPersistedSyncs() {
  const state = shippedStateForTransit({ settings: { [IN_TRANSIT_SETTING]: 'true' } })
  const created = await refundOneUnit(state)
  assert.equal(created.success, true)
  assert.ok(state.refunds[0].accountingRetrySyncs, 'PRECONDITION: the staged journals are persisted, so the retry takes the replay branch')
  assert.equal(state.refunds[0].accountingRetryRequired, true, 'PRECONDITION: and the refund is still owing its queueing')
  return state
}
const replay = (state: State) => retrySalesOrderRefundAccounting(createClient(state), { refundId: 'refund-1', accountingSettings: transitSettings })

test('[replay] a persisted-sync replay of an in-transit refund with NO document rebuilds it from the stored snapshot before returning the journal', async () => {
  const state = await inTransitRefundWithPersistedSyncs()
  state.returnExpectations = undefined // written by a build that created the document after the refund committed
  const result = await replay(state)
  assert.equal(result.success, true)
  assert.equal(result.success && result.accountingSyncs.some((sync) => sync.type === 'COGS_REVERSAL'), true, 'the persisted journal is what is replayed')
  const docs = state.returnExpectations as unknown as NonNullable<State['returnExpectations']>
  assert.equal(docs.length, 1)
  assert.ok(docs[0].valuedAt)
  assert.equal(docs[0].transitJournalKey, 'sales-order-refund:refund-1:cogs-reversal')
  assert.equal(docs[0].transitDebitBase, '10.000000')
  assert.deepEqual(docs[0].lines.map((line) => [line.productId, line.qty, line.transitValueBase]), [['product-1', '1.000000', '10.000000']])
  assert.equal(state.movements.length, 0, 'and nothing was restocked')
})

test('[replay] an UNVALUED document is valued before the replay; a valued one is left alone', async () => {
  const state = await inTransitRefundWithPersistedSyncs()
  state.returnExpectations![0].valuedAt = null
  state.returnExpectations![0].lines[0].qty = '5.000000' // refund-time quantity, to be restated from the stored snapshot
  state.returnExpectations![0].lines[0].transitValueBase = '0.000000'
  assert.equal((await replay(state)).success, true)
  assert.ok(state.returnExpectations![0].valuedAt)
  assert.deepEqual([state.returnExpectations![0].lines[0].qty, state.returnExpectations![0].lines[0].transitValueBase], ['1.000000', '10.000000'])
  state.returnExpectations![0].lines[0].transitValueBase = '99.000000'
  assert.equal((await replay(state)).success, true)
  assert.equal(state.returnExpectations![0].lines[0].transitValueBase, '99.000000')
})

test('[replay] REFUSES (nothing replayed, no document invented) when the document is missing and the snapshot cannot rebuild it', async () => {
  for (const [name, break_, code] of [
    ['snapshot gone', (s: State) => { s.refundLines[0].costLayerSnapshot = null }, 'snapshot_missing'],
    ['layer gone', (s: State) => { s.costLayers.length = 0 }, 'snapshot_layer_missing'],
    ['snapshot disagrees with the journal', (s: State) => { (s.refundLines[0].costLayerSnapshot as Array<{ unitCostBase: unknown }>)[0].unitCostBase = '11.000000' }, 'snapshot_does_not_match_journal'],
  ] as const) {
    const state = await inTransitRefundWithPersistedSyncs()
    state.returnExpectations = undefined
    break_(state)
    const result = await replay(state)
    assert.equal(result.success, false, name)
    assert.match(result.success ? '' : result.error, new RegExp(code), name)
    assert.equal(state.returnExpectations, undefined, `${name}: no document invented`)
  }
})

test('[replay] a document whose recorded journal differs from the persisted one refuses the replay', async () => {
  const state = await inTransitRefundWithPersistedSyncs()
  state.returnExpectations![0].transitJournalKey = 'some-other-journal'
  const result = await replay(state)
  assert.equal(result.success, false)
})

test('[replay] a LEGACY or chargeback refund replays untouched (no document is demanded)', async () => {
  const legacy = shippedStateForTransit()
  await refundOneUnit(legacy)
  assert.equal(legacy.refunds[0].returnInTransit, false)
  assert.equal((await replay(legacy)).success, true)
  assert.equal(legacy.returnExpectations, undefined)
})

// ---------------------------------------------------------------------------------------------------
// o3d-q0x56.8 - a missing STORED rate on the order refuses; it is never 1, and no table rate is looked up
// ---------------------------------------------------------------------------------------------------

const MONETARY_REFUND = {
  orderId: 'order-1',
  lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
  reason: 'Customer return',
  creditNotePrefix: 'CN-',
}

test('[q0x56.8] a FOREIGN order with a zero stored rate refuses, quarantined and named, and creates nothing', async () => {
  for (const fxRateToBase of [0, -1, Number.NaN]) {
    const state = baseState()
    state.orders[0] = { ...state.orders[0], currency: 'USD', fxRateToBase }
    const result = await createSalesOrderRefund(createClient(state), MONETARY_REFUND)
    assert.equal(result.success, false, String(fxRateToBase))
    assert.equal((result as { quarantine?: boolean }).quarantine, true, 'parked for an operator, not dropped')
    assert.match(String((result as { error?: string }).error), /Refund not created: Order SO-1 is in USD but has no usable stored FX rate to GBP/)
    assert.equal(state.refunds.length, 0, 'no refund row')
    assert.equal(state.refundLines.length, 0, 'no refund lines')
    assert.equal((state.accountingSyncLogs ?? []).length, 0, 'nothing queued for the ledger')
  }
})

test('[q0x56.8] a BASE-currency order with no usable stored rate is 1 because currency === base', async () => {
  const state = baseState()
  state.orders[0] = { ...state.orders[0], currency: 'GBP', fxRateToBase: 0 }
  const result = await createSalesOrderRefund(createClient(state), MONETARY_REFUND)
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(state.refunds.length, 1)
})

test('[q0x56.8] a foreign order with a usable stored rate converts at THAT rate (no table lookup, no 1)', async () => {
  const state = baseState()
  state.orders[0] = { ...state.orders[0], currency: 'USD', fxRateToBase: 1.25 }
  const result = await createSalesOrderRefund(createClient(state), MONETARY_REFUND)
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(Number(state.refunds[0].totalForeign), 62.5, '50 base x the booked 1.25')
})

// o3d-hqvrp.26 — a refund that returns NO stock reverses no shipped COGS (the goods are not back, so there is
// nothing to put into Inventory). The cost stays expensed, as for a chargeback.
test('[o3d-hqvrp.26] a refund of shipped units with no stock return posts no COGS reversal and keeps the shipped cost unconsumed', async () => {
  const state = baseState({
    orders: [{
      id: 'order-1', externalOrderNumber: null, orderNumber: 'SO-1', status: 'SHIPPED', fxRateToBase: 1, totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'), unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'), allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1', orderId: 'order-1', status: 'SHIPPED', shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'),
      revenueRecognizedAmount: 100, cogsBatchAmount: 20,
      lines: [{ id: 'shipment-line-1', lineId: 'line-1', qty: 2, costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }] }],
    }],
    costLayers: [],
  })
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 1, totalBase: 50 }],
    reason: 'Goodwill, no return',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })
  assert.equal(result.success, true)
  assert.equal(result.success && result.accountingSyncs.some((entry) => entry.type === 'COGS_REVERSAL'), false)
  assert.deepEqual(state.refundLines[0].costLayerSnapshot, [], 'no shipped cost consumed: a later refund that returns the unit still has it')
  assert.equal(state.movements.length, 0)
})

// o3d-hqvrp.32 — a restocked unit carries the ISSUED cost of the shipment, even when the shipment was never journaled.
test('[o3d-hqvrp.32] a return of a not-yet-journaled shipment restocks at the dispatch cost with a cost layer', async () => {
  const state = unshippedRefundState(3)
  state.shipments[0].lines[0].costLayerSnapshot = [{ costLayerId: 'layer-1', qty: 3, unitCostBase: 7 }]
  // 3 of 5 shipped: a shop refund of 4 cancels the 2 unshipped units and returns 2.
  const result = await createSalesOrderRefund(createClient(state), wooRefundInput(4, 4001))
  assert.equal(result.success, true)
  assert.equal(stockOnHand(state), 2)
  assert.equal(state.costLayers.filter((layer) => layer.id.startsWith('return-layer-')).length, 1)
  assert.equal(Number(state.costLayers.find((layer) => layer.id.startsWith('return-layer-'))?.unitCostBase), 7)
})

test('[o3d-hqvrp.32] a storefront return whose shipped units have no cost on record is parked with a WARNING, never restocked costless', async () => {
  const state = unshippedRefundState(3)
  state.shipments[0].lines[0].costLayerSnapshot = []
  const result = await createSalesOrderRefund(createClient(state), wooRefundInput(4, 4002))
  assert.equal(result.success, true)
  assert.equal(stockOnHand(state), 0)
  assert.equal(state.refunds[0].returnWarehouseId ?? null, null)
})

// ---------------------------------------------------------------------------
// o3d-oyur (Codex r1 HIGH) — a prior reversal with NO readable lines and NO preserved summary is
// UNKNOWN, never zero. A legacy compacted row (payload {}, payloadAccountNets null) used to read as
// "reversed nothing", which raised the open balance and let a later refund reverse the money twice.
// ---------------------------------------------------------------------------

function unearnedDeferralStateWithPriorReversal(prior: { payload: unknown; payloadAccountNets: unknown }): State {
  const state = baseState({
    orders: [{
      id: 'order-1',
      externalOrderNumber: null,
      orderNumber: 'SO-1',
      status: 'SHIPPED',
      fxRateToBase: 1,
      totalBase: 100,
      revenueDeferredDate: new Date('2026-01-01T00:00:00.000Z'),
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'),
      allocationBatchAmount: 20,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: null,
      revenueRecognizedAmount: 0,
      cogsBatchAmount: 0,
      lines: [{
        id: 'shipment-line-1',
        lineId: 'line-1',
        qty: 2,
        costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
      }],
    }],
    allocations: [{
      id: 'alloc-1',
      orderId: 'order-1',
      lineId: 'line-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      qty: 2,
      costLayerSnapshot: [{ costLayerId: 'layer-1', qty: 2, unitCostBase: 10 }],
    }],
    costLayers: [{ id: 'layer-1', productId: 'product-1', poLineId: 'po-line-1', receivedQty: 2, unitCostBase: 10 }],
  })
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    status: 'SYNCED',
    ...prior,
  }]
  return state
}

async function fullUnearnedRefund(state: State) {
  return createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 2, totalBase: 100 }],
    reason: 'Full return',
    creditNotePrefix: 'CN-',
    accountingSettings,
  })
}

function unearnedDebitOf(result: Awaited<ReturnType<typeof fullUnearnedRefund>>): number | undefined {
  const sync = result.success && result.accountingSyncs.find((s) => s.type === 'UNEARNED_REV_REVERSAL')
  if (!sync) return undefined
  return (sync.payload as { lines?: Array<{ accountCode?: string; debit?: number }> })
    .lines?.find((l) => l.accountCode === accountingSettings.unearnedRevenueAccount && l.debit)?.debit
}

test('a prior UNEARNED_REV_REVERSAL with no lines and no summary withholds the unearned reversal, never counts it as zero (o3d-oyur)', async () => {
  const state = unearnedDeferralStateWithPriorReversal({ payload: {}, payloadAccountNets: null })
  const result = await fullUnearnedRefund(state)
  assert.equal(result.success, true)
  assert.equal(unearnedDebitOf(result), undefined, 'NOT £100: the prior reversal took an unknown amount of the £100')
  assert.ok(
    state.activityLogs.some((log) => (log as { action?: string }).action === 'refund_unearned_reversal_withheld_unreadable_prior'),
    'and the refund says why',
  )
})

test('a compacted prior UNEARNED_REV_REVERSAL that kept its summary still nets exactly (o3d-oyur control)', async () => {
  const state = unearnedDeferralStateWithPriorReversal({
    payload: {},
    payloadAccountNets: {
      version: 1,
      accounts: { [accountingSettings.unearnedRevenueAccount]: { credit: 0, debit: 40 } },
    },
  })
  const result = await fullUnearnedRefund(state)
  assert.equal(result.success, true)
  assert.equal(unearnedDebitOf(result), 60, 'the £100 deferral less the £40 the summary says was reversed')
  assert.equal(
    state.activityLogs.some((log) => (log as { action?: string }).action === 'refund_unearned_reversal_withheld_unreadable_prior'),
    false,
  )
})

test('an order-level reversal with no lines and no summary makes the Allocated Inventory relief UNRESOLVED, not zero (o3d-oyur)', async () => {
  const state = a2StagedAllocatedState()
  state.accountingSyncLogs = [...(state.accountingSyncLogs ?? []), {
    id: 'legacy-order-reversal',
    connector: 'xero',
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    status: 'SYNCED',
    payload: {},
    payloadAccountNets: null,
  }]
  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1',
    lines: [{ lineId: null, productId: null, description: 'Monetary refund', qty: 0, totalBase: 100, lineKind: 'sale' }],
    reason: 'Goodwill full refund',
    creditNotePrefix: 'CN-',
    accountingSettings,
    activeAccountingConnector: 'xero',
  })
  assert.equal(result.success, true)
  assert.equal(findAllocatedInventoryCredit(result), null, 'nothing is credited against an unknown relief')
  assert.match(
    String(state.refunds[0].allocationBasisUnresolved),
    /no readable lines and no preserved account summary/,
  )
})

// ---------------------------------------------------------------------------
// o3d-hqvrp.395: THE PARTIAL PAYMENT REMOVAL CREDIT NOTE IS A FIRST-CLASS CONFLICT, in both orders of events.
// ---------------------------------------------------------------------------

const removalLines = [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 0, totalBase: 25 }]

test('o3d-hqvrp.395: a removal credit note exists -> a LATER WooCommerce refund for the same money is refused (prior-removal-credit-note), not double-credited', async () => {
  const state = reversalRaceState()
  state.refunds.push({ id: 'refund-removal', orderId: 'order-1', creditNoteNumber: 'CN-0005', externalRefundId: null, reason: 'Payment partly removed from the ledger (removal rem-1)', totalForeign: 25, totalBase: 25, returnWarehouseId: null, chargeback: false })
  state.paymentRemovals = [{ id: 'rem-1', orderId: 'order-1', kind: 'REMOVED', refundId: 'refund-removal', ledgerAction: 'CREDIT_NOTE' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 0, totalBase: 25 }],
    reason: 'WooCommerce refund', externalRefundId: 7001, creditNotePrefix: 'CN-', accountingSettings,
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.conflict, 'prior-removal-credit-note')
  assert.match(result.success === false ? result.error : '', /CN-0005/)
  assert.equal(state.refunds.length, 1, 'exactly one credit note exists for the order')
})

test('o3d-hqvrp.395: an operator-typed ordinary refund is refused the same way once a removal credit note exists', async () => {
  const state = reversalRaceState()
  state.refunds.push({ id: 'refund-removal', orderId: 'order-1', creditNoteNumber: 'CN-0005', externalRefundId: null, reason: 'Payment partly removed from the ledger (removal rem-1)', totalForeign: 25, totalBase: 25, returnWarehouseId: null, chargeback: false })
  state.paymentRemovals = [{ id: 'rem-1', orderId: 'order-1', kind: 'REMOVED', refundId: 'refund-removal', ledgerAction: 'CREDIT_NOTE' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: [{ lineId: 'line-1', productId: 'product-1', description: 'Product 1', qty: 0, totalBase: 10 }],
    reason: 'Goodwill', creditNotePrefix: 'CN-', accountingSettings,
  })

  assert.equal(result.success === false && result.conflict, 'prior-removal-credit-note')
  assert.equal(state.refunds.length, 1)
})

test('o3d-hqvrp.395: a WooCommerce refund already covers the money -> NO removal credit note is raised (prior-refund), and the record stays unlinked', async () => {
  const state = reversalRaceState()
  state.refunds.push({ id: 'refund-wc', orderId: 'order-1', creditNoteNumber: 'CN-0001', externalRefundId: 7001, reason: 'WooCommerce refund', totalForeign: 25, totalBase: 25, returnWarehouseId: null, chargeback: false })
  state.paymentRemovals = [{ id: 'rem-1', orderId: 'order-1', kind: 'REMOVED', refundId: null, ledgerAction: 'OPERATOR_DECISION' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: removalLines, reason: 'Payment partly removed from the ledger (removal rem-1)',
    creditNotePrefix: 'CN-', accountingSettings, paymentRemovalRecordId: 'rem-1',
  })

  assert.equal(result.success, false)
  assert.equal(result.success === false && result.conflict, 'prior-refund')
  assert.match(result.success === false ? result.error : '', /CN-0001/)
  assert.equal(state.refunds.length, 1, 'no second credit note')
  assert.equal(state.paymentRemovals[0]?.refundId, null)
})

test('o3d-hqvrp.395: with no other refund the removal credit note is created and the record is linked to it in the same transaction', async () => {
  const state = reversalRaceState()
  state.paymentRemovals = [{ id: 'rem-1', orderId: 'order-1', kind: 'REMOVED', refundId: null, ledgerAction: 'OPERATOR_DECISION' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: removalLines, reason: 'Payment partly removed from the ledger (removal rem-1)',
    creditNotePrefix: 'CN-', accountingSettings, paymentRemovalRecordId: 'rem-1',
  })

  assert.equal(result.success, true)
  assert.equal(state.refunds.length, 1)
  assert.equal(state.paymentRemovals[0]?.refundId, state.refunds[0]?.id)
  assert.equal(state.paymentRemovals[0]?.ledgerAction, 'CREDIT_NOTE')
})

test('o3d-hqvrp.395: a second claim for the same removal record (poller racing the server action) is refused, not a second credit note', async () => {
  const state = reversalRaceState()
  state.refunds.push({ id: 'refund-removal', orderId: 'order-1', creditNoteNumber: 'CN-0005', externalRefundId: null, reason: 'Payment partly removed from the ledger (removal rem-1)', totalForeign: 25, totalBase: 25, returnWarehouseId: null, chargeback: false })
  state.paymentRemovals = [{ id: 'rem-1', orderId: 'order-1', kind: 'REMOVED', refundId: 'refund-removal', ledgerAction: 'CREDIT_NOTE' }]

  const result = await createSalesOrderRefund(createClient(state), {
    orderId: 'order-1', lines: removalLines, reason: 'Payment partly removed from the ledger (removal rem-1)',
    creditNotePrefix: 'CN-', accountingSettings, paymentRemovalRecordId: 'rem-1',
  })

  assert.equal(result.success === false && result.conflict, 'removal-already-credited')
  assert.equal(state.refunds.length, 1)
})

test('a prior UNEARNED_REV_REVERSAL posted under a since re-mapped unearned account is still netted (o3d-nz0e0)', async () => {
  // The £40 reversal debited the OLD code '2099'; the unearned account is '2100' today. Filtering the lines on the CURRENT code read 0 and the
  // refund debited the whole £100 deferral again.
  const state = unearnedDeferralStateWithPriorReversal({
    payload: {
      lines: [
        { accountCode: '2099', description: 'Unearned revenue reversal: SO-1', debit: 40 },
        { accountCode: '4000', description: 'Unearned revenue reversal: SO-1', credit: 40 },
      ],
    },
    payloadAccountNets: null,
  })
  const result = await fullUnearnedRefund(state)
  assert.equal(result.success, true)
  assert.equal(unearnedDebitOf(result), 60, 'the £100 deferral less the £40 the old-code journal reversed')
})
