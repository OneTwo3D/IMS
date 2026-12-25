/**
 * The pure half of the WooCommerce initial-import rehearsal (scripts/rehearse-woo-import.ts).
 *
 * Everything that DECIDES something lives here, free of processes, files and the database, so a test
 * can feed it a wrong answer and watch it say RED:
 *
 *   - the exit codes and the one sentence each means (docs/installation.md prints this table; a test
 *     compares the two);
 *   - the operator text, in one place (the owner decision, what the rehearsal does and does not prove);
 *   - the step catalogue;
 *   - the assessors: R9 (exact order count, value per order), R4 (reservations equal allocations), the
 *     read-only proof, the stamp, idempotency, the resolved status list, the OD-4 landing, and held invoices or substituted tax rates;
 *   - the report and its Markdown.
 *
 * The rehearsal reuses the fresh-install rehearsal's step, teardown and guard types so the two reports
 * read the same way.
 */
import { NO_VAT_TAX_TYPE, SCHEME_CATEGORIES, TAX_TYPE_RE } from '@/lib/tax/eu-vat-seed'
import { VAT_REPORTING_CATEGORIES } from '@/lib/tax/reporting-categories'
import type { WooVatSettings } from '@/lib/ops/woo-vat-settings'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import {
  REHEARSAL_EXIT,
  type Assessment,
  type RehearsalExitCode,
  type StepResult,
  type TeardownResult,
  isRed,
  teardownIncomplete,
} from '@/lib/ops/first-install-rehearsal'

// ---------------------------------------------------------------------------------------------
// Exit codes. Documented once, in docs/installation.md ("WooCommerce initial-import rehearsal").
// ---------------------------------------------------------------------------------------------

export const WOO_IMPORT_EXIT = {
  OK: REHEARSAL_EXIT.OK,
  RED: REHEARSAL_EXIT.RED,
  REFUSED: REHEARSAL_EXIT.REFUSED,
  TEARDOWN_INCOMPLETE: REHEARSAL_EXIT.TEARDOWN_INCOMPLETE,
} as const

export const WOO_IMPORT_EXIT_MEANING: Record<RehearsalExitCode, string> = {
  [WOO_IMPORT_EXIT.OK]: 'GREEN: every required step passed and the teardown left nothing behind.',
  [WOO_IMPORT_EXIT.RED]: 'RED: a required step failed, was skipped, or threw. The report says which.',
  [WOO_IMPORT_EXIT.REFUSED]: 'Refused to start: bad arguments, no PostgreSQL server binaries, run as root, or the work directory is on a RAM-backed file system. Nothing was created.',
  [WOO_IMPORT_EXIT.TEARDOWN_INCOMPLETE]: 'The teardown could not remove everything it created (cluster, env file, directory or a process). The report names what is left. Takes precedence over RED.',
}

// ---------------------------------------------------------------------------------------------
// Operator text. One place; the docs quote it and a test checks they agree.
// ---------------------------------------------------------------------------------------------

/** The statuses the owner decision (D7) imports: open and unfulfilled. Completed, cancelled and refunded are abandoned on purpose. */
export const DECIDED_IMPORT_STATUSES = ['on-hold', 'pending', 'processing'] as const

/** The statuses D7 abandons on purpose, which the fake store holds so the rehearsal can prove they are never asked for. */
export const ABANDONED_STATUSES = ['cancelled', 'completed', 'failed', 'refunded'] as const

export const R9_VALUE_TOLERANCE = 0.01
export const R4_QUANTITY_TOLERANCE = 0.0001

export const REHEARSAL_STAMP_STATEMENT =
  'A rehearsal pass never writes the one-shot completion stamp (wc_initial_import_completed) or the order-sync cursor (last_wc_order_sync_at). Only a real pass does, and a real pass cannot be undone.'

export const REHEARSAL_NOT_PROVEN_STATEMENT =
  'This rehearsal runs the real import against a SYNTHETIC store. It does not prove how your real store answers (payload quirks, plugin meta keys, a page past the last one), which customers the import creates, whether a real product link resolves by SKU, or how your tax-rate mappings copy. Run it on recorded orders before relying on it.'

// ---------------------------------------------------------------------------------------------
// Steps.
// ---------------------------------------------------------------------------------------------

export type WooStepId =
  | 'migrate-deploy'
  | 'seed'
  | 'prepare'
  | 'outbound-held-before'
  | 'rehearsal-import'
  | 'status-selection'
  | 'deployment-statuses'
  | 'pass-complete'
  | 'invoices-and-tax-rates'
  | 'no-stamp-on-rehearsal'
  | 'r9-orders'
  | 'r4-reservations'
  | 'allocations-derived'
  | 'unallocatable-list'
  | 'idempotent-second-pass'
  | 'stock-lands-later'
  | 'short-after-landing'
  | 'real-pass-stamps'
  | 'start-declines-after-stamp'
  | 'read-only-proof'
  | 'invariant-preflight'

export type WooStepDefinition = { id: WooStepId; title: string; prerequisite: boolean }

export const WOO_STEP_CATALOGUE: readonly WooStepDefinition[] = [
  { id: 'migrate-deploy', title: 'Every migration applied by migrate deploy', prerequisite: true },
  { id: 'seed', title: 'npm run db:seed', prerequisite: true },
  { id: 'prepare', title: 'IMS-side fixtures: products, opening stock, tax mappings, FX rate, store settings', prerequisite: true },
  { id: 'outbound-held-before', title: 'No outbound-write grant exists: outbound:status reports every connector held', prerequisite: false },
  { id: 'rehearsal-import', title: 'The real initial-import pass runs as a rehearsal (no stamp)', prerequisite: true },
  { id: 'status-selection', title: 'SIMULATED configuration check: the status list the rehearsal itself configured resolves to the owner decision', prerequisite: false },
  { id: 'deployment-statuses', title: 'Deployment: the target installation\'s wc_sync_order_statuses resolves to the owner decision (NOT CHECKED unless --check-deployment-statuses is given)', prerequisite: false },
  { id: 'pass-complete', title: 'The pass judges itself COMPLETE on its own terms (no unread page, no truncated read, no unrecorded refusal)', prerequisite: false },
  { id: 'invoices-and-tax-rates', title: 'No sales invoice was held for tax or store credit, and no tax rate was substituted', prerequisite: false },
  { id: 'no-stamp-on-rehearsal', title: 'A rehearsal wrote neither the completion stamp nor the sync cursor', prerequisite: false },
  { id: 'r9-orders', title: 'R9: exact order count in the selected statuses; value within tolerance per order', prerequisite: false },
  { id: 'r4-reservations', title: 'R4: reserved quantity equals the sum of allocations, per stock row', prerequisite: false },
  { id: 'allocations-derived', title: 'Every allocation row was derived by the allocation service (none seeded by hand)', prerequisite: false },
  { id: 'unallocatable-list', title: 'Orders and lines that imported but could not be allocated are listed', prerequisite: false },
  { id: 'idempotent-second-pass', title: 'A second pass imports nothing new', prerequisite: false },
  { id: 'stock-lands-later', title: 'OD-4 (PROCESSING and ALLOCATED orders only): every such order that was waiting before stock landed is allocated after the backorder allocator and the sweep', prerequisite: false },
  { id: 'short-after-landing', title: 'Every order still short after stock landed is listed by status; none of a status expected to allocate remains short; ON_HOLD and PENDING_PAYMENT are named as not expected to allocate', prerequisite: false },
  { id: 'real-pass-stamps', title: 'A real pass stamps completion and the sync cursor (once)', prerequisite: false },
  { id: 'start-declines-after-stamp', title: 'After the stamp the import button declines to run again', prerequisite: false },
  { id: 'read-only-proof', title: 'Read-only: no request other than GET reached the store, none was unmodelled, the hold refused nothing', prerequisite: false },
  { id: 'invariant-preflight', title: 'npm run invariant-check:preflight exits 0 on the imported data', prerequisite: false },
]

// ---------------------------------------------------------------------------------------------
// Facts the orchestrator gathers, and the assessors that judge them.
// ---------------------------------------------------------------------------------------------

/** One order of the store, as the FAKE holds it (the independent side of every comparison). */
export type StoreOrderFact = {
  id: number
  status: string
  currency: string
  /** The order total WooCommerce states, as a decimal string. */
  total: string
  /** The GBP rate the rehearsal seeded for the order's currency (1 GBP = x currency); 1 for GBP. */
  fxPerGbp: number
  /** What the fixture says should happen. */
  expectation: 'imports' | 'imports-with-unallocatable-lines' | 'abandoned-by-status'
}

/** One order as IMS holds it after the import. Null fields mean "no such order". */
export type ImportedOrderFact = {
  externalOrderId: number
  salesOrderId: string
  status: string
  currency: string
  totalForeign: number
  totalBase: number
  subtotalForeign: number
  taxForeign: number
  shippingForeign: number
  orderLevelDiscountForeign: number
  lineTotalForeignSum: number
  lineCount: number
  linesWithoutProduct: number
  hasCustomer: boolean
}

/** What allocation did for one imported order, from the rows the allocation service wrote. */
export type AllocationFact = {
  imsStatus: string
  orderNumber: string
  /** Lines with no product link: a SKU IMS does not hold, a line with no SKU, a fee. They can never be allocated. */
  noProductLines: number
  /** Lines with a product whose allocation is short of the quantity ordered: they wait for stock. */
  shortLines: number
  /** The quantity those lines are short by. */
  shortQty: number
}

export type OrderRow = {
  externalOrderId: number
  status: string
  currency: string
  expectation: StoreOrderFact['expectation']
  outcome: 'imported' | 'not-imported'
  wcTotal: number
  importedTotalForeign: number | null
  valueDiffForeign: number | null
  valueDiffBase: number | null
  componentsDiffForeign: number | null
  withinTolerance: boolean | null
  imsStatus: string | null
  noProductLines: number
  shortLines: number
  shortQty: number
  /** For an order in a selected status that did not import: is a durable retry row recorded for it? */
  retryRecorded: boolean | null
  reason?: string
}

export type R9Result = {
  assessment: Assessment
  /** Orders the store holds in the selected statuses: the exact count the import must reach. */
  expectedCount: number
  importedCount: number
  /** Orders in a selected status that are not in IMS. ANY is a failure: a real pass would stamp completion over them. */
  missing: number[]
  /** Of those, the ones with a durable retry row. A RECOVERY FACT, reported beside the failure; it never excuses it. */
  missingWithRetryRow: number[]
  missingWithoutRetryRow: number[]
  /** Orders in a status that was not selected that IMS nevertheless holds. */
  importedFromAbandonedStatus: number[]
  overTolerance: number[]
  maxValueDiffForeign: number
  maxValueDiffBase: number
  maxComponentsDiff: number
  rows: OrderRow[]
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000

/**
 * R9. The COUNT is exact: every order the store holds in a selected status must be in IMS, except those
 * a fixture declares known to fail, which must NOT be (a probe that imports proves nothing). The VALUE is
 * per order: the imported total equals the total WooCommerce stated, in the order's currency and again
 * in GBP at the seeded rate, and the order's own parts add up to its total, each within `tolerance`.
 */
export function assessR9(input: {
  store: readonly StoreOrderFact[]
  imported: readonly ImportedOrderFact[]
  selectedStatuses: readonly string[]
  tolerance?: number
  allocation?: ReadonlyMap<number, AllocationFact>
  /** External order ids that have a durable retry row (the pending-FX queue). A selected order that did not import must have one, or the stamp strands it. */
  retryRecorded?: ReadonlySet<number>
}): R9Result {
  const tolerance = input.tolerance ?? R9_VALUE_TOLERANCE
  const failures: string[] = []
  const byId = new Map(input.imported.map((fact) => [fact.externalOrderId, fact]))
  const selected = input.store.filter((order) => input.selectedStatuses.includes(order.status))
  const selectedIds = new Set(selected.map((order) => order.id))

  // THE REQUIRED COUNT IS EVERY ORDER IN A SELECTED STATUS. No order is excused from it: one that is not in
  // IMS fails R9 whether or not a retry row exists, because the stamp moves the cursor past it regardless.
  const missing = selected.filter((order) => !byId.has(order.id)).map((order) => order.id)
  const missingWithRetryRow = missing.filter((id) => input.retryRecorded?.has(id) ?? false)
  const missingWithoutRetryRow = missing.filter((id) => !(input.retryRecorded?.has(id) ?? false))
  const importedFromAbandonedStatus = input.imported.filter((fact) => !selectedIds.has(fact.externalOrderId)).map((fact) => fact.externalOrderId)

  const rows: OrderRow[] = []
  const overTolerance: number[] = []
  let maxForeign = 0
  let maxBase = 0
  let maxComponents = 0
  for (const order of input.store) {
    const fact = byId.get(order.id)
    const alloc = input.allocation?.get(order.id)
    const wcTotal = Number(order.total)
    if (!fact) {
      rows.push({
        externalOrderId: order.id,
        status: order.status,
        currency: order.currency,
        expectation: order.expectation,
        outcome: 'not-imported',
        wcTotal,
        importedTotalForeign: null,
        valueDiffForeign: null,
        valueDiffBase: null,
        componentsDiffForeign: null,
        withinTolerance: null,
        imsStatus: null,
        noProductLines: 0,
        shortLines: 0,
        shortQty: 0,
        retryRecorded: input.selectedStatuses.includes(order.status) ? (input.retryRecorded?.has(order.id) ?? false) : null,
        reason: !input.selectedStatuses.includes(order.status)
          ? `status ${order.status} is not selected: abandoned by decision, never asked for`
          : `MISSING from IMS; recovery fact: ${input.retryRecorded?.has(order.id) ? 'a durable retry row is recorded (the pending-FX queue), which does NOT make the count right' : 'NO durable retry row: nothing would bring it back after the stamp'}`,
      })
      continue
    }
    const diffForeign = round4(Math.abs(fact.totalForeign - wcTotal))
    const diffBase = round4(Math.abs(fact.totalBase - wcTotal / order.fxPerGbp))
    // The order's own parts: line nets + tax + shipping - order-level discount must be its total.
    const components = fact.lineTotalForeignSum + fact.taxForeign + fact.shippingForeign - fact.orderLevelDiscountForeign
    const componentsDiff = round4(Math.abs(components - fact.totalForeign))
    const within = diffForeign <= tolerance && diffBase <= tolerance && componentsDiff <= tolerance
    if (!within) overTolerance.push(order.id)
    maxForeign = Math.max(maxForeign, diffForeign)
    maxBase = Math.max(maxBase, diffBase)
    maxComponents = Math.max(maxComponents, componentsDiff)
    rows.push({
      externalOrderId: order.id,
      status: order.status,
      currency: order.currency,
      expectation: order.expectation,
      outcome: 'imported',
      wcTotal,
      importedTotalForeign: fact.totalForeign,
      valueDiffForeign: diffForeign,
      valueDiffBase: diffBase,
      componentsDiffForeign: componentsDiff,
      withinTolerance: within,
      imsStatus: alloc?.imsStatus ?? fact.status,
      noProductLines: alloc?.noProductLines ?? fact.linesWithoutProduct,
      shortLines: alloc?.shortLines ?? 0,
      shortQty: alloc?.shortQty ?? 0,
      retryRecorded: null,
    })
  }

  if (missing.length > 0) failures.push(`${missing.length} order(s) in the selected statuses are not in IMS: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''} (durable retry row recorded for ${missingWithRetryRow.length}, none for ${missingWithoutRetryRow.length}; a real pass would stamp completion over them)`)
  if (importedFromAbandonedStatus.length > 0) failures.push(`${importedFromAbandonedStatus.length} order(s) outside the selected statuses are in IMS: ${importedFromAbandonedStatus.join(', ')}`)
  if (overTolerance.length > 0) failures.push(`${overTolerance.length} order(s) differ from WooCommerce by more than ${tolerance}: ${overTolerance.slice(0, 10).join(', ')}`)
  if (selected.length === 0) failures.push('the store holds no order in any selected status, so the count proves nothing')

  return {
    assessment: { ok: failures.length === 0, failures },
    expectedCount: selected.length,
    importedCount: input.imported.length,
    missing,
    missingWithRetryRow,
    missingWithoutRetryRow,
    importedFromAbandonedStatus,
    overTolerance,
    maxValueDiffForeign: maxForeign,
    maxValueDiffBase: maxBase,
    maxComponentsDiff: maxComponents,
    rows,
  }
}

export type StockRowFact = { productId: string; sku: string; warehouseId: string; reservedQty: number; allocationSum: number }

export type R4Result = { assessment: Assessment; rowsChecked: number; rowsWithReservations: number; worstDiff: number; mismatches: Array<{ sku: string; reservedQty: number; allocationSum: number }> }

/** R4: StockLevel.reservedQty equals the sum of OrderAllocation.qty, per stock row, within the tolerance. */
export function assessR4(rows: readonly StockRowFact[], tolerance = R4_QUANTITY_TOLERANCE): R4Result {
  const mismatches = rows
    .filter((row) => Math.abs(row.reservedQty - row.allocationSum) > tolerance)
    .map((row) => ({ sku: row.sku, reservedQty: row.reservedQty, allocationSum: row.allocationSum }))
  const failures: string[] = []
  const withReservations = rows.filter((row) => row.reservedQty > 0 || row.allocationSum > 0).length
  if (mismatches.length > 0) failures.push(`${mismatches.length} stock row(s) where reservedQty differs from the allocation sum: ${mismatches.map((m) => `${m.sku} ${m.reservedQty} vs ${m.allocationSum}`).join('; ')}`)
  if (rows.length === 0) failures.push('no stock rows were read, so R4 proves nothing')
  if (rows.length > 0 && withReservations === 0) failures.push('no stock row holds any reservation, so R4 examined nothing (the import allocated nothing)')
  return { assessment: { ok: failures.length === 0, failures }, rowsChecked: rows.length, rowsWithReservations: withReservations, worstDiff: rows.reduce((worst, row) => Math.max(worst, Math.abs(row.reservedQty - row.allocationSum)), 0), mismatches }
}

export type RequestFact = { method: string; path: string; modelled: boolean; status: number; authenticated: boolean }

export type ReadOnlyResult = {
  assessment: Assessment
  totalRequests: number
  byRoute: Record<string, number>
  nonGet: RequestFact[]
  unmodelled: RequestFact[]
  unauthenticated: number
  holdRefusals: Record<string, number | null>
}

/**
 * READ-ONLY. Every request the store saw was a GET (or HEAD), the store modelled every route the import
 * used, every request carried the credentials, and the outbound-write hold recorded no refusal (a refusal
 * would mean the import TRIED to write and was stopped, which this assessor treats as a write attempt).
 */
export function assessReadOnly(input: { requests: readonly RequestFact[]; holdRefusals: Record<string, number | null> }): ReadOnlyResult {
  const byRoute: Record<string, number> = {}
  for (const request of input.requests) {
    const key = `${request.method} ${request.path.replace(/\/\d+(?=\/|$)/g, '/{id}')}`
    byRoute[key] = (byRoute[key] ?? 0) + 1
  }
  const nonGet = input.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD')
  const unmodelled = input.requests.filter((r) => !r.modelled)
  const unauthenticated = input.requests.filter((r) => !r.authenticated).length
  const failures: string[] = []
  if (input.requests.length === 0) failures.push('the store saw no request at all, so "no write reached it" proves nothing')
  if (nonGet.length > 0) failures.push(`${nonGet.length} non-GET request(s) reached the store: ${nonGet.slice(0, 5).map((r) => `${r.method} ${r.path}`).join(', ')}`)
  if (unmodelled.length > 0) failures.push(`${unmodelled.length} request(s) were for routes the fake does not model: ${[...new Set(unmodelled.map((r) => `${r.method} ${r.path}`))].slice(0, 5).join(', ')}`)
  if (unauthenticated > 0) failures.push(`${unauthenticated} request(s) did not carry the store credentials`)
  for (const [connector, count] of Object.entries(input.holdRefusals)) {
    if (count === null) failures.push(`the outbound-write hold's refusal count for ${connector} was unavailable`)
    else if (count > 0) failures.push(`the outbound-write hold refused ${count} write(s) for ${connector}: the import tried to write`)
  }
  return { assessment: { ok: failures.length === 0, failures }, totalRequests: input.requests.length, byRoute, nonGet, unmodelled, unauthenticated, holdRefusals: input.holdRefusals }
}

export type StampFacts = { completed: string | null; cursor: string | null }

/** A rehearsal pass leaves the stamp exactly as it found it: absent. */
export function assessNoStampAfterRehearsal(input: { before: StampFacts; after: StampFacts; stampedFlag: boolean }): Assessment {
  const failures: string[] = []
  if (input.before.completed !== null || input.before.cursor !== null) failures.push('precondition failed: a stamp already existed before the rehearsal pass, so it cannot show the pass left none')
  if (input.stampedFlag) failures.push('the pass reports that it stamped completion')
  if (input.after.completed !== null) failures.push(`wc_initial_import_completed was written (${input.after.completed}) by a rehearsal pass`)
  if (input.after.cursor !== null) failures.push(`last_wc_order_sync_at was written (${input.after.cursor}) by a rehearsal pass`)
  return { ok: failures.length === 0, failures }
}

/** A real pass judged complete stamps both keys. */
export function assessRealStamp(input: { before: StampFacts; after: StampFacts; stampedFlag: boolean; outcome: string }): Assessment {
  const failures: string[] = []
  if (input.outcome !== 'complete') failures.push(`the real pass ended ${input.outcome}, not complete`)
  if (input.before.completed !== null) failures.push('precondition failed: the stamp was already set before the real pass')
  if (!input.stampedFlag) failures.push('the real pass reports that it did not stamp')
  if (input.after.completed !== 'true') failures.push(`wc_initial_import_completed is ${JSON.stringify(input.after.completed)} after the real pass, not "true"`)
  if (input.after.cursor === null || Number.isNaN(Date.parse(input.after.cursor))) failures.push(`last_wc_order_sync_at is ${JSON.stringify(input.after.cursor)} after the real pass, not a timestamp`)
  return { ok: failures.length === 0, failures }
}

export type PassFacts = {
  outcome: string
  imported: number
  skipped: number
  errors: string[]
  unrecordedRefusals: number
  statuses: string[]
}

/** The pass must call itself complete, with no unrecorded refusal and no per-order error: an error is an order that did not import. */
export function assessPassComplete(pass: PassFacts): Assessment {
  const failures: string[] = []
  if (pass.outcome !== 'complete') failures.push(`the pass ended ${pass.outcome}, not complete`)
  if (pass.unrecordedRefusals > 0) failures.push(`${pass.unrecordedRefusals} refusal(s) could not be recorded`)
  if (pass.errors.length > 0) failures.push(`${pass.errors.length} per-order error(s): ${pass.errors.slice(0, 3).join(' | ')}`)
  return { ok: failures.length === 0, failures }
}

/** Activity-log actions the import writes when it HOLDS or cannot queue a sales invoice. */
export const HELD_INVOICE_ACTIONS = [
  'wc_invoice_tax_does_not_reconcile',
  'wc_invoice_eu_vat_treatment_refused',
  'wc_invoice_reverse_charge_swap_not_set',
  'wc_store_credit_invoice_withheld',
  'sales_invoice_not_queued',
  'sales_invoice_accounting_queue_failed',
] as const

/** Activity-log actions the import writes when it uses a tax rate other than the one WooCommerce charged. */
export const SUBSTITUTED_TAX_ACTIONS = ['wc_tax_rate_unmapped', 'wc_tax_rate_unresolvable', 'tax_rate_fallback'] as const

/** An invoice waiting for its WooCommerce invoice number is released on its own once the number exists: reported, never RED. */
export const INVOICE_AWAITING_NUMBER_ACTION = 'sales_invoice_number_unavailable'

/** The exceptions-row gate the import records for a store-credit order whose invoice is parked without a number: IMS never releases it. */
export const STORE_CREDIT_NOT_RELEASABLE_GATE = 'SC_HELD_INVOICE_NOT_RELEASABLE'

export const STORE_CREDIT_NOT_RELEASABLE_GUIDANCE = withLedgerCheck(
  'IMS will NOT release these invoices, even once WooCommerce numbers the order: post each by hand in the accounting system once the number exists, with the store credit settled, and mark its sync row handled on Sync > Sync exceptions.',
)

export type TaxLogFact = { action: string; externalOrderId: number | null; externalTaxRateId: number | null }

export type InvoiceTaxResult = { assessment: Assessment; heldOrders: number[]; substitutedRateIds: number[]; substitutedOrders: number[]; awaitingNumber: number[]; notReleasable: number[]; expected: number }

/**
 * A rehearsal in which invoices are held, or IMS's own rate stands in for the store's, is not a clean rehearsal even though every order imported
 * with the right total. Only what a fixture DECLARES is excused (the synthetic store holds one deliberately unmapped order); a recording declares nothing.
 */
export function assessInvoicesAndTaxRates(input: {
  logs: readonly TaxLogFact[]
  ordersExamined: number
  /** `<action>:<external order id>` of the holds a fixture declares. */
  expectedHolds?: ReadonlySet<string>
  /** WooCommerce rate ids a fixture declares unmapped. */
  expectedUnmappedRateIds?: ReadonlySet<number>
}): InvoiceTaxResult {
  const unique = (values: Array<number | null>): number[] => [...new Set(values.filter((v): v is number => v !== null))].sort((a, b) => a - b)
  const isHeld = (action: string) => (HELD_INVOICE_ACTIONS as readonly string[]).includes(action)
  const isSubstituted = (action: string) => (SUBSTITUTED_TAX_ACTIONS as readonly string[]).includes(action)
  const excused = (log: TaxLogFact) =>
    (isHeld(log.action) && log.externalOrderId !== null && (input.expectedHolds?.has(`${log.action}:${log.externalOrderId}`) ?? false))
    || (log.action === 'wc_tax_rate_unmapped' && log.externalTaxRateId !== null && (input.expectedUnmappedRateIds?.has(log.externalTaxRateId) ?? false))
  const relevant = input.logs.filter((log) => isHeld(log.action) || isSubstituted(log.action))
  const bad = relevant.filter((log) => !excused(log))
  const failures: string[] = []
  if (input.ordersExamined === 0) failures.push('no imported order was examined, so "none was held" proves nothing')
  for (const action of [...new Set(bad.map((log) => log.action))].sort()) {
    const of = bad.filter((log) => log.action === action)
    const orders = unique(of.map((log) => log.externalOrderId))
    const rates = unique(of.map((log) => log.externalTaxRateId))
    const named = [
      orders.length > 0 ? `order(s) ${orders.slice(0, 10).join(', ')}${orders.length > 10 ? ', ...' : ''}` : '',
      rates.length > 0 ? `WooCommerce tax rate id(s) ${rates.join(', ')}` : '',
    ].filter(Boolean).join('; ')
    failures.push(`${isHeld(action) ? 'invoice held or not queued' : 'tax rate substituted'} (${action}), ${of.length} time(s)${named ? `: ${named}` : ''}`)
  }
  // A store-credit order without a number is parked for good. The exceptions row says so with settlement on; with it off only the withheld log does.
  const ordersWith = (action: string) => unique(input.logs.filter((log) => log.action === action).map((log) => log.externalOrderId))
  const awaiting = ordersWith(INVOICE_AWAITING_NUMBER_ACTION)
  const withheld = new Set(ordersWith('wc_store_credit_invoice_withheld'))
  const notReleasable = unique([...ordersWith(STORE_CREDIT_NOT_RELEASABLE_GATE), ...awaiting.filter((id) => withheld.has(id))])
  if (notReleasable.length > 0) failures.push(`invoice held for good: store credit and no invoice number, order(s) ${notReleasable.slice(0, 10).join(', ')}${notReleasable.length > 10 ? ', ...' : ''}. ${STORE_CREDIT_NOT_RELEASABLE_GUIDANCE}`)
  return {
    assessment: { ok: failures.length === 0, failures },
    heldOrders: unique([...bad.filter((log) => isHeld(log.action)).map((log) => log.externalOrderId), ...notReleasable]),
    substitutedRateIds: unique(bad.filter((log) => isSubstituted(log.action)).map((log) => log.externalTaxRateId)),
    substitutedOrders: unique(bad.filter((log) => isSubstituted(log.action)).map((log) => log.externalOrderId)),
    awaitingNumber: awaiting.filter((id) => !notReleasable.includes(id)),
    notReleasable,
    expected: relevant.length - bad.length,
  }
}

/** One `--tax-map` entry: how the throwaway database maps one recorded WooCommerce rate id, with the store's own description of that rate. */
export type TaxMapEntry = {
  externalTaxRateId: string
  imsRateName: string
  /** Given: the IMS rate is created when the seed does not hold it (and must agree with it when it does). */
  ratePct?: number
  accountingTaxType?: string
  /** Absent: the file does not say. null: the file says the rate has none. */
  reportingCategory?: string | null
  schemePostingTaxType?: string | null
  reverseCharge?: boolean
  externalName: string
  externalCountry: string | null
  externalRatePct: string
  externalClass: string | null
}

const TAX_MAP_KEYS = ['name', 'ratePct', 'accountingTaxType', 'reportingCategory', 'schemePostingTaxType', 'reverseCharge']

const isSchemeCategoryValue = (value: unknown): boolean => (SCHEME_CATEGORIES as readonly unknown[]).includes(value)

/** Why the tax fields of one IMS rate contradict each other, or null. Judged on what is KNOWN: an absent field (undefined) contradicts nothing. */
export function taxMapContradiction(rate: { ratePct?: number; accountingTaxType?: string | null; reportingCategory?: string | null; schemePostingTaxType?: string | null; reverseCharge?: boolean }): string | null {
  const scheme = isSchemeCategoryValue(rate.reportingCategory)
  const posting = rate.schemePostingTaxType ?? null
  if (scheme && posting === null) return `"reportingCategory" ${rate.reportingCategory} is a scheme rate and needs a "schemePostingTaxType"`
  if (!scheme && posting !== null) return `a "schemePostingTaxType" needs a "reportingCategory" of ${SCHEME_CATEGORIES.join(' or ')}`
  if (posting !== null && posting === rate.accountingTaxType) return '"schemePostingTaxType" is the charged "accountingTaxType"; a scheme rate posts on the zero-rated type'
  if (scheme && rate.ratePct === 0) return 'a scheme rate charges VAT, but the rate is 0%'
  if (scheme && rate.reverseCharge === true) return 'a scheme rate cannot also be "reverseCharge"'
  if (rate.reportingCategory === 'REVERSE_CHARGE' && rate.reverseCharge === false) return '"reportingCategory" REVERSE_CHARGE contradicts "reverseCharge": false'
  return null
}

/** Parse a `--tax-map` file, `{"<WooCommerce rate id>": {"name": "<IMS rate>", "ratePct"?: 20, "accountingTaxType"?: "...", "reportingCategory"?: ..., "schemePostingTaxType"?: ..., "reverseCharge"?: ...}}`, against the recorded tax table. Throws on anything else. */
export function parseTaxMap(value: unknown, recordedRates: ReadonlyArray<{ id: number; name: string; country: string; rate: string; class: string }>): TaxMapEntry[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`the tax map must be an object of WooCommerce rate id to {${TAX_MAP_KEYS.join(', ')}}`)
  const entries = Object.entries(value as Record<string, unknown>).map(([id, raw]) => {
    const rate = recordedRates.find((r) => String(r.id) === id)
    if (!rate) throw new Error(`the tax map names WooCommerce rate id ${id}, which the recording's tax table does not hold`)
    const entry = (raw ?? {}) as { name?: unknown; ratePct?: unknown; accountingTaxType?: unknown; reportingCategory?: unknown; schemePostingTaxType?: unknown; reverseCharge?: unknown }
    const unknown = Object.keys(entry).filter((key) => !TAX_MAP_KEYS.includes(key))
    if (unknown.length > 0) throw new Error(`the tax map entry for rate id ${id} has unknown key(s): ${unknown.join(', ')}`)
    if (typeof entry.name !== 'string' || entry.name.trim() === '') throw new Error(`the tax map entry for rate id ${id} needs a "name"`)
    if (entry.ratePct !== undefined && !(typeof entry.ratePct === 'number' && Number.isFinite(entry.ratePct) && entry.ratePct >= 0 && entry.ratePct < 100)) throw new Error(`the tax map entry for rate id ${id} has a "ratePct" that is not a percentage`)
    if (entry.accountingTaxType !== undefined && (typeof entry.accountingTaxType !== 'string' || entry.accountingTaxType === '')) throw new Error(`the tax map entry for rate id ${id} has an empty or non-text "accountingTaxType"`)
    const categories: readonly unknown[] = [...VAT_REPORTING_CATEGORIES, ...SCHEME_CATEGORIES]
    if (entry.reportingCategory !== undefined && entry.reportingCategory !== null && !categories.includes(entry.reportingCategory)) throw new Error(`the tax map entry for rate id ${id} has an unknown "reportingCategory" ${JSON.stringify(entry.reportingCategory)}; use one of ${categories.join(', ')}, or null for none`)
    const posting = entry.schemePostingTaxType
    if (posting !== undefined && posting !== null && !(typeof posting === 'string' && TAX_TYPE_RE.test(posting) && posting.toUpperCase() !== NO_VAT_TAX_TYPE)) throw new Error(`the tax map entry for rate id ${id} has a "schemePostingTaxType" ${JSON.stringify(posting)} that is not a tax type a scheme sale can post on (or null for none)`)
    if (entry.reverseCharge !== undefined && typeof entry.reverseCharge !== 'boolean') throw new Error(`the tax map entry for rate id ${id} has a "reverseCharge" that is not true or false`)
    return {
      externalTaxRateId: id,
      imsRateName: entry.name,
      ...(entry.ratePct !== undefined ? { ratePct: entry.ratePct as number } : {}),
      ...(entry.accountingTaxType !== undefined ? { accountingTaxType: entry.accountingTaxType as string } : {}),
      ...(entry.reportingCategory !== undefined ? { reportingCategory: entry.reportingCategory as string | null } : {}),
      ...(entry.schemePostingTaxType !== undefined ? { schemePostingTaxType: entry.schemePostingTaxType as string | null } : {}),
      ...(entry.reverseCharge !== undefined ? { reverseCharge: entry.reverseCharge } : {}),
      externalName: rate.name,
      externalCountry: rate.country || null,
      externalRatePct: rate.rate,
      externalClass: rate.class || null,
    }
  })
  // Entries naming one IMS rate write one row, so they must not disagree, and together they must be a possible rate.
  for (const [name, shared] of taxMapByRate(entries)) {
    const ids = shared.entries.map((entry) => entry.externalTaxRateId).join(', ')
    if (shared.conflicts.length > 0) throw new Error(`the tax map entries for rate id(s) ${ids} name the IMS rate "${name}" but disagree on ${shared.conflicts.join(', ')}`)
    const contradiction = taxMapContradiction(shared.fields)
    if (contradiction !== null) throw new Error(`the tax map entry for rate id(s) ${ids} is contradictory: ${contradiction}`)
  }
  return entries
}

type TaxMapRateFields = Pick<TaxMapEntry, 'ratePct' | 'accountingTaxType' | 'reportingCategory' | 'schemePostingTaxType' | 'reverseCharge'>

/** What the file says about each IMS rate it names, over every entry naming it. */
export function taxMapByRate(entries: readonly TaxMapEntry[]): Map<string, { entries: TaxMapEntry[]; fields: TaxMapRateFields; conflicts: string[] }> {
  const out = new Map<string, { entries: TaxMapEntry[]; fields: TaxMapRateFields; conflicts: string[] }>()
  for (const entry of entries) {
    const shared = out.get(entry.imsRateName) ?? { entries: [], fields: {}, conflicts: [] }
    out.set(entry.imsRateName, shared)
    shared.entries.push(entry)
    for (const key of ['ratePct', 'accountingTaxType', 'reportingCategory', 'schemePostingTaxType', 'reverseCharge'] as const) {
      if (entry[key] === undefined) continue
      if (shared.fields[key] !== undefined && shared.fields[key] !== entry[key]) shared.conflicts.push(key)
      else (shared.fields as Record<string, unknown>)[key] = entry[key]
    }
  }
  return out
}

type TaxedLines = ReadonlyArray<{ total_tax?: string; taxes?: ReadonlyArray<{ id?: number; total?: string }> }>
export type TaxMapFindingOrder = {
  id: number
  tax_lines: ReadonlyArray<{ rate_id?: number; tax_total?: string; shipping_tax_total?: string }>
  line_items?: TaxedLines
  shipping_lines?: TaxedLines
  fee_lines?: TaxedLines
  meta_data?: ReadonlyArray<{ key: string; value: unknown }>
}

/** Every WooCommerce rate id an order names where the importer looks for one (its tax lines, the first rate of each item and fee line, every rate of a shipping line), and whether it charged tax there. */
export function orderTaxRateUse(order: TaxMapFindingOrder): Map<number, boolean> {
  const use = new Map<number, boolean>()
  const see = (id: number | undefined, charged: boolean) => { if (typeof id === 'number' && id > 0) use.set(id, charged || (use.get(id) ?? false)) }
  for (const line of order.tax_lines) see(line.rate_id, Number(line.tax_total ?? 0) !== 0 || Number(line.shipping_tax_total ?? 0) !== 0)
  const read = [...[...(order.line_items ?? []), ...(order.fee_lines ?? [])].flatMap((line) => (line.taxes ?? []).slice(0, 1)), ...(order.shipping_lines ?? []).flatMap((line) => line.taxes ?? [])]
  for (const tax of read) see(tax.id, Number(tax.total ?? 0) !== 0)
  return use
}

/** The recorder's own placeholder in a field the EU VAT treatment reads: the order's recorded value was not kept. */
const unkeptPluginRecord = (order: TaxMapFindingOrder): boolean =>
  (order.meta_data ?? []).some((meta) => (meta.key.startsWith('_o3d_ioss_') && meta.key !== '_o3d_ioss_reason' && meta.value === 'redacted'))

/**
 * What the report must say about a `--tax-map` replay's held/queued verdict, for the rates the recorded orders carry: (1) fields the file leaves out, which the
 * verdict could depend on (the replay then ran on the seeded value, or none); (2) rates it marks reverse-charge or scheme, whose verdict also rests on deployment
 * settings the throwaway database has only when `--vat-settings` gives them; (3) scheme orders whose recording did not keep what the storefront plugin wrote.
 * `reverseCharge` can matter for any rate on an order; the scheme fields only where the rate charged tax.
 */
export function taxMapFindings(entries: readonly TaxMapEntry[], orders: readonly TaxMapFindingOrder[], vatSettings?: WooVatSettings): Array<{ code: string; text: string; orders: string[] }> {
  const findings: Array<{ code: string; text: string; orders: string[] }> = []
  const uses = orders.map((order) => ({ order, use: orderTaxRateUse(order) }))
  for (const [name, shared] of taxMapByRate(entries)) {
    for (const entry of shared.entries) {
      const id = Number(entry.externalTaxRateId)
      const onOrder = uses.filter(({ use }) => use.has(id)).map(({ order }) => order)
      const charged = uses.filter(({ use }) => use.get(id) === true).map(({ order }) => order)
      const { reportingCategory, schemePostingTaxType, reverseCharge } = shared.fields
      const missing: string[] = []
      const affected = new Set<number>()
      if (reverseCharge === undefined && onOrder.length > 0) {
        missing.push('reverseCharge')
        for (const order of onOrder) affected.add(order.id)
      }
      if (reportingCategory === undefined && charged.length > 0) {
        missing.push('reportingCategory', ...(schemePostingTaxType === undefined ? ['schemePostingTaxType'] : []))
        for (const order of charged) affected.add(order.id)
      }
      const label = `WooCommerce tax rate id ${entry.externalTaxRateId} (IMS rate "${name}")`
      if (missing.length > 0) {
        findings.push({ code: 'tax-map-fields-missing', text: `${label}: the --tax-map file does not say ${missing.join(', ')}. If the deployment's rate sets any of them, the held or queued verdict of these orders is NOT evidence: add the field(s) and run again.`, orders: [...affected].sort((a, b) => a - b).map(String) })
      }
      const scheme = isSchemeCategoryValue(reportingCategory)
      const proven = new Set((vatSettings?.xeroTaxRates ?? []).map((rate) => rate.taxType))
      const needs = [
        ...(reverseCharge === true && vatSettings?.reverseChargeSalesTaxType === undefined ? ['the reverse-charge sales tax type setting'] : []),
        ...(scheme && vatSettings === undefined ? ['the IOSS and DDP VAT account settings or the stored Xero tax-rate list'] : []),
        ...(scheme && vatSettings !== undefined && typeof schemePostingTaxType === 'string' && !proven.has(schemePostingTaxType) ? [`the scheme posting type ${schemePostingTaxType} in "xeroTaxRates"`] : []),
      ]
      if (needs.length > 0 && onOrder.length > 0) {
        findings.push({ code: 'tax-map-verdict-needs-settings', text: `${label}: the replay's database does not have ${needs.join(' or ')}, so a held invoice on these orders does not show that the deployment would hold it (give them with --vat-settings).`, orders: onOrder.map((order) => String(order.id)) })
      }
      const unkept = scheme ? charged.filter(unkeptPluginRecord) : []
      if (unkept.length > 0) {
        findings.push({ code: 'recording-lacks-plugin-record', text: `${label}: the recording did not keep what the storefront plugin wrote on these orders (an older recording, or a value that is not of the expected shape), so their held verdict is NOT evidence: record the store again.`, orders: unkept.map((order) => String(order.id)) })
      }
    }
  }
  return findings
}

/** The second pass imports nothing and creates nothing. */
export function assessIdempotency(input: { first: PassFacts; second: PassFacts; ordersAfterFirst: number; ordersAfterSecond: number; linesAfterFirst: number; linesAfterSecond: number }): Assessment {
  const failures: string[] = []
  if (input.first.imported <= 0) failures.push('precondition failed: the first pass imported nothing, so a second pass importing nothing proves nothing')
  if (input.second.imported !== 0) failures.push(`the second pass imported ${input.second.imported} order(s); it must import none`)
  if (input.ordersAfterSecond !== input.ordersAfterFirst) failures.push(`sales orders went from ${input.ordersAfterFirst} to ${input.ordersAfterSecond}`)
  if (input.linesAfterSecond !== input.linesAfterFirst) failures.push(`sales order lines went from ${input.linesAfterFirst} to ${input.linesAfterSecond}`)
  if (input.second.skipped < input.first.imported) failures.push(`the second pass skipped ${input.second.skipped} order(s) as already imported but the first imported ${input.first.imported}`)
  if (input.second.errors.length > 0) failures.push(`the second pass reported ${input.second.errors.length} error(s): ${input.second.errors.slice(0, 3).join(' | ')}`)
  return { ok: failures.length === 0, failures }
}

/** The resolved status list the Sync page prints must equal the owner decision. */
export function assessStatusSelection(resolved: readonly string[], decided: readonly string[] = DECIDED_IMPORT_STATUSES): Assessment {
  const failures: string[] = []
  const a = [...resolved].sort()
  const b = [...decided].sort()
  if (a.join(',') !== b.join(',')) failures.push(`the resolved status list is [${a.join(', ')}], the owner decision is [${b.join(', ')}]`)
  for (const abandoned of ABANDONED_STATUSES) if (resolved.includes(abandoned)) failures.push(`the resolved list includes ${abandoned}, which the owner decision abandons`)
  return { ok: failures.length === 0, failures }
}

/** The IMS order statuses the backorder allocator and the reallocation sweep act on (lib/fulfillment/reallocation-sweep-selection.ts). */
export const STOCK_LANDING_ELIGIBLE_STATUSES = ['PROCESSING', 'ALLOCATED'] as const

export type LandingFacts = {
  /** Order numbers of imported orders with at least one product line short of stock, at each stage. */
  beforeLanding: string[]
  afterLandingBeforeTrigger: string[]
  afterBackorderAllocator: string[]
  afterSweep: string[]
  /** IMS status of every order that was waiting before the stock landed. */
  statusByOrder: Record<string, string>
}

export type LandingAssessment = {
  assessment: Assessment
  /** Waiting orders in a status neither mechanism looks at: they stay unallocated after the stock lands. */
  notPickedUp: Array<{ orderNumber: string; imsStatus: string }>
  pickedUp: string[]
}

/**
 * OD-4. Orders that could not be allocated at import must become allocated when stock lands. Recorded
 * stage by stage because the stages are different mechanisms: stock on the shelf alone allocates nothing;
 * the event-driven backorder allocator picks up the SKUs it is told about; the cron sweep picks up the rest.
 * Both look only at PROCESSING and ALLOCATED orders, so a waiting order in another status (ON_HOLD,
 * PENDING) is NOT picked up: that is reported as `notPickedUp`, never hidden, and it does not fail the
 * step, because it is what the application does today; it is the finding the owner needs to see.
 */
export function assessLanding(input: LandingFacts): LandingAssessment {
  const failures: string[] = []
  const eligible = (order: string): boolean => (STOCK_LANDING_ELIGIBLE_STATUSES as readonly string[]).includes(input.statusByOrder[order] ?? '')
  const waitingEligible = input.beforeLanding.filter(eligible)
  if (waitingEligible.length === 0) failures.push('precondition failed: no PROCESSING/ALLOCATED order was waiting for stock before it landed, so nothing was proved')
  const allocatedByBareLanding = input.beforeLanding.filter((order) => !input.afterLandingBeforeTrigger.includes(order))
  if (allocatedByBareLanding.length > 0) failures.push(`stock landing alone allocated ${allocatedByBareLanding.length} order(s) without any trigger (the stages below would then prove nothing): ${allocatedByBareLanding.slice(0, 5).join(', ')}`)
  const stuck = waitingEligible.filter((order) => input.afterSweep.includes(order))
  if (stuck.length > 0) failures.push(`${stuck.length} PROCESSING/ALLOCATED order(s) are still waiting after the stock landed and both mechanisms ran: ${stuck.slice(0, 8).join(', ')}`)
  const pickedUp = input.beforeLanding.filter((order) => !input.afterSweep.includes(order))
  const notPickedUp = input.beforeLanding.filter((order) => !eligible(order) && input.afterSweep.includes(order)).map((orderNumber) => ({ orderNumber, imsStatus: input.statusByOrder[orderNumber] ?? 'unknown' }))
  return { assessment: { ok: failures.length === 0, failures }, notPickedUp, pickedUp }
}

/** Statuses whose short orders the backorder allocator and the sweep allocate when stock lands. */
export const EXPECTED_TO_ALLOCATE_STATUSES = ['PROCESSING', 'ALLOCATED'] as const
/** Statuses that are NOT allocated when stock lands, by the product's current design (o3d-zjsb5.36 tracks whether that is right). */
export const NOT_EXPECTED_TO_ALLOCATE_STATUSES = ['ON_HOLD', 'PENDING_PAYMENT'] as const
export const NOT_EXPECTED_TO_ALLOCATE_LABEL = 'not expected to allocate (o3d-zjsb5.36)'

export type StillShortRow = { externalOrderId: number; orderNumber: string; imsStatus: string; shortLines: number; shortQty: number }

export type StillShortResult = {
  assessment: Assessment
  ordersExamined: number
  expectedToAllocateStillShort: StillShortRow[]
  notExpectedToAllocate: StillShortRow[]
  unclassified: StillShortRow[]
}

/**
 * AFTER stock landed and both mechanisms ran: every imported order that still has a product line short of
 * stock, by status. Fails if one of a status that IS expected to allocate remains short, or if a short order
 * has a status nobody classified; the ON_HOLD / PENDING_PAYMENT ones are returned as their own named group so
 * a report can never read as if they allocated.
 */
export function assessStillShort(input: { ordersExamined: number; short: readonly StillShortRow[] }): StillShortResult {
  const expected = (EXPECTED_TO_ALLOCATE_STATUSES as readonly string[])
  const notExpected = (NOT_EXPECTED_TO_ALLOCATE_STATUSES as readonly string[])
  const expectedToAllocateStillShort = input.short.filter((row) => expected.includes(row.imsStatus))
  const notExpectedToAllocate = input.short.filter((row) => notExpected.includes(row.imsStatus))
  const unclassified = input.short.filter((row) => !expected.includes(row.imsStatus) && !notExpected.includes(row.imsStatus))
  const failures: string[] = []
  if (input.ordersExamined === 0) failures.push('no imported order was examined, so "none remains short" proves nothing')
  if (expectedToAllocateStillShort.length > 0) failures.push(`${expectedToAllocateStillShort.length} order(s) of a status expected to allocate are still short after stock landed: ${expectedToAllocateStillShort.slice(0, 8).map((r) => `${r.externalOrderId} (${r.imsStatus})`).join(', ')}`)
  if (unclassified.length > 0) failures.push(`${unclassified.length} short order(s) have a status nobody classified as expected or not expected to allocate: ${unclassified.slice(0, 8).map((r) => `${r.externalOrderId} (${r.imsStatus})`).join(', ')}`)
  return { assessment: { ok: failures.length === 0, failures }, ordersExamined: input.ordersExamined, expectedToAllocateStillShort, notExpectedToAllocate, unclassified }
}

export type DeploymentStatusCheck = { state: 'not-checked' | 'passed' | 'failed'; resolved: string[] | null; reason: string }

/** The reason printed when the deployment's setting was not read. Never a pass. */
export const DEPLOYMENT_STATUSES_NOT_CHECKED_REASON =
  'NOT CHECKED: a fresh install defaults to "processing" only, so the intended deployment\'s wc_sync_order_statuses must be checked before D7 is considered satisfied. Re-run with --check-deployment-statuses <env file naming DATABASE_URL> for a read-only check of the actual setting.'

/** The deployment's actual `wc_sync_order_statuses` value (null when the row is absent) judged against the owner decision. */
export function assessDeploymentStatuses(raw: string | null, parse: (raw: string | null | undefined) => string[]): DeploymentStatusCheck {
  const resolved = parse(raw)
  const verdict = assessStatusSelection(resolved)
  return {
    state: verdict.ok ? 'passed' : 'failed',
    resolved,
    reason: verdict.ok
      ? `the deployment's setting resolves to ${resolved.join(', ')}`
      : `${raw === null ? 'no wc_sync_order_statuses row exists, so the default applies: ' : ''}${verdict.failures.join('; ')}`,
  }
}

// ---------------------------------------------------------------------------------------------
// The report.
// ---------------------------------------------------------------------------------------------

export type SideEffects = {
  customersCreated: number
  customerLinksCreated: number
  ordersWithoutCustomer: number
  linesLinkedToProduct: number
  linesWithoutProduct: number
  ordersWithTaxRateFallback: number
  /** Rows the import queued for the accounting connector, by `type/status`: queued, not sent. */
  accountingQueue: Record<string, number>
  stockSyncJobs: number
  integrationOutbox: number
  emailOutbox: number
  /** Imported orders WooCommerce says are paid, the local receipts the import wrote for them, and the paid orders with none. */
  paidOrders: number
  receiptsCreated: number
  paidOrdersWithoutReceipt: number
}

export type WooImportReport = {
  schemaVersion: 1
  tool: 'rehearse-woo-import'
  runId: string
  verdict: 'GREEN' | 'RED'
  exitCode: RehearsalExitCode
  startedAt: string
  finishedAt: string
  durationMs: number
  host: { node: string; postgresServer: string | null }
  cluster: { root: string; port: number | null; role: string | null; scramVerified: boolean; database: string }
  store: { kind: 'synthetic-fake' | 'recorded-replay'; bind: string; ordersTotal: number; ordersByStatus: Record<string, number> }
  statuses: { resolved: string[]; decided: string[]; abandoned: string[] }
  tallies: {
    fetchedFromStore: number | null
    importedFirstPass: number | null
    skippedFirstPass: number | null
    errorsFirstPass: number | null
    importedSecondPass: number | null
    ordersInIms: number | null
    abandonedByStatus: number | null
  }
  r9: { expectedCount: number; importedCount: number; missing: number[]; missingWithRetryRow: number[]; maxValueDiffForeign: number; maxValueDiffBase: number; maxComponentsDiff: number; tolerance: number } | null
  r4: { rowsChecked: number; rowsWithReservations: number; worstDiff: number; tolerance: number; afterLanding: { rowsChecked: number; worstDiff: number } | null } | null
  orders: OrderRow[]
  skippedWithReason: Array<{ externalOrderId: number; reason: string }>
  /** Imported orders that could not be fully allocated at import, and what became of them when stock landed. */
  unallocatable: Array<{
    externalOrderId: number
    orderNumber: string
    imsStatus: string
    noProductLines: number
    shortLines: number
    shortQty: number
    afterLanding: 'allocated-when-stock-landed' | 'still-waiting' | 'never-allocatable-lines-without-product' | 'not-run'
  }>
  /** What the first pass left in IMS beyond orders and allocations: customers, product links, and rows queued for connectors (queued, never sent). */
  sideEffects: SideEffects | null
  /** Things the owner must read that do not make the run RED. */
  findings: Array<{ code: string; text: string; orders: string[] }>
  /** After stock landed and both mechanisms ran: orders still short, by status. */
  stillShortAfterLanding: { ordersExamined: number; expectedToAllocate: StillShortRow[]; notExpectedToAllocate: StillShortRow[]; unclassified: StillShortRow[] } | null
  /** The deployment's actual status selection. `not-checked` is never a pass. */
  deployment: DeploymentStatusCheck
  landing: LandingFacts | null
  stamp: { afterRehearsal: StampFacts | null; afterRealPass: StampFacts | null }
  readOnly: { totalRequests: number; byRoute: Record<string, number>; nonGetRequests: number; unmodelledRequests: number; holdRefusals: Record<string, number | null> } | null
  steps: StepResult[]
  teardown: TeardownResult | null
  notes: string[]
  interrupted: string | null
  /** Recorded-store mode only: the answer to each point the synthetic rehearsal could not verify, with counts and no personal data. */
  recorded?: RecordedEvidence | null
}

export type EvidenceFacts = Record<string, number | string | boolean | null | Record<string, number> | Record<string, Record<string, number>> | string[]>
export type RecordedEvidencePoint = {
  point: number
  title: string
  /** `verified`: the recorded store answered it. `partly`: answered for what was recorded, with a stated limit. `not-verifiable-here`: the replay cannot reach it (said, never a pass). */
  verdict: 'verified' | 'partly' | 'not-verifiable-here'
  facts: EvidenceFacts
  note: string
}
export type RecordedEvidence = { recordedAt: string; method: string; points: RecordedEvidencePoint[] }

export function wooImportExitCode(steps: readonly StepResult[], teardown: TeardownResult | null, interrupted: string | null = null): RehearsalExitCode {
  if (teardown !== null && teardownIncomplete(teardown)) return WOO_IMPORT_EXIT.TEARDOWN_INCOMPLETE
  if (interrupted !== null || isRed(steps)) return WOO_IMPORT_EXIT.RED
  return WOO_IMPORT_EXIT.OK
}

export function buildWooImportReport(input: Omit<WooImportReport, 'schemaVersion' | 'tool' | 'verdict' | 'exitCode' | 'durationMs'>): WooImportReport {
  const exitCode = wooImportExitCode(input.steps, input.teardown, input.interrupted)
  return {
    schemaVersion: 1,
    tool: 'rehearse-woo-import',
    verdict: exitCode === WOO_IMPORT_EXIT.OK ? 'GREEN' : 'RED',
    exitCode,
    durationMs: Date.parse(input.finishedAt) - Date.parse(input.startedAt),
    ...input,
  }
}

const cell = (value: unknown): string => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')

export function renderWooImportMarkdown(report: WooImportReport): string {
  const lines: string[] = []
  lines.push(`# WooCommerce initial-import rehearsal: ${report.verdict}`)
  lines.push('')
  lines.push(`Run ${report.runId}, exit code ${report.exitCode}, ${report.startedAt} to ${report.finishedAt} (${report.durationMs} ms).`)
  lines.push('')
  lines.push(`> ${REHEARSAL_NOT_PROVEN_STATEMENT}`)
  lines.push('')
  if (report.recorded) {
    lines.push('> This run REPLAYED a recording of the real store (not the synthetic fixtures): the Recorded-store evidence section says, point by point, what that settles and what it does not.')
    lines.push('')
  }
  lines.push(`> ${REHEARSAL_STAMP_STATEMENT}`)
  lines.push('')
  lines.push('## Steps')
  lines.push('')
  lines.push('| Step | Result | Detail |')
  lines.push('| --- | --- | --- |')
  for (const step of report.steps) lines.push(`| ${cell(step.title)} | ${step.status.toUpperCase()}${step.required ? '' : ' (optional)'} | ${cell(step.reason ?? '')} |`)
  lines.push('')
  lines.push('## Status selection')
  lines.push('')
  lines.push(`Resolved list (SIMULATED: the rehearsal configured it itself; this is not your deployment's setting): ${report.statuses.resolved.join(', ') || '(none)'}.`)
  lines.push(`Owner decision: ${report.statuses.decided.join(', ')}. Abandoned on purpose: ${report.statuses.abandoned.join(', ')}.`)
  lines.push('')
  lines.push(`Status selection check 1 (SIMULATED: the rehearsal configured this list itself): ${report.statuses.resolved.join(', ') || '(none)'}.`)
  lines.push(`Status selection check 2 (the deployment's actual setting): **${report.deployment.state === 'not-checked' ? 'NOT CHECKED' : report.deployment.state.toUpperCase()}**. ${report.deployment.reason}`)
  lines.push('')
  lines.push('## Tallies')
  lines.push('')
  lines.push('| Measure | Value |')
  lines.push('| --- | --- |')
  for (const [key, value] of Object.entries(report.tallies)) lines.push(`| ${key} | ${value === null ? 'n/a' : value} |`)
  lines.push('')
  if (report.r9) {
    lines.push('## R9: orders')
    lines.push('')
    lines.push(`Expected in the selected statuses: ${report.r9.expectedCount}; imported: ${report.r9.importedCount}; missing: ${report.r9.missing.length} (of which a durable retry row is recorded for ${report.r9.missingWithRetryRow.length}; a retry row is a recovery fact and does not satisfy the count).`)
    lines.push(`Worst difference to WooCommerce: ${report.r9.maxValueDiffForeign} (order currency), ${report.r9.maxValueDiffBase} (GBP), ${report.r9.maxComponentsDiff} (parts vs total); tolerance ${report.r9.tolerance}.`)
    lines.push('')
  }
  if (report.r4) {
    lines.push('## R4: reservations')
    lines.push('')
    lines.push(`${report.r4.rowsChecked} stock row(s) checked, ${report.r4.rowsWithReservations} with reservations; worst |reserved - allocated| ${report.r4.worstDiff} (tolerance ${report.r4.tolerance}).${report.r4.afterLanding ? ` After stock landed: ${report.r4.afterLanding.rowsChecked} row(s), worst ${report.r4.afterLanding.worstDiff}.` : ''}`)
    lines.push('')
  }
  lines.push('## Skipped with reason')
  lines.push('')
  if (report.skippedWithReason.length === 0) lines.push('None.')
  else {
    lines.push('| Order | Reason |')
    lines.push('| --- | --- |')
    for (const row of report.skippedWithReason) lines.push(`| ${row.externalOrderId} | ${cell(row.reason)} |`)
  }
  lines.push('')
  lines.push('## Imported but not (fully) allocatable')
  lines.push('')
  if (report.unallocatable.length === 0) lines.push('None.')
  else {
    lines.push('Lines without a product link (a SKU IMS does not hold, a line with no SKU, a fee) can never be allocated. Lines with a product that are short of stock wait for it.')
    lines.push('')
    lines.push('| Order | IMS status | Lines without a product | Lines short of stock | Quantity short | After stock landed |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const row of report.unallocatable) lines.push(`| ${row.externalOrderId} | ${cell(row.imsStatus)} | ${row.noProductLines} | ${row.shortLines} | ${row.shortQty} | ${row.afterLanding} |`)
  }
  lines.push('')
  if (report.findings.length > 0) {
    lines.push('## Findings (do not fail the run; read them)')
    lines.push('')
    for (const finding of report.findings) lines.push(`- **${finding.code}**: ${cell(finding.text)}${finding.orders.length > 0 ? ` Orders: ${finding.orders.slice(0, 20).join(', ')}${finding.orders.length > 20 ? ', ...' : ''}.` : ''}`)
    lines.push('')
  }
  if (report.stillShortAfterLanding) {
    const sh = report.stillShortAfterLanding
    lines.push('## Still short after stock landed')
    lines.push('')
    lines.push(`${sh.ordersExamined} imported order(s) examined. Of a status expected to allocate and still short: ${sh.expectedToAllocate.length}. Unclassified: ${sh.unclassified.length}.`)
    lines.push('')
    lines.push(`**${NOT_EXPECTED_TO_ALLOCATE_LABEL}: ${sh.notExpectedToAllocate.length} order(s), still unallocated and NOT allocated by the stock landing:**`)
    lines.push('')
    if (sh.notExpectedToAllocate.length === 0) lines.push('None.')
    else {
      lines.push('| Order | IMS status | Lines short | Quantity short |')
      lines.push('| --- | --- | --- | --- |')
      for (const row of sh.notExpectedToAllocate) lines.push(`| ${row.externalOrderId} | ${row.imsStatus} | ${row.shortLines} | ${row.shortQty} |`)
    }
    lines.push('')
  }
  if (report.landing) {
    lines.push('## OD-4 (PROCESSING and ALLOCATED orders only): stock lands after the import')
    lines.push('')
    lines.push(`Waiting before stock landed: ${report.landing.beforeLanding.length}. After stock landed, before anything was triggered: ${report.landing.afterLandingBeforeTrigger.length}. After the backorder allocator: ${report.landing.afterBackorderAllocator.length}. After the cron sweep: ${report.landing.afterSweep.length}.`)
    lines.push('')
  }
  if (report.sideEffects) {
    const e = report.sideEffects
    lines.push('## What the first pass left behind besides orders')
    lines.push('')
    lines.push(`Customers created: ${e.customersCreated} (links to WooCommerce customers: ${e.customerLinksCreated}); orders with no customer: ${e.ordersWithoutCustomer}. Lines linked to a product by SKU: ${e.linesLinkedToProduct}; lines with no product: ${e.linesWithoutProduct}. Orders that used the default tax rate because WooCommerce's rate id was not mapped: ${e.ordersWithTaxRateFallback}.`)
    lines.push(`Queued for connectors, never sent (the outbound-write hold refuses the send): accounting queue ${JSON.stringify(e.accountingQueue)}; stock-sync jobs ${e.stockSyncJobs}; integration outbox ${e.integrationOutbox}; email outbox ${e.emailOutbox}.`)
    lines.push(`Receipts: ${e.paidOrders} paid order(s), ${e.receiptsCreated} local receipt(s) written, ${e.paidOrdersWithoutReceipt} paid order(s) with none.`)
    lines.push(`Receipts: ${e.paidOrders} paid order(s), ${e.receiptsCreated} local receipt(s) written, ${e.paidOrdersWithoutReceipt} paid order(s) with none.`)
    lines.push('')
  }
  if (report.recorded) {
    lines.push('## Recorded-store evidence (the points the synthetic rehearsal left UNVERIFIED)')
    lines.push('')
    lines.push(`Recorded ${report.recorded.recordedAt} by ${report.recorded.method}. Counts only; no personal data is stored or printed.`)
    lines.push('')
    for (const point of report.recorded.points) {
      lines.push(`### ${point.point}. ${point.title}: ${point.verdict.toUpperCase()}`)
      lines.push('')
      lines.push(point.note)
      lines.push('')
      for (const [key, value] of Object.entries(point.facts)) lines.push(`- ${key}: ${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`)
      lines.push('')
    }
  }
  lines.push('## Stamp')
  lines.push('')
  lines.push(`After the rehearsal pass: ${report.stamp.afterRehearsal ? JSON.stringify(report.stamp.afterRehearsal) : 'n/a'}. After the real pass: ${report.stamp.afterRealPass ? JSON.stringify(report.stamp.afterRealPass) : 'n/a'}.`)
  lines.push('')
  if (report.readOnly) {
    lines.push('## Read-only proof')
    lines.push('')
    lines.push(`${report.readOnly.totalRequests} request(s) reached the store; ${report.readOnly.nonGetRequests} were not GET; ${report.readOnly.unmodelledRequests} were for routes the fake does not model. The outbound-write hold refused: ${JSON.stringify(report.readOnly.holdRefusals)}.`)
    lines.push('')
    lines.push('| Route | Requests |')
    lines.push('| --- | --- |')
    for (const [route, count] of Object.entries(report.readOnly.byRoute)) lines.push(`| ${cell(route)} | ${count} |`)
    lines.push('')
  }
  lines.push('## Per order')
  lines.push('')
  lines.push('| Order | Status | Currency | Outcome | WooCommerce total | IMS total | Diff | Parts diff | Within tolerance | Note |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of report.orders) {
    lines.push(`| ${row.externalOrderId} | ${row.status} | ${row.currency} | ${row.outcome} | ${row.wcTotal} | ${row.importedTotalForeign ?? ''} | ${row.valueDiffForeign ?? ''} | ${row.componentsDiffForeign ?? ''} | ${row.withinTolerance === null ? '' : row.withinTolerance ? 'yes' : 'NO'} | ${cell(row.reason ?? '')} |`)
  }
  lines.push('')
  if (report.teardown) {
    lines.push('## Teardown')
    lines.push('')
    lines.push(`Cluster stopped: ${report.teardown.clusterStopped}; env file shredded: ${report.teardown.envFileShredded}; run directory removed: ${report.teardown.rootRemoved}; orphan processes: ${report.teardown.orphanPids.length === 0 ? 'none' : report.teardown.orphanPids.join(', ')}.`)
    for (const error of report.teardown.errors) lines.push(`- ${cell(error)}`)
    lines.push('')
  }
  if (report.notes.length > 0) {
    lines.push('## Notes')
    lines.push('')
    for (const note of report.notes) lines.push(`- ${cell(note)}`)
    lines.push('')
  }
  return lines.join('\n')
}
