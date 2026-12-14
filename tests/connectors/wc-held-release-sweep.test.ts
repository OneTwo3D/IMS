import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { readFileSync } from 'node:fs'

// ---------------------------------------------------------------------------
// o3d-k26m.6 round 4 — A RETRY WITH NO DRIVER IS NOT A RETRY.
//
// Round 3 made the release confirm the accounting sync row exists before closing the hold, so a
// silently-skipped enqueue stopped being reported as success. What it left behind was a hold row
// sitting PENDING with "the next redelivery or poll retries it" written next to it — and nothing
// scheduling either. `releaseHeldWcSalesInvoice` runs only from an import of that order, and the
// only reason WooCommerce would touch the order again is the number arriving, which has already
// happened by the time the release fails. So the commonest failure (accounting connector off) left
// an order numbered, PROCESSING and permanently un-invoiced.
//
// These drive the sweep that comes back for it, against a database double.
// ---------------------------------------------------------------------------

type HeldRow = {
  id: string
  status: string
  entityId: string | null
  externalId: string | null
  payload: unknown
  errorMessage: string | null
  syncedAt: Date | null
  createdAt: Date
}

type Order = { id: string; invoiceNumber: string | null; accountingInvoiceId: string | null }

const state = {
  /** o3d-j625 r4: the exception inbox's refusal table, as rows rather than as calls. */
  refusals: [] as Array<Record<string, unknown>>,
  held: [] as HeldRow[],
  orders: [] as Order[],
  queued: [] as { referenceId: string; idempotencyKey: string; payload: Record<string, unknown> }[],
  /** The connector being off: queueAccountingSync returns silently and writes nothing. */
  enqueueNoOps: false,
  /** The producer-side hold shadowed the posting: nothing is queued, and the facade says queued:false reason 'shadowed'. */
  enqueueShadows: false,
  // o3d-j625 r5: the facade's own refusal — it records the row (specific reason, both connectors) and says so.
  enqueueRefusesAndRecords: false,
  // o3d-j625 r6: every enqueue's params, so a later sweep's posting key can be compared with a refused one's.
  asked: [] as Array<Record<string, unknown>>,
  activity: [] as { action: string; description: string }[],
  /** Which database read throws (the sweep's two reads). */
  readThrows: null as null | 'queue' | 'orders' | 'release' | 'confirm',
}

/** Block and line comments removed, so a commented-out call cannot satisfy a source scan. */
function withoutComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function heldRow(overrides: Partial<HeldRow> & { id: string; entityId: string }): HeldRow {
  return {
    status: 'PENDING',
    externalId: '9001',
    errorMessage: 'Waiting for _wcpdf_invoice_number on WooCommerce order 164981 before the sales invoice can be posted.',
    syncedAt: null,
    createdAt: new Date('2026-08-01T00:00:00Z'),
    payload: {
      reason: 'missing_wc_invoice_number',
      connector: 'woocommerce',
      externalOrderId: '9001',
      externalOrderNumber: '164981',
      salesOrderId: overrides.entityId,
      orderNumber: 'WC-164981',
      metaKey: '_wcpdf_invoice_number',
      accountingPayload: { contactName: 'A Customer', date: '2026-08-01', currency: 'GBP', lines: [], _euVatTreatment: { applied: true, route: 'none', taxBinding: { lineRateIds: [], shippingRateIds: [], rates: {}, reverseChargeSalesTaxType: '', lines: [], shipping: { rateId: null, type: null }, discount: { rateId: null, source: 'default', type: null } }, regimePolicy: { mode: 'adopt_plugin', cutIn: 'unset', ioss: '821', ddp: '232', fee: '232', rounding: '860', baseCurrency: 'GBP' } } },
      // o3d-j625: whose chart the frozen account codes are. Present on every hold this build parks, and
      // the release REFUSES a hold that cannot name one (o3d-j625 r2) — see the legacy-hold test below.
      chartConnector: 'xero',
    },
    ...overrides,
  }
}

/** The held-queue predicate, checked rather than assumed — a double that ignores it proves nothing. */
function matchesHeld(row: HeldRow, where: Record<string, unknown>): boolean {
  assert.equal(where.connector, 'woocommerce')
  assert.equal(where.direction, 'FROM_CONNECTOR')
  assert.equal(where.entityType, 'SalesOrder')
  const payload = where.payload as { path: string[]; equals: string } | undefined
  assert.deepEqual(payload?.path, ['reason'])
  if (row.status !== where.status) return false
  if (where.entityId !== undefined && row.entityId !== where.entityId) return false
  const reason = (row.payload as { reason?: string } | null)?.reason
  return reason === payload?.equals
}

const applyRefusalUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(update)) {
    // Prisma's atomic increment, modelled — the row's attempt count is an assertion below, and a double
    // that stored the operator object instead of applying it would make that assertion meaningless.
    if (value && typeof value === 'object' && 'increment' in (value as object)) {
      row[key] = Number(row[key] ?? 0) + Number((value as { increment: number }).increment)
    } else {
      row[key] = value
    }
  }
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      // The release reads the erasure marker under the order lock (an order that is not erased) before it copies the parked payload.
      $transaction: async function (this: unknown, fn: (tx: unknown) => Promise<unknown>) { return fn(this) },
      $queryRaw: async () => [],
      shoppingSyncLog: {
        findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
          if (state.readThrows === 'queue') throw new Error('queue read down')
          return state.held.filter((r) => matchesHeld(r, where)).slice(0, take ?? undefined)
        },
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          if (state.readThrows === 'release') throw new Error('hold read down')
          return state.held.filter((r) => matchesHeld(r, where))[0] ?? null
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<HeldRow> }) => {
          const row = state.held.find((r) => r.id === where.id)
          if (!row) throw new Error(`no held row ${where.id}`)
          Object.assign(row, data)
          return row
        },
        create: async () => { throw new Error('the sweep must not create hold rows') },
      },
      salesOrder: {
        findUnique: async () => ({ erasedAt: null, customer: null }),
        findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
          if (state.readThrows === 'orders') throw new Error('order read down')
          return state.orders.filter((o) => where.id.in.includes(o.id))
        },
      },
      // o3d-j625 r4: the exception inbox's own table. Modelled (upsert semantics, not a spy) because the
      // assertion below is that a refusal is SELECTABLE as outstanding work, which is a property of the
      // stored row, not of a call having been made.
      accountingPostingRefusal: {
        // o3d-j625 r5: the r5 key — four columns, `scope` included — and `updateMany` honouring the
        // `resolvedAt` predicate it is given. r4's double matched `resolvedAt === null` whatever it was asked,
        // so the episode reset (`resolvedAt: { not: null }`) zeroed an OPEN row's count on every attempt.
        upsert: async ({ where, create, update }: { where: { type_referenceType_referenceId_scope: { type: string; referenceType: string; referenceId: string; scope: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
          const key = where.type_referenceType_referenceId_scope
          const existing = state.refusals.find((r) => r.type === key.type && r.referenceType === key.referenceType && r.referenceId === key.referenceId && ((r as { scope?: string }).scope ?? '') === key.scope)
          if (existing) { applyRefusalUpdate(existing, { ...update, resolvedAt: null }); return existing }
          const row = { refusedCount: 1, ...create, resolvedAt: null } as Record<string, unknown>
          state.refusals.push(row as never)
          return row
        },
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          // o3d-j625 r9: three predicates now, and an ABSENT one constrains nothing — the record's own
          // update names neither `resolvedAt` nor an id, and carries `suppressedAt: null`.
          const wantResolved = where.resolvedAt !== null && typeof where.resolvedAt === 'object'
          const hits = state.refusals.filter((r) =>
            r.type === where.type && r.referenceType === where.referenceType && r.referenceId === where.referenceId
            && ((r as { scope?: string }).scope ?? '') === (where.scope ?? '')
            && (where.resolvedAt === undefined ? true : wantResolved ? r.resolvedAt !== null : r.resolvedAt === null)
            && (where.suppressedAt === undefined ? true : ((r as { suppressedAt?: unknown }).suppressedAt ?? null) === null))
          for (const hit of hits) applyRefusalUpdate(hit as unknown as Record<string, unknown>, data)
          return { count: hits.length }
        },
      },
      accountingSyncLog: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          if (state.readThrows === 'confirm') throw new Error('confirm read down')
          const key = (where.payload as { path: string[]; equals: string }).equals
          assert.deepEqual((where.payload as { path: string[] }).path, ['_idempotencyKey'])
          const hit = state.queued.find((q) => q.idempotencyKey === key && q.referenceId === where.referenceId)
          return hit ? { id: 'acc-1' } : null
        },
      },
    },
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action: string; description: string }) => { state.activity.push(entry) },
    logActivityPersisted: async () => {},
  },
})
const queueDouble = async (params: { referenceId: string; idempotencyKey: string; payload: Record<string, unknown> }) => queueAccountingSyncDouble(params)
// The regime settings the sweep compares a treated hold's recorded policy with (none stored here: mode and cut-in at their defaults, so unchanged; the changed case is in the concurrency tier).
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValues: async () => new Map<string, string>() } })
mock.module('@/lib/accounting', {
  namedExports: {
    isAccountingSyncTypeEnabledFor: async () => true,
    getAccountingSettings: async () => ({ euVatIossAccount: '821', euVatDdpAccount: '232', euFeeAccount: '232', roundingDifferenceAccount: '860' }),
    // The release enqueues inside its order-locked transaction, through the in-transaction variant; the double is the same.
    queueAccountingSyncTxWithOutcome: async (_tx: unknown, params: { referenceId: string; idempotencyKey: string; payload: Record<string, unknown> }) => queueDouble(params),
    queueAccountingSync: async (params: { referenceId: string; idempotencyKey: string; payload: Record<string, unknown> }) => queueAccountingSyncDouble(params),
  },
})
async function queueAccountingSyncDouble(params: { referenceId: string; idempotencyKey: string; payload: Record<string, unknown> }) {
  {
      state.asked.push(params as unknown as Record<string, unknown>)
      // Returns void and returns EARLY — silently — when the connector is off. That is the state
      // the whole sweep exists for.
      if (state.enqueueNoOps) return
      if (state.enqueueShadows) return { queued: false, reason: 'shadowed', connector: 'xero' }
      if (state.enqueueRefusesAndRecords) {
        const posting = { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: params.referenceId, scope: '' }
        const existing = state.refusals.find((r) => r.referenceId === params.referenceId && r.resolvedAt === null)
        if (existing) existing.refusedCount = Number(existing.refusedCount) + 1
        else state.refusals.push({ ...posting, chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'chart_retired', refusedCount: 1, resolvedAt: null })
        return { queued: false, reason: 'refused', connector: 'xero', activeConnector: 'retired-ledger', refusalRecorded: true, posting }
      }
      state.queued.push({ referenceId: params.referenceId, idempotencyKey: params.idempotencyKey, payload: params.payload })
  }
}

type Sweep = typeof import('@/lib/connectors/woocommerce/sync/order-import')['retryHeldWcSalesInvoiceReleases']

async function sweep(...args: Parameters<Sweep>): ReturnType<Sweep> {
  const mod = await import('@/lib/connectors/woocommerce/sync/order-import')
  return mod.retryHeldWcSalesInvoiceReleases(...args)
}

/** The inbox's own predicate: an OPEN refusal is one with no resolvedAt. */
function outstanding(): Array<Record<string, unknown>> {
  return state.refusals.filter((row) => row.resolvedAt === null)
}

function reset() {
  state.refusals = []
  state.held = []
  state.orders = []
  state.queued = []
  state.enqueueNoOps = false
  state.enqueueShadows = false
  state.enqueueRefusesAndRecords = false
  state.asked = []
  state.activity = []
  state.readThrows = null
}

test('a numbered order whose release failed is picked up WITHOUT the storefront touching it again', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })

  const result = await sweep()

  assert.equal(result.released, 1)
  assert.equal(state.queued.length, 1)
  assert.equal(state.queued[0].idempotencyKey, 'wc-held-sales-invoice:so-1:164981')
  assert.equal(state.queued[0].payload.invoiceNumber, '164981')
  assert.equal(state.held[0].status, 'SYNCED')
})

test('the failure that has no other driver — connector off — is retried on the NEXT run, and succeeds', async () => {
  // The whole point. Nothing about the WooCommerce order changes between the two runs: the only
  // thing that comes back for it is the sweep.
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
  state.enqueueNoOps = true

  const first = await sweep()
  assert.equal(first.stillStuck, 1)
  assert.equal(first.released, 0)
  assert.equal(state.held[0].status, 'PENDING', 'a hold that produced no sync row must stay owed')
  assert.match(
    state.held[0].errorMessage ?? '',
    /produced no accounting sync row/,
    'and it must stop claiming to be waiting for a number that has already arrived',
  )

  state.enqueueNoOps = false
  const second = await sweep()

  assert.equal(second.released, 1)
  assert.equal(state.held[0].status, 'SYNCED')
  assert.equal(state.queued.length, 1, 'the deterministic key means the retry adds one row, not two')
})

/**
 * o3d-j625 r2 (Codex HIGH 1/HIGH 2) — A HOLD THAT CANNOT NAME ITS CHART IS NOT RELEASED.
 *
 * The gap between parking a hold and releasing it is not a race: it is however long WooCommerce takes
 * to number the order, which can be days. A hold parked before `chartConnector` was recorded has REAL
 * account codes frozen in it and no way to say whose they are, so both substitutes are wrong —
 * resolving the active connector at release time is the o3d-j625 defect across a days-wide window, and
 * `null` would claim the codes were the empty defaults. Nothing is queued and the reason is recorded.
 */
test('o3d-j625 r2: a LEGACY hold that cannot name its chart is NOT released, and says why', async () => {
  reset()
  const row = heldRow({ id: 'hold-legacy', entityId: 'so-1' })
  delete (row.payload as { chartConnector?: unknown }).chartConnector
  state.held.push(row)
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })

  const result = await sweep()

  assert.equal(state.queued.length, 0, 'NOTHING may be queued for a payload whose chart nobody recorded')
  assert.equal(result.released, 0)
  assert.equal(result.stillStuck, 1, 'it is owed, and must be counted as owed')
  assert.equal(state.held[0].status, 'PENDING', 'left PENDING \u2014 not silently marked released')
  assert.match(
    state.held[0].errorMessage ?? '',
    /which accounting connector its frozen account codes came from/,
    `the row must say what is undecidable about it. Got: ${state.held[0].errorMessage}`,
  )
  // o3d-wetyh: the refusal is PERMANENT (nothing in IMS ever queues this invoice), so it is outstanding work in the inbox, not just a log line.
  assert.doesNotMatch(state.held[0].errorMessage ?? '', /queue the\s+sales invoice from the order/i, 'no remedy may name an action IMS does not offer')
  assert.match(state.held[0].errorMessage ?? '', /IMS has no\s+action that queues it/)
  const owed = outstanding()
  assert.equal(owed.length, 1, `the permanent refusal is selectable as outstanding work. Rows: ${JSON.stringify(state.refusals)}`)
  assert.equal(owed[0].kind, 'sales_invoice_import', 'a posting nothing in IMS raises again is a manual kind')
  assert.equal(owed[0].referenceId, 'so-1')
  assert.doesNotMatch(String(owed[0].remedy), /queue the\s+sales invoice from the order/i)
  assert.match(String(owed[0].remedy), /by hand/)
  await sweep()
  assert.equal(outstanding().length, 1, 'a second sweep does not stack a second row')

  // THE CONTROL: the same row WITH a chart releases. Without it this test would pass for a sweep that
  // released nothing at all.
  reset()
  state.held.push(heldRow({ id: 'hold-chartered', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
  const control = await sweep()
  assert.equal(control.released, 1, 'the control: a hold that DOES name its chart is released')
  assert.equal(state.queued.length, 1)
})

test('a stuck hold raises ONE warning naming the total, not one per order per run', async () => {
  reset()
  for (const n of [1, 2, 3]) {
    state.held.push(heldRow({ id: `hold-${n}`, entityId: `so-${n}` }))
    state.orders.push({ id: `so-${n}`, invoiceNumber: `16498${n}`, accountingInvoiceId: null })
  }
  state.enqueueNoOps = true

  await sweep()

  const warnings = state.activity.filter((a) => a.action.startsWith('sales_invoice_release'))
  assert.equal(warnings.length, 1, 'a connector outage must not write one warning per held order per cron tick')
  assert.equal(warnings[0].action, 'sales_invoice_release_still_stuck')
  assert.match(warnings[0].description, /^3 WooCommerce order\(s\)/)
})

test('an order WooCommerce has not numbered yet is left alone — waiting is not failing', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: null, accountingInvoiceId: null })

  const result = await sweep()

  assert.equal(result.stillWaiting, 1)
  assert.equal(result.released, 0)
  assert.equal(state.queued.length, 0, 'nothing may be queued for an order with no number')
  assert.equal(state.held[0].status, 'PENDING')
})

test('an order that has since been invoiced is CLOSED, never released into a second document', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: 'xero-id-1' })

  const result = await sweep()

  assert.equal(result.closed, 1)
  assert.equal(result.released, 0)
  assert.equal(state.queued.length, 0)
  assert.equal(state.held[0].status, 'SYNCED')
  assert.match(state.held[0].errorMessage ?? '', /already carries ledger document xero-id-1/)
})

test('a hold whose order is gone is FAILED, so it cannot sit at the head of the scan forever', async () => {
  // The starvation the pending-FX queue documents: an oldest-first scan with a bounded page is
  // starved by rows that can never leave it, and every newer hold behind them is never reached.
  reset()
  state.held.push(heldRow({ id: 'hold-dead', entityId: 'so-deleted' }))
  state.held.push(heldRow({ id: 'hold-live', entityId: 'so-1', createdAt: new Date('2026-08-02T00:00:00Z') }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })

  const result = await sweep()

  assert.equal(result.closed, 1)
  assert.equal(result.released, 1, 'the live hold behind the dead one must still be reached')
  assert.equal(state.held[0].status, 'FAILED')
  assert.match(state.held[0].errorMessage ?? '', /cannot be found/)
  // And the next run does not see it at all.
  const second = await sweep()
  assert.equal(second.scanned, 0)
})

test('the sweep is WIRED to the reconcile cron — an unreached sweep is not a driver', async () => {
  // The r7 lesson from o3d-batch-payidx: a guard that inspects nothing passes unconditionally.
  // This one reads the call itself, in the function the cron route invokes.
  // Comments are STRIPPED FIRST. A scan that reads the raw source passes just as happily when the
  // call has been commented out, which is the r7 defect itself: the searched text is still there.
  const src = withoutComments(readFileSync('lib/connectors/woocommerce/sync/reconcile.ts', 'utf8'))
  assert.doesNotMatch(src, /\/\/ *results\.heldSalesInvoices/, 'comment stripping must actually strip')
  const start = src.indexOf('export async function runWcReconcile(')
  assert.ok(start > 0, 'runWcReconcile must exist — it is what app/api/cron/wc-reconcile calls')
  const body = src.slice(start)
  assert.match(
    body,
    /await retryHeldWcSalesInvoiceReleases\(/,
    'the held-invoice release sweep must be called from the cron-driven reconcile, or nothing retries a failed release',
  )
  // Not behind the order-poll branch: a hold stuck behind a disconnected accounting connector must
  // be retried whether or not WooCommerce order polling is due.
  //
  // o3d-6t1qh (3): asserted by PARSING, not by comparing text offsets. The old check
  // (`call > body.indexOf('results.orders')`) was true by position - `results.orders` is first assigned
  // inside the poll branch above the call - so moving the call INTO that branch still passed. Here the
  // call must be an unconditional TOP-LEVEL statement of runWcReconcile, with nothing before it that can
  // return or throw out of the function.
  const { functionBody, performsUnconditionally, topLevelIndex, isCallTo, canExitEarly } = await import('../accounting/ast-structure')
  const { body: reconcileBody } = functionBody(src, 'runWcReconcile')
  const callAt = topLevelIndex(reconcileBody, (node) => isCallTo(node, 'retryHeldWcSalesInvoiceReleases'))
  assert.ok(callAt >= 0, 'the sweep is called from the top level of runWcReconcile at all')
  assert.ok(
    performsUnconditionally(reconcileBody.statements[callAt], 'retryHeldWcSalesInvoiceReleases'),
    'the sweep must run on its own: it is nested inside a branch, loop, try or short-circuit of runWcReconcile',
  )
  const before = reconcileBody.statements.slice(0, callAt)
  assert.ok(before.length > 0, 'PRECONDITION: the order sweep and backstop precede it, so "nothing before it can exit" is not vacuous')
  assert.ok(
    !before.some((statement) => canExitEarly(statement)),
    'a return or throw before the sweep would skip it on some passes',
  )
  const route = withoutComments(readFileSync('app/api/cron/wc-reconcile/route.ts', 'utf8'))
  assert.match(route, /runWcReconcile\(\)/, 'and the cron route must be what runs it')
})

// ---------------------------------------------------------------------------------------------------
// o3d-j625 r4 — THE CASE THAT SETTLED "A REFUSAL IS OUTSTANDING WORK, NOT A LOG LINE".
//
// This release runs on a sweep, days after the order imported, with nobody watching. Before r4 the only
// record of a refusal was an Activity line and a PENDING hold. Now it is a row the exception inbox
// selects — carrying the chart it was built for, the connector active when it was refused, and what to do.
// ---------------------------------------------------------------------------------------------------

test('[o3d-j625 r4] a release that queues NOTHING becomes OUTSTANDING work in the exception inbox', async () => {
  reset()
  state.held = [heldRow({ id: 'hold-1', entityId: 'so-1' })]
  state.orders = [{ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null }]
  state.enqueueNoOps = true

  await sweep()

  assert.equal(state.queued.length, 0, 'PRECONDITION: nothing was queued, which is the state under test')
  const rows = outstanding()
  assert.equal(rows.length, 1, `the refusal is selectable as outstanding work. Rows: ${JSON.stringify(state.refusals)}`)
  assert.equal(rows[0].type, 'SALES_INVOICE')
  assert.equal(rows[0].referenceType, 'SalesOrder')
  assert.equal(rows[0].referenceId, 'so-1')
  assert.equal(rows[0].chartConnector, 'xero', 'the chart the frozen payload was built from')
  assert.ok(String(rows[0].remedy).length > 0, 'and what the operator must do')
  assert.ok(String(rows[0].committed).includes('imported'), 'and what stands in IMS regardless')
})

test('[o3d-j625 r4] the refusal is ONE row however many times the sweep retries it', async () => {
  reset()
  state.held = [heldRow({ id: 'hold-1', entityId: 'so-1' })]
  state.orders = [{ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null }]
  state.enqueueNoOps = true

  await sweep()
  await sweep()
  await sweep()

  const rows = outstanding()
  assert.equal(rows.length, 1, 'a five-minute sweep must not fill the inbox with one row per attempt')
  assert.equal(rows[0].refusedCount, 3, 'and the row counts every attempt')
})

test('[o3d-j625 r4] CONTROL: a release that DOES queue records nothing outstanding', async () => {
  reset()
  state.held = [heldRow({ id: 'hold-1', entityId: 'so-1' })]
  state.orders = [{ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null }]

  await sweep()

  assert.equal(state.queued.length, 1, 'PRECONDITION: the invoice was queued')
  assert.deepEqual(outstanding(), [], 'nothing is owed, so nothing is outstanding')
})

test('[o3d-j625 r5 M-4/M-5] a refusal the FACADE already recorded is merged by the release — not recounted, not re-reasoned', async () => {
  reset()
  state.held = [heldRow({ id: 'hold-1', entityId: 'so-1' })]
  state.orders = [{ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null }]
  state.enqueueRefusesAndRecords = true

  await sweep()

  const rows = outstanding()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].refusedCount, 1, 'one refusal is one attempt, however many writers describe it')
  assert.equal(rows[0].reason, 'chart_retired', 'the facade\'s SPECIFIC reason survives the release\'s generic one')
  assert.equal(rows[0].activeConnector, 'retired-ledger', 'and the ACTIVE connector is not overwritten with the chart\'s')
  assert.ok(String(rows[0].committed).includes('imported'), 'while what only the release knows is added')
})

// o3d-j625 r6 (review H4) — `sales_invoice_held_release` IS AN AUTO KIND because of THIS: the next sweep
// raises the SAME posting (same key) the refused release asked for, and the row it creates clears the
// refusal (createAccountingSyncLogRow). Driven through the real sweep twice.
test('[o3d-j625 r6 H4] a refused held release is raised again, under the SAME posting key, by the next sweep', async () => {
  const { accountingPostingKey } = await import('@/lib/accounting/posting-key')
  reset()
  state.held = [heldRow({ id: 'hold-1', entityId: 'so-1' })]
  state.orders = [{ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null }]
  state.enqueueNoOps = true
  await sweep()
  assert.equal(state.asked.length, 1, 'PRECONDITION: the release asked, and nothing was queued')
  const refused = state.asked[0]!

  state.enqueueNoOps = false
  await sweep()
  assert.equal(state.queued.length, 1, 'PRECONDITION: the next sweep queued it')
  assert.deepEqual(accountingPostingKey({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', ...state.asked[1] } as never),
    accountingPostingKey({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', ...refused } as never))
})

// ---------------------------------------------------------------------------
// THE PRODUCER-SIDE HOLD SHADOWED THE RELEASE. A shadow is the record the hold keeps INSTEAD of a queued posting (a CANCELLED row with no
// document id), so the release's re-read by the enqueue's dedupe predicate can never find it. Read as "the enqueue produced no row" it stranded
// the hold PENDING for ever, recorded a posting refusal telling the operator to raise the invoice by hand (a duplicate of the owner's
// document), and let shadowed holds fill the sweep's bounded oldest-first window. Named mutation `shadow-is-a-failure`: the release ignores
// reason 'shadowed'; every arm below goes red.
// ---------------------------------------------------------------------------
test('[shadow] a shadowed release CLOSES the hold with its own sentence: no refusal, no stuck count, not retried', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
  state.enqueueShadows = true

  const first = await sweep()
  console.log(`# shadowed release: ${JSON.stringify(first)} hold=${state.held[0].status} refusals=${state.refusals.length}`)
  assert.equal(first.stillStuck, 0)
  assert.equal(first.released, 0)
  assert.equal(first.closed, 1)
  assert.equal(state.held[0].status, 'SYNCED')
  assert.match(state.held[0].errorMessage ?? '', /Closed as a shadow/)
  assert.match(state.held[0].errorMessage ?? '', /does not say whether the ledger's owner has written it/)
  assert.doesNotMatch(state.held[0].errorMessage ?? '', /NOTHING will post|disconnected/)
  assert.deepEqual(outstanding(), [], 'no posting refusal: a shadow is the record, not a failed enqueue')
  assert.equal(state.activity.some((entry) => entry.action === 'sales_invoice_release_not_queued' || entry.action === 'sales_invoice_release_still_stuck'), false)
  const asked = state.asked.length
  const second = await sweep()
  assert.equal(second.scanned, 0, 'a closed hold leaves the oldest-first window')
  assert.equal(state.asked.length, asked, 'and is never re-driven')
})

test('[shadow] CONTROL: the same hold with the enqueue switched back to a silent no-op is still stuck, with its refusal', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
  state.enqueueNoOps = true
  const result = await sweep()
  assert.equal(result.stillStuck, 1)
  assert.equal(state.held[0].status, 'PENDING')
  assert.equal(outstanding().length, 1)
})

test('[shadow] shadowed holds do not consume the sweep limit: with a limit of 2, four shadowed holds are all closed in one run', async () => {
  reset()
  for (let i = 0; i < 4; i += 1) {
    state.held.push(heldRow({ id: `hold-s${i}`, entityId: `so-s${i}`, createdAt: new Date(`2026-08-0${i + 1}T00:00:00Z`) }))
    state.orders.push({ id: `so-s${i}`, invoiceNumber: `10${i}`, accountingInvoiceId: null })
  }
  state.enqueueShadows = true
  const result = await sweep({ limit: 2 })
  console.log(`# shadowed sweep with limit 2: ${JSON.stringify(result)}`)
  assert.equal(result.closed, 4)
  assert.equal(result.stillStuck, 0)
  assert.ok(state.held.every((row) => row.status === 'SYNCED'))
})

// A read that throws is a sweep that could not look: it is reported in the result (`readError`), which the
// wc-reconcile outcome mapping reads as failed, instead of returning bare counters the heartbeat reads as ok.
for (const which of ['queue', 'orders'] as const) {
  test(`a throwing ${which} read is reported as readError and maps to a failed wc-reconcile run`, async () => {
    reset()
    state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
    state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
    state.readThrows = which
    const errors = mock.method(console, 'error', () => {})
    try {
      const result = await sweep()
      assert.equal(typeof result.readError, 'string', 'the failure is carried in the result')
      assert.equal(result.released, 0)
      assert.equal(state.queued.length, 0)
      const { cronOutcome } = await import('@/lib/ops/cron-outcomes')
      assert.equal(cronOutcome('wc-reconcile', { orders: { synced: 1 }, heldSalesInvoices: result } as never), 'failed')
    } finally {
      errors.mock.restore()
    }
  })
}

test('a sweep whose reads succeed carries no readError and maps to ok', async () => {
  reset()
  state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
  state.orders.push({ id: 'so-1', invoiceNumber: null, accountingInvoiceId: null })
  const result = await sweep()
  assert.equal(result.readError, undefined)
  const { cronOutcome } = await import('@/lib/ops/cron-outcomes')
  assert.equal(cronOutcome('wc-reconcile', { orders: { synced: 1 }, heldSalesInvoices: result } as never), 'ok')
})

// The per-invoice reads: a numbered held order whose hold lookup, or queued-invoice confirmation, threw is NOT 'nothing to do'.
for (const which of ['release', 'confirm'] as const) {
  test(`a numbered held order whose ${which} read throws is a readError (failed run), not an absent hold`, async () => {
    reset()
    state.held.push(heldRow({ id: 'hold-1', entityId: 'so-1' }))
    state.orders.push({ id: 'so-1', invoiceNumber: '164981', accountingInvoiceId: null })
    state.readThrows = which
    const errors = mock.method(console, 'error', () => {})
    try {
      const result = await sweep()
      assert.equal(typeof result.readError, 'string', 'the per-invoice read failure is carried in the result')
      assert.equal(result.released, 0)
      assert.equal(result.stillStuck, 0, 'it is not counted as a (tolerated) stuck invoice')
      const { cronOutcome } = await import('@/lib/ops/cron-outcomes')
      assert.equal(cronOutcome('wc-reconcile', { orders: { synced: 1 }, heldSalesInvoices: result } as never), 'failed')
    } finally {
      errors.mock.restore()
    }
  })
}
