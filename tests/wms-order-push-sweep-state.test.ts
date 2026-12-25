import assert from 'node:assert/strict'
import test from 'node:test'
import { cronOutcome } from '../lib/ops/cron-outcomes.ts'
import {
  AMBIGUOUS_DISPATCHED_CALL_FLOOR,
  decideCreateClaim,
  mayDisposeCreateClaim,
  orderTotalDriftPence,
  buildPushInput,
  MAX_ADVISORY_PENCE,
  payloadTotalMismatchPence,
  runWmsOrderPushSweepCore,
  WMS_VERIFY_EXHAUSTED_ATTEMPTS,
  shouldGrantCreateClaim,
  type WmsOrderPushPort,
  type WmsPushCandidate,
  type WmsPushLinkRef,
  type WmsPushReleasableLink,
  type WmsPushUpdateLink,
  type WmsPushRevalidateLink,
  type WmsPushVerifyLink,
} from '../lib/domain/wms/order-push-sweep.ts'
import { currencyMinorUnits } from '../lib/domain/math/decimal.ts'
import { reconcilePushTotals } from '../lib/domain/wms/push-total-guard.ts'
import type { WmsOrderCancelResult, WmsOrderPushInput, WmsOrderPushResult, WmsOrderUpdateResult } from '../lib/connectors/wms/types.ts'
import type { WmsMutationEventInput } from '../lib/domain/wms/mutation-audit.ts'
import { recordingTaskPort } from './helpers/operator-task-port.ts'

const NOW = () => new Date('2026-06-26T00:00:00.000Z')
const BINDINGS = [{ warehouseId: 'wh-1', externalWarehouseId: '301' }]

function candidate(overrides: Partial<WmsPushCandidate> = {}): WmsPushCandidate {
  return {
    id: 'so-1',
    orderNumber: 'SO-1',
    externalOrderNumber: null,
    currency: 'GBP',
    customerName: 'Jane Doe',
    customerEmail: 'jane@example.com',
    customerVatNumber: null,
    shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' },
    shippingService: 'Royal Mail',
    subtotalForeign: 10,
    shippingForeign: 0,
    taxForeign: 0,
    taxRatePercent: null,
    pricesIncludeVat: false,
    discountAmount: 0,
    totalForeign: 10,
    shipFromWarehouseId: 'wh-1',
    pushAttempts: 0,
    lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }],
    ...overrides,
  }
}

/**
 * o3d-2k5r r2. A revalidation candidate defaults to the columns that say NO WMS ORDER EXISTS,
 * because that is the only shape the production port's where-clause can return — a test that
 * wants the other shape has to ask for it, and then it is testing the re-queue guard.
 */
function revalidateLink(overrides: Partial<WmsPushRevalidateLink> = {}): WmsPushRevalidateLink {
  return {
    id: 'link-1',
    orderId: 'so-1',
    lastError: null,
    attempts: 0,
    dispatchedCallFloor: 0,
    pushedAt: null,
    externalOrderId: null,
    order: { ...candidate(), shipFromWarehouseId: 'wh-1' },
    ...overrides,
  }
}

/**
 * o3d-2k5r r6: a HELD link the release pass may act on. `cancelledAt` DEFAULTS TO SET, i.e. to a
 * CONFIRMED remote cancellation — the only shape the pre-existing release tests were ever about.
 * A test that wants the ambiguous shape (the WMS answered NOT_FOUND and nothing was confirmed) has
 * to ask for `cancelledAt: null`, and then it is testing the release gate.
 */
function heldLink(overrides: Partial<WmsPushReleasableLink> = {}): WmsPushReleasableLink {
  return {
    id: 'link-1',
    orderId: 'o1',
    externalOrderId: 'wms-old',
    cancelledAt: new Date('2026-06-25T00:00:00.000Z'),
    order: { id: 'o1', orderNumber: 'SO-1', externalOrderNumber: null },
    ...overrides,
  }
}

type Seed = {
  bindings?: Array<{ warehouseId: string; externalWarehouseId: string }>
  releasable?: WmsPushReleasableLink[]
  /**
   * o3d-2k5r r3: a FUNCTION is evaluated when the CREATE pass asks, i.e. AFTER the revalidation
   * pass has written. That ordering is the whole point — it is the only way one sweep can show a
   * re-queue turning into a second warehouse order, which is what the pre-fix rule did.
   */
  createCandidates?: WmsPushCandidate[] | (() => WmsPushCandidate[])
  updatable?: WmsPushUpdateLink[]
  holdable?: WmsPushLinkRef[]
  cancellable?: WmsPushLinkRef[]
  /** o3d-bjc.8: links created but not yet proved ours. */
  verifiable?: WmsPushVerifyLink[]
  /** o3d-5r8: false simulates "order deleted / already owned" — the push must be skipped. */
  claimForCreate?: (orderId: string) => Promise<boolean>
  /** o3d-92fu: VALIDATION_FAILED links the revalidation pass re-checks, plus the TRUE total. */
  revalidatable?: { links: WmsPushRevalidateLink[]; total: number }
  /** o3d-92fu: false simulates "order deleted / another worker owns the link" under the lock. */
  recordValidationFailure?: (orderId: string) => Promise<boolean>
  /**
   * o3d-2k5r r3: EVERY link write throws — which is what a killed worker looks like from the
   * row's point of view. The create path's own failure write is `.catch(() => {})`-swallowed, so
   * the claim written before the remote call is all that survives.
   */
  failLinkWrites?: boolean
  /**
   * o3d-2k5r r2: what an OVERLAPPING worker has left the link in by the time a state-guarded
   * write lands. Default: still the state this pass read, so the compare-and-set matches.
   */
  stateAtWrite?: (id: string) => string
}

function makePort(seed: Seed) {
  const upserts: Array<{ orderId: string; create: Record<string, unknown>; update: Record<string, unknown> }> = []
  const validationFailures: Array<{ orderId: string; connector: string; error: string; attemptedAt: Date }> = []
  const updates: Array<{ id: string; data: Record<string, unknown>; ifState?: string }> = []
  const guardMisses: Array<{ id: string; fromState: string; actual: string }> = []
  const events: WmsMutationEventInput[] = []
  const claims: string[] = []
  const ownedWrites: Array<{ orderId: string; data: Record<string, unknown> }> = []
  const taskPort = recordingTaskPort()
  // The create dispatch stamp as the real link row carries it, so interleavings can be driven against it.
  const link: { state: string; lastAttemptAt: Date | null } = { state: 'PENDING_CREATE', lastAttemptAt: null }
  const port: WmsOrderPushPort = {
    activeBindings: async () => seed.bindings ?? BINDINGS,
    releasableHeldOrders: async () => seed.releasable ?? [],
    createCandidates: async () => (typeof seed.createCandidates === 'function' ? seed.createCandidates() : seed.createCandidates ?? []),
    revalidatableLinks: async () => seed.revalidatable ?? { links: [], total: 0 },
    recordValidationFailure: async (orderId, connector, error, attemptedAt) => {
      validationFailures.push({ orderId, connector, error, attemptedAt })
      return seed.recordValidationFailure ? seed.recordValidationFailure(orderId) : true
    },
    claimForCreate: async (orderId, _connector, attemptedAt) => {
      claims.push(orderId)
      link.lastAttemptAt = attemptedAt
      // o3d-2k5r r4: the port now answers with an OUTCOME, because a boolean could not express
      // "an expired claim was parked". A seed that says false still means "another worker owns
      // this" — the park has its own suite (wms-create-claim-crash-recovery.test.ts).
      const granted = seed.claimForCreate ? await seed.claimForCreate(orderId) : true
      return granted ? 'CLAIMED' : 'SKIPPED'
    },
    verifiableLinks: async () => seed.verifiable ?? [],
    updatableLinks: async () => seed.updatable ?? [],
    holdableLinks: async () => seed.holdable ?? [],
    cancellableLinks: async () => seed.cancellable ?? [],
    upsertByOrder: async (orderId, create, update) => {
      upserts.push({ orderId, create, update })
      if ('lastAttemptAt' in update) link.lastAttemptAt = (update.lastAttemptAt as Date | null | undefined) ?? null
      if (seed.failLinkWrites) throw new Error('worker died before the writeback')
    },
    updateLink: async (id, data) => { updates.push({ id, data }) },
    updateLinkIfCreateClaimOwned: async (orderId, stamp, data) => {
      // The CAS the Prisma port implements: applies only while the link is PENDING_CREATE and still
      // carries EXACTLY the stamp this worker wrote at claim time.
      if (link.state !== 'PENDING_CREATE' || link.lastAttemptAt?.getTime() !== stamp.getTime()) return false
      ownedWrites.push({ orderId, data })
      if ('lastAttemptAt' in data) link.lastAttemptAt = (data.lastAttemptAt as Date | null | undefined) ?? null
      return true
    },
    updateLinkIfState: async (id, fromState, data) => {
      // The CAS, modelled the way the Prisma port implements it: the write applies only if the
      // link is STILL in `fromState` at the moment it lands. `stateAtWrite` is how a test says
      // "another worker moved this link in between".
      const actual = seed.stateAtWrite ? seed.stateAtWrite(id) : fromState
      if (actual !== fromState) { guardMisses.push({ id, fromState, actual }); return false }
      updates.push({ id, data, ifState: fromState })
      return true
    },
    raiseOperatorTask: taskPort.raiseOperatorTask,
    countOpenOperatorTasks: taskPort.countOpenOperatorTasks,
    recordEvent: async (event) => { events.push(event) },
  }
  return { port, upserts, updates, events, claims, validationFailures, guardMisses, link, ownedWrites, tasks: taskPort.tasks }
}

const okPush = async (): Promise<WmsOrderPushResult> => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' })
function connector(overrides: {
  // Takes the INPUT, so a double can answer a later presence probe from what it was actually
  // asked to create rather than from a flag the test sets by hand (o3d-2k5r r3).
  pushOrder?: (input: WmsOrderPushInput) => Promise<WmsOrderPushResult>
  updateOrder?: () => Promise<WmsOrderUpdateResult>
  cancelOrder?: () => Promise<WmsOrderCancelResult>
  verifyPushedOrder?: (
    externalOrderId: string,
    reference: { orderNumber: string | null; externalReference: string | null },
  ) => Promise<'ours' | 'foreign' | 'unknown'>
  /** o3d-2k5r r3: the connector-AUTHORITATIVE absence check. Undefined models a connector that
   *  cannot probe, which must never be read as "absent". */
  probeOrderPresence?: (orderNumber: string) => Promise<'FOUND' | 'MISSING' | 'AMBIGUOUS'>
} = {}) {
  return {
    verifyPushedOrder: overrides.verifyPushedOrder,
    probeOrderPresence: overrides.probeOrderPresence,
    pushOrder: overrides.pushOrder ?? okPush,
    updateOrder: overrides.updateOrder ?? (async () => ({ updated: true, status: 'NEW' })),
    cancelOrder: overrides.cancelOrder ?? (async () => ({ cancelled: true, status: 'CANCELLED' })),
  }
}

test('skips when the connector has no push support', async () => {
  const r = await runWmsOrderPushSweepCore({ pushOrder: undefined }, 'mintsoft', makePort({}).port, { now: NOW })
  assert.match(r.skipped ?? '', /no order-push support/)
})

test('create: a bound, eligible order is pushed and marked SYNCED', async () => {
  const { port, upserts } = makePort({ createCandidates: [candidate()] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(upserts.length, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1')
  // G6: a reconciled, mapped-courier order carries no review flags.
  assert.equal(upserts[0].create.courierPending, false)
  assert.equal(upserts[0].create.totalMismatchPence, null)
})

// IMS writes no comment to the warehouse (its staff do not read them): what used to be a comment is an operator task, "raise a query".
test('create: a courier-fallback push raises a verify-courier operator task, and writes no comment (G6c)', async () => {
  const fallbackPush = connector({
    pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', courierFallback: true }),
  })
  const { port, upserts, tasks } = makePort({ createCandidates: [candidate()] })
  const r = await runWmsOrderPushSweepCore(fallbackPush, 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].reason, 'COURIER_FALLBACK')
  assert.equal(tasks[0].externalOrderId, 'wms-1')
  assert.match(tasks[0].queryText, /default courier/i)
  assert.match(tasks[0].queryText, /WN-1/, 'names the warehouse order by its number')
  assert.equal(r.operatorTasksRaised, 1)
  assert.equal(r.failed, 0, 'an open task is not a failure')
  // G6: the courier-pending flag is persisted on the link for the operator view.
  assert.equal(upserts[0].create.courierPending, true)
})

test('create: a mis-totalled order is pushed but flagged for review (G6, non-blocking)', async () => {
  // subtotal 100 + tax 20 = 120 but total says 118 → 200p drift; still SYNCED (never blocks).
  const { port, upserts } = makePort({
    createCandidates: [candidate({ subtotalForeign: 100, taxForeign: 20, totalForeign: 118, lines: [{ sku: 'A', qty: 1, taxForeign: 20, totalForeign: 100, description: 'Widget' }] })],
  })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.totalMismatchPence, 200)
})

test('create: an order whose own components reconcile but whose PAYLOAD does not add up is flagged, still SYNCED', async () => {
  // VAT-inclusive order, gross order-level discount 12 (embedded VAT 2): the order reconciles against its own
  // components (orderTotalDriftPence adds the VAT back) so the first check is silent, but the payload carries
  // the discount as one ex-VAT figure with no VAT part, so the figures sent add up to 106, not 108.
  const order = candidate({
    subtotalForeign: 100, taxForeign: 18, discountAmount: 12, taxRatePercent: 0.2, pricesIncludeVat: true, totalForeign: 108,
    lines: [{ sku: 'A', qty: 1, taxForeign: 20, totalForeign: 100, description: 'Widget' }],
  })
  assert.equal(orderTotalDriftPence(order), 0, 'precondition: the order-components check is silent for this order')
  const { port, upserts } = makePort({ createCandidates: [order] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  console.log(`# precondition: created=${r.created} recorded=${String(upserts[0]?.create.totalMismatchPence)}`)
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.totalMismatchPence, 200)
})

test('create: a payload check that cannot evaluate never disturbs the SYNCED link (no re-create of an existing order)', async () => {
  const order = candidate({ subtotalForeign: 0, totalForeign: 'not-a-number' as unknown as number })
  assert.equal(orderTotalDriftPence(order), 0, 'precondition: the order-components check is silent, so the payload check is reached')
  const errors: string[] = []
  const original = console.error
  console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
  let r
  let upserts
  try {
    const made = makePort({ createCandidates: [order] })
    upserts = made.upserts
    r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', made.port, { now: NOW })
  } finally {
    console.error = original
  }
  console.log(`# precondition: swallowed=${errors.filter((e) => e.includes('payload total check could not run')).length} created=${r.created}`)
  assert.equal(errors.filter((e) => e.includes('payload total check could not run')).length, 1)
  assert.equal(r.created, 1)
  assert.equal(upserts.length, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.totalMismatchPence, null)
})

test('create: an advisory drift beyond the 32-bit column is clamped BEFORE the link write; link stays SYNCED with its external id', async () => {
  // VAT-inclusive, gross order-level discount, scaled so the payload is 24,000,000.00 out (2.4e9 minor units > Int max).
  const order = candidate({
    subtotalForeign: 1_200_000_000, taxForeign: 216_000_000, discountAmount: 144_000_000, taxRatePercent: 0.2,
    pricesIncludeVat: true, totalForeign: 1_296_000_000,
    lines: [{ sku: 'A', qty: 1, taxForeign: 240_000_000, totalForeign: 1_200_000_000, description: 'Widget' }],
  })
  assert.equal(orderTotalDriftPence(order), 0, 'precondition: the order-components check is silent')
  const unclamped = reconcilePushTotals({
    currency: 'GBP', orderTotal: order.totalForeign as number,
    payload: buildPushInput(order, '301'), pricesIncludeVat: true,
  })
  console.log(`# precondition: unclamped drift=${unclamped.driftMinorUnits} int max=${MAX_ADVISORY_PENCE}`)
  assert.ok(unclamped.driftMinorUnits > MAX_ADVISORY_PENCE)
  const { port, upserts } = makePort({ createCandidates: [order] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1')
  assert.equal(upserts[0].create.totalMismatchPence, MAX_ADVISORY_PENCE)
  assert.equal(upserts[0].update.totalMismatchPence, MAX_ADVISORY_PENCE)
  assert.equal(payloadTotalMismatchPence(order, buildPushInput(order, '301')), MAX_ADVISORY_PENCE)
})

test('create: the order-components drift is clamped to the column too', async () => {
  const order = candidate({ subtotalForeign: 10, taxForeign: 0, totalForeign: 30_000_000, lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }] })
  const raw = orderTotalDriftPence(order)
  console.log(`# precondition: raw component drift=${raw}`)
  assert.ok(raw > MAX_ADVISORY_PENCE)
  const { port, upserts } = makePort({ createCandidates: [order] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.totalMismatchPence, MAX_ADVISORY_PENCE)
})

test('create: a small component drift does NOT hide a larger payload discrepancy (and the reverse)', async () => {
  // VAT-inclusive, gross discount 30 (embedded VAT 5.00); components off by 2p, payload off by 502p.
  const both = candidate({
    subtotalForeign: 100, taxForeign: 15, discountAmount: 30, taxRatePercent: 0.2, pricesIncludeVat: true, totalForeign: 90.02,
    lines: [{ sku: 'A', qty: 1, taxForeign: 20, totalForeign: 100, description: 'Widget' }],
  })
  console.log(`# precondition A: component=${orderTotalDriftPence(both)}p payload=${payloadTotalMismatchPence(both, buildPushInput(both, '301'))}p`)
  assert.equal(orderTotalDriftPence(both), 2)
  assert.equal(payloadTotalMismatchPence(both, buildPushInput(both, '301')), 502)
  const a = makePort({ createCandidates: [both] })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', a.port, { now: NOW })
  assert.equal(a.upserts[0].create.totalMismatchPence, 502)
  // Reverse: payload reconciles (lines add up to the total) but the subtotal field is wrong by 300p.
  const reverse = candidate({
    subtotalForeign: 103, taxForeign: 20, totalForeign: 120,
    lines: [{ sku: 'A', qty: 1, taxForeign: 20, totalForeign: 100, description: 'Widget' }],
  })
  console.log(`# precondition B: component=${orderTotalDriftPence(reverse)}p payload=${String(payloadTotalMismatchPence(reverse, buildPushInput(reverse, '301')))}`)
  assert.equal(orderTotalDriftPence(reverse), 300)
  assert.equal(payloadTotalMismatchPence(reverse, buildPushInput(reverse, '301')), null)
  const b = makePort({ createCandidates: [reverse] })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', b.port, { now: NOW })
  assert.equal(b.upserts[0].create.totalMismatchPence, 300)
  assert.equal(b.upserts[0].create.state, 'SYNCED')
})

test('orderTotalDriftPence is exact Decimal arithmetic and scales by the order currency', () => {
  const o = { subtotalForeign: '0.1', taxForeign: '0.2', taxRatePercent: null, shippingForeign: 0, discountAmount: 0, totalForeign: '0.31', pricesIncludeVat: false }
  assert.equal(orderTotalDriftPence(o), 1) // 0.1 + 0.2 is exactly 0.3, one penny from 0.31
  assert.equal(orderTotalDriftPence({ ...o, subtotalForeign: 1000, taxForeign: 0, totalForeign: 1002 }, 'JPY'), 2)
  assert.equal(orderTotalDriftPence({ ...o, subtotalForeign: 1, taxForeign: 0, totalForeign: 1.002 }, 'KWD'), 2)
})

test('create: an order with a NULL currency still ends SYNCED after the warehouse accepted it', async () => {
  const order = candidate({ currency: null as unknown as string })
  let pushed = 0
  const { port, upserts } = makePort({ createCandidates: [order] })
  const errors: string[] = []
  const original = console.error
  console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
  let r
  try {
    r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW })
  } finally {
    console.error = original
  }
  console.log(`# precondition: pushed=${pushed} created=${r.created} state=${upserts[0]?.create.state} checkErrors=${errors.length}`)
  // Isolating arm: currency precision is TOTAL, so the checks actually EVALUATE (nothing needed catching).
  assert.deepEqual(errors, [])
  assert.equal(currencyMinorUnits(null), 2)
  assert.equal(currencyMinorUnits(undefined), 2)
  assert.equal(currencyMinorUnits(42 as unknown as string), 2)
  assert.equal(pushed, 1)
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1')
})

test('create: a component check that THROWS is contained locally; the payload check still runs and the link is SYNCED', async () => {
  // A getter that throws only on subtotalForeign, which only the component check reads.
  const order = candidate({
    taxForeign: 18, discountAmount: 12, taxRatePercent: 0.2, pricesIncludeVat: true, totalForeign: 108,
    lines: [{ sku: 'A', qty: 1, taxForeign: 20, totalForeign: 100, description: 'Widget' }],
  })
  Object.defineProperty(order, 'subtotalForeign', { get() { throw new Error('boom') } })
  const errors: string[] = []
  const original = console.error
  console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
  let upserts
  try {
    const made = makePort({ createCandidates: [order] })
    upserts = made.upserts
    const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', made.port, { now: NOW })
    assert.equal(r.created, 1)
  } finally {
    console.error = original
  }
  console.log(`# precondition: component errors=${errors.filter((e) => e.includes('component total check could not run')).length} recorded=${String(upserts?.[0]?.create.totalMismatchPence)}`)
  assert.equal(errors.filter((e) => e.includes('component total check could not run')).length, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1')
  assert.equal(upserts[0].create.totalMismatchPence, 200, 'the payload check still ran')
})

test('create: a courier task that cannot be recorded stays DUE on the link (written with it) and the next sweep records it with no order change, once', async () => {
  const fallbackPush = connector({ pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', courierFallback: true }) })
  const first = makePort({ createCandidates: [candidate()] })
  first.port.raiseOperatorTask = async () => { throw new Error('database unavailable') }
  const r1 = await runWmsOrderPushSweepCore(fallbackPush, 'mintsoft', first.port, { now: NOW })
  assert.equal(r1.created, 1)
  assert.equal(r1.operatorTaskErrors, 1, 'visible: the cron reports it')
  assert.equal(first.upserts[0].create.courierTaskService, 'Royal Mail', 'the due-marker is written in the same write as the SYNCED link')
  assert.equal(first.upserts[0].update.courierTaskService, 'Royal Mail')
  // Next sweep: nothing created, nothing amended; the link carries the marker and the pass records the task.
  const cleared: string[] = []
  const next = makePort({})
  next.port.courierTasksDue = async () => [{ orderId: 'so-1', externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', orderNumber: 'SO-1', service: 'Royal Mail' }]
  next.port.clearCourierTaskDue = async (orderId, service) => { cleared.push(`${orderId}:${service}`) }
  const r2 = await runWmsOrderPushSweepCore(connector(), 'mintsoft', next.port, { now: NOW })
  assert.equal(r2.operatorTasksRaised, 1)
  assert.deepEqual(next.tasks.map((t) => [t.reason, t.externalOrderId]), [['COURIER_FALLBACK', 'wms-1']])
  assert.match(next.tasks[0].queryText, /'Royal Mail'/)
  assert.deepEqual(cleared, ['so-1:Royal Mail'])
})

test('create: the courier marker and task name the service of the RELOADED order, not the candidate list\'s earlier read', async () => {
  const fallbackPush = connector({ pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', courierFallback: true }) })
  const h = makePort({ createCandidates: [candidate({ shippingService: 'Royal Mail' })] })
  h.port.reloadOrderForPush = async () => ({ shippingService: 'DPD Next Day', erasedAt: null })
  const r = await runWmsOrderPushSweepCore(fallbackPush, 'mintsoft', h.port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(h.upserts[0].create.courierTaskService, 'DPD Next Day')
  assert.match(h.tasks[0].queryText, /'DPD Next Day'/)
  assert.equal(h.tasks[0].dedupeBasis, 'courier-fallback:DPD Next Day@2026-06-26T00:00:00.000Z', 'the episode is the create time')
})

test('courier tasks are keyed to the service: a fallback for another service is a different task with its own text', async () => {
  const a = makePort({})
  const b = makePort({})
  const run = (h: ReturnType<typeof makePort>, service: string) => {
    h.port.courierTasksDue = async () => [{ orderId: 'so-1', externalOrderId: 'wms-1', externalOrderNumber: null, orderNumber: 'SO-1', service }]
    return runWmsOrderPushSweepCore(connector(), 'mintsoft', h.port, { now: NOW })
  }
  await run(a, 'Royal Mail')
  await run(b, 'DPD Next Day')
  assert.notEqual(a.tasks[0].dedupeBasis, b.tasks[0].dedupeBasis)
  assert.match(b.tasks[0].queryText, /DPD Next Day/)
  assert.doesNotMatch(b.tasks[0].queryText, /Royal Mail/)
})

test('create: a normal (no-fallback) push raises no courier task', async () => {
  const { port, tasks } = makePort({ createCandidates: [candidate()] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(tasks.length, 0)
})

test('create: a candidate whose warehouse is not bound is skipped (no write)', async () => {
  const { port, upserts } = makePort({ createCandidates: [candidate({ shipFromWarehouseId: 'wh-OTHER' })] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 0)
  assert.equal(upserts.length, 0)
})

// --- o3d-5r8: claim-under-lock before the remote create ---

test('create: the order is claimed BEFORE the WMS is called', async () => {
  const order: string[] = []
  const { port, claims } = makePort({ createCandidates: [candidate()] })
  const originalClaim = port.claimForCreate
  port.claimForCreate = async (orderId, connectorId, ts) => { order.push('claim'); return originalClaim(orderId, connectorId, ts) }
  const tracked = connector({ pushOrder: async () => { order.push('push'); return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' } } })
  const r = await runWmsOrderPushSweepCore(tracked, 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.deepEqual(claims, ['so-1'])
  assert.deepEqual(order, ['claim', 'push'])
})

test('create: a refused claim (order deleted / owned elsewhere) never reaches the WMS', async () => {
  let pushed = 0
  const tracked = connector({ pushOrder: async () => { pushed += 1; return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' } } })
  const { port, upserts, events } = makePort({ createCandidates: [candidate()], claimForCreate: async () => false })
  const r = await runWmsOrderPushSweepCore(tracked, 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(r.created, 0)
  assert.equal(r.failed, 0)
  assert.equal(r.deadLettered, 0)
  // A refused claim is not the order's fault: no link write, no attempt burned, no audit noise.
  assert.equal(upserts.length, 0)
  assert.equal(events.length, 0)
})

test('create: a claim error skips the order without calling the WMS or burning an attempt', async () => {
  let pushed = 0
  const tracked = connector({ pushOrder: async () => { pushed += 1; return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' } } })
  const { port, upserts } = makePort({
    createCandidates: [candidate({ pushAttempts: 4 })],
    claimForCreate: async () => { throw new Error('db down') },
  })
  const r = await runWmsOrderPushSweepCore(tracked, 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(r.created, 0)
  assert.equal(r.deadLettered, 0)
  assert.equal(upserts.length, 0)
  // The order is skipped and retried, but the sweep could not decide it: counted, and the cron answers failed (500), not a healthy 200.
  assert.equal(r.claimErrors, 1)
  assert.equal(cronOutcome('wms-order-push', r as never), 'failed')
})

test('create: a withdrawal fence check that THROWS skips the order (fail closed) and fails the run; a refusal by the fence is a decision, not an error', async () => {
  let pushed = 0
  const tracked = connector({ pushOrder: async () => { pushed += 1; return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' } } })
  const { port } = makePort({ createCandidates: [candidate()] })
  port.verifyWithdrawalFence = async () => { throw new Error('storefront unreadable') }
  const thrown = await runWmsOrderPushSweepCore(tracked, 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(thrown.fenceCheckErrors, 1)
  assert.equal(cronOutcome('wms-order-push', thrown as never), 'failed')

  const refusing = makePort({ createCandidates: [candidate()] })
  refusing.port.verifyWithdrawalFence = async () => false
  const refused = await runWmsOrderPushSweepCore(tracked, 'mintsoft', refusing.port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(refused.fenceCheckErrors, 0)
  assert.equal(cronOutcome('wms-order-push', refused as never), 'ok')
})

test('create: a push failure increments attempts and stays PENDING_CREATE', async () => {
  const failing = connector({ pushOrder: async () => { throw new Error('boom') } })
  const { port, upserts } = makePort({ createCandidates: [candidate({ pushAttempts: 1 })] })
  const r = await runWmsOrderPushSweepCore(failing, 'mintsoft', port, { now: NOW })
  assert.equal(r.failed, 1)
  assert.equal(r.deadLettered, 0)
  assert.equal(upserts[0].update.state, 'PENDING_CREATE')
  assert.equal(upserts[0].update.attempts, 2)
  assert.equal(upserts[0].update.lastError, 'boom')
})

test('create: the 5th consecutive failure dead-letters', async () => {
  const failing = connector({ pushOrder: async () => { throw new Error('still down') } })
  const { port, upserts } = makePort({ createCandidates: [candidate({ pushAttempts: 4 })] })
  const r = await runWmsOrderPushSweepCore(failing, 'mintsoft', port, { now: NOW })
  assert.equal(r.deadLettered, 1)
  assert.equal(r.failed, 0)
  assert.equal(upserts[0].update.state, 'DEAD_LETTER')
  assert.equal(upserts[0].update.attempts, 5)
})

test('outbound-write hold: a HELD create spends no attempt and never dead-letters, even as the 5th failure; an ordinary one still does', async () => {
  const { outboundWriteRefusal, OutboundWriteHeldError } = await import('../lib/security/outbound-write-grant')
  const refusal = outboundWriteRefusal({ connectorName: 'Mintsoft', method: 'PUT', url: 'https://api.mintsoft.co.uk/api/Order', writeScopeId: '89', env: {} })
  assert.ok(refusal, 'precondition: the real refusal path refused the create')
  // mintsoftRequest turns the hold into a returned error and createOrder rethrows it as a plain Error.
  const heldText = new OutboundWriteHeldError(refusal, 0).message
  console.log('precondition (held create): order is on its 5th attempt (pushAttempts 4), where an ordinary failure dead-letters')

  const held = connector({ pushOrder: async () => { throw new Error(heldText) } })
  const heldPort = makePort({ createCandidates: [candidate({ pushAttempts: 4 })] })
  const heldResult = await runWmsOrderPushSweepCore(held, 'mintsoft', heldPort.port, { now: NOW })
  assert.equal(heldResult.deadLettered, 0)
  assert.equal(heldResult.failed, 1)
  assert.equal(heldPort.ownedWrites.length, 1, 'the held write went through the claim-owned compare-and-set')
  assert.equal(heldPort.ownedWrites[0].data.state, 'PENDING_CREATE')
  assert.equal(heldPort.ownedWrites[0].data.attempts, 4, 'no attempt was spent')
  assert.match(String(heldPort.ownedWrites[0].data.lastError), /Outbound write HELD/)
  // THE DISPATCH STAMP: lastAttemptAt is what makes a later sweep park the link AMBIGUOUS_CREATE. A proven
  // pre-send hold sent nothing, so it must leave none, and the link must be claimable again after the lease.
  const { decideCreateClaim } = await import('../lib/domain/wms/order-push-sweep')
  const later = new Date(NOW().getTime() + 60 * 60 * 1000) // an hour: well past the 5-minute create lease
  assert.equal(heldPort.upserts.length, 0, 'and no unconditional upsert was made')
  assert.equal(heldPort.link.lastAttemptAt, null, 'a held create leaves no dispatch stamp')
  assert.equal(decideCreateClaim({ state: heldPort.link.state, lastAttemptAt: heldPort.link.lastAttemptAt }, later), 'CLAIM', 'a later sweep, after the lease and after a grant, offers it for create again')

  const ordinary = connector({ pushOrder: async () => { throw new Error('still down') } })
  const controlPort = makePort({ createCandidates: [candidate({ pushAttempts: 4 })] })
  const controlResult = await runWmsOrderPushSweepCore(ordinary, 'mintsoft', controlPort.port, { now: NOW })
  assert.equal(controlResult.deadLettered, 1, 'the control: the same order with an ordinary failure dead-letters')
  const stamped = makePort({ createCandidates: [candidate({ pushAttempts: 1 })] })
  await runWmsOrderPushSweepCore(ordinary, 'mintsoft', stamped.port, { now: NOW })
  assert.ok(stamped.upserts[0].update.lastAttemptAt instanceof Date, 'control: an ordinary failure keeps the stamp')
  assert.equal(decideCreateClaim({ state: 'PENDING_CREATE', lastAttemptAt: stamped.upserts[0].update.lastAttemptAt as Date }, later), 'PARK_AMBIGUOUS', 'control: and a later sweep parks it ambiguous, which is the path the hold must not take')
})

test('o3d-92fu create: a line with no SKU parks VALIDATION_FAILED — no claim, no remote call, no dead letter', async () => {
  // This test used to assert the order was DEAD_LETTERED. That was the bug: buildPushInput ran
  // after the claim, so a purely LOCAL failure left a PENDING_CREATE claim that aged into
  // DEAD_LETTER — and the delete guard blocks on every link, so the order became permanently
  // undeletable for an error that never touched the WMS.
  let pushed = 0
  const { port, upserts, claims, events, validationFailures } = makePort({
    createCandidates: [candidate({ lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] })],
  })
  const r = await runWmsOrderPushSweepCore(
    connector({ pushOrder: async () => { pushed += 1; return okPush() } }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.validationFailed, 1)
  assert.equal(r.deadLettered, 0)
  // NOT counted as a push failure: `failed` means "we talked to the WMS and it did not work",
  // and reporting one that never happened sends an operator to the connector.
  assert.equal(r.failed, 0)
  assert.equal(pushed, 0, 'the connector must never be called for a payload that could not be built')
  assert.deepEqual(claims, [], 'no claim may be taken before the payload is known to build')
  assert.equal(validationFailures.length, 1)
  assert.equal(validationFailures[0].orderId, 'so-1')
  assert.match(validationFailures[0].error, /no SKU/i)
  // The disposition goes through the LOCK-GUARDED write, never the plain upsert: the candidate
  // list was read earlier, so an unconditional write could stamp this over a link another worker
  // has already pushed and SYNCED.
  assert.deepEqual(upserts, [])
  const audited = events.filter((e) => e.action === 'order_validate')
  assert.equal(audited.length, 1)
  assert.equal(audited[0].outcome, 'FAILED')
  assert.deepEqual((audited[0].after as { remoteCallMade: boolean }).remoteCallMade, false)
})

test('create: an order of FEE lines only parks VALIDATION_FAILED - no claim, no pushOrder (a live Mintsoft order is never created item-less)', async () => {
  let pushed = 0
  const feeOnly = [
    { sku: '', qty: 1, taxForeign: 1.26, totalForeign: 6, description: 'EU Import Duty', wclcFeeKind: 'duty_flat', productId: null, externalLineItemId: null },
    { sku: '', qty: 1, taxForeign: 0.84, totalForeign: 4, description: 'EU Customs Fee', wclcFeeKind: 'uhf', productId: null, externalLineItemId: null },
  ]
  const { port, upserts, claims, validationFailures } = makePort({ createCandidates: [candidate({ lines: feeOnly })] })
  const r = await runWmsOrderPushSweepCore(
    connector({ pushOrder: async () => { pushed += 1; return okPush() } }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.validationFailed, 1)
  assert.equal(r.deadLettered, 0)
  assert.equal(r.failed, 0)
  assert.equal(pushed, 0, 'pushOrder must not be called')
  assert.deepEqual(claims, [], 'no claim before the payload is known to build')
  assert.deepEqual(upserts, [])
  assert.equal(validationFailures.length, 1)
  assert.match(validationFailures[0].error, /only fee lines/)
  // Control: the same order with a goods line pushes.
  let pushedControl = 0
  const control = makePort({ createCandidates: [candidate({ lines: [...feeOnly, { sku: 'SKU-A', qty: 1, taxForeign: 2, totalForeign: 10, description: 'Widget', productId: 'p1', externalLineItemId: 5, wclcFeeKind: null }] })] })
  await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushedControl += 1; return okPush() } }), 'mintsoft', control.port, { now: NOW })
  assert.equal(pushedControl, 1, 'control: with goods the order is pushed')
})

test('create: an order with no street line on either address parks VALIDATION_FAILED with the single-sourced reason, no remote call', async () => {
  let pushed = 0
  const { port, claims, validationFailures } = makePort({
    createCandidates: [candidate({ shippingAddress: { firstName: 'Gina' }, billingAddress: { firstName: 'Bea' } })],
  })
  const r = await runWmsOrderPushSweepCore(
    connector({ pushOrder: async () => { pushed += 1; return okPush() } }),
    'mintsoft', port, { now: NOW },
  )
  console.log(`# precondition: validationFailed=${r.validationFailed} pushed=${pushed}`)
  assert.equal(r.validationFailed, 1)
  assert.equal(pushed, 0)
  assert.deepEqual(claims, [])
  assert.match(validationFailures[0].error, /street line/)
})

test('o3d-92fu create: a disposition REFUSED under the lock is skipped, not audited', async () => {
  // recordValidationFailure returns false when the order was deleted or the link has moved on
  // (another worker claimed and pushed it between the candidate read and here). Recording an
  // outcome for an order this pass no longer owns would be a fabricated timeline entry.
  const { port, events, upserts } = makePort({
    createCandidates: [candidate({ lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] })],
    recordValidationFailure: async () => false,
  })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.validationFailed, 0)
  assert.equal(r.failed, 0)
  assert.equal(r.deadLettered, 0)
  assert.deepEqual(upserts, [])
  assert.deepEqual(events.filter((e) => e.action === 'order_validate'), [])
})

test('o3d-92fu create: a validation failure spends NO push attempt and never dead-letters', async () => {
  // `attempts` is the delete guard's evidence: 0 means "provably never reached the WMS", and
  // anything above it means earlier calls happened and may have partially succeeded. Counting this
  // failure against the retry ladder would forge remote history — and at 4 attempts it dead-letters
  // the order on this very sweep, which is exactly what the old shared catch did.
  //
  // The value itself is preserved by the lock-guarded write (which re-reads it under the lock
  // rather than trusting the candidate snapshot), so what is pinned here is that the SWEEP writes
  // no attempt bookkeeping of its own on this path.
  const { port, upserts, validationFailures } = makePort({
    createCandidates: [candidate({ pushAttempts: 4, lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] })],
  })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.validationFailed, 1)
  assert.equal(r.deadLettered, 0)
  assert.equal(r.failed, 0)
  assert.equal(validationFailures.length, 1)
  assert.deepEqual(upserts, [], 'no attempts/state bookkeeping may be written outside the lock')
})

test('o3d-92fu create: a whole batch of malformed orders does NOT starve the valid one behind them', async () => {
  // The regression test for the fix that was TRIED AND REVERTED (e5b57e1a). Persisting nothing
  // for a local validation failure made the order deletable again but left it eligible forever:
  // createCandidates selects `no link OR PENDING_CREATE` ordered by updatedAt ASC, take
  // batchSize — so batchSize malformed orders are re-selected every sweep and no later VALID
  // order is ever pushed to the warehouse.
  //
  // The port below applies that REAL selection rule against a tiny in-memory catalogue, so the
  // starvation can actually arise rather than being assumed away by a fixed candidate list.
  const BATCH = 3
  const links = new Map<string, { state: string; attempts: number }>()
  const orders = [
    ...Array.from({ length: BATCH }, (_, i) => candidate({
      id: `bad-${i}`, orderNumber: `SO-BAD-${i}`,
      lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }],
    })),
    candidate({ id: 'good-1', orderNumber: 'SO-GOOD' }),
  ]
  const pushedOrders: string[] = []
  const port: WmsOrderPushPort = {
    activeBindings: async () => BINDINGS,
    releasableHeldOrders: async () => [],
    createCandidates: async (_c, _w, limit) => orders
      .filter((o) => { const link = links.get(o.id); return !link || link.state === 'PENDING_CREATE' })
      .slice(0, limit)
      .map((o) => ({ ...o, pushAttempts: links.get(o.id)?.attempts ?? 0 })),
    // Deliberately absent: this test is about the CREATE queue, and a revalidation pass that
    // re-queued the bad orders would mask the very starvation being pinned.
    claimForCreate: async () => 'CLAIMED' as const,
    // Models the production write: refuses unless the link is still absent or PENDING_CREATE.
    recordValidationFailure: async (orderId) => {
      const existing = links.get(orderId)
      if (existing && existing.state !== 'PENDING_CREATE') return false
      links.set(orderId, { state: 'VALIDATION_FAILED', attempts: existing?.attempts ?? 0 })
      return true
    },
    verifiableLinks: async () => [],
    updatableLinks: async () => [],
    holdableLinks: async () => [],
    cancellableLinks: async () => [],
    upsertByOrder: async (orderId, _create, update) => {
      const existing = links.get(orderId) ?? { state: 'PENDING_CREATE', attempts: 0 }
      links.set(orderId, {
        state: (update.state as string) ?? existing.state,
        attempts: (update.attempts as number) ?? existing.attempts,
      })
    },
    updateLink: async () => {},
    updateLinkIfState: async () => true,
    recordEvent: async () => {},
  }
  const conn = connector({ pushOrder: async () => { pushedOrders.push('push'); return okPush() } })

  const first = await runWmsOrderPushSweepCore(conn, 'mintsoft', port, { batchSize: BATCH, now: NOW })
  assert.equal(first.validationFailed, BATCH)
  assert.equal(first.created, 0, 'the valid order is behind the batch boundary on the first sweep')

  const second = await runWmsOrderPushSweepCore(conn, 'mintsoft', port, { batchSize: BATCH, now: NOW })
  assert.equal(second.created, 1, 'the valid order must be reachable once the malformed ones leave the queue')
  assert.equal(second.validationFailed, 0)
  assert.equal(links.get('good-1')?.state, 'SYNCED')
})

test('o3d-92fu revalidate: a link whose payload builds again is re-queued for create, attempts intact', async () => {
  // o3d-2k5r r3: attempts 2 makes this an AMBIGUOUS claim, so the re-queue now rests on the
  // warehouse's own word rather than on IMS's. MISSING is the only answer that grants it.
  const link = revalidateLink({ lastError: 'Sales order has a line with no SKU; cannot push to WMS', attempts: 2, dispatchedCallFloor: 2 })
  const { port, updates, events } = makePort({ revalidatable: { links: [link], total: 1 } })
  const r = await runWmsOrderPushSweepCore(
    connector({ probeOrderPresence: async () => 'MISSING' }), 'mintsoft', port, { now: NOW },
  )
  assert.equal(r.revalidated, 1)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].id, 'link-1')
  assert.equal(updates[0].data.state, 'PENDING_CREATE')
  assert.equal(updates[0].data.lastError, null)
  // o3d-2k5r r2. The lease clear is STILL intended — without it the rotation stamp written a
  // moment ago makes claimForCreate refuse the re-queued order for a full five minutes — but it
  // is only safe because the write is a COMPARE-AND-SET on VALIDATION_FAILED. That predicate is
  // the load-bearing half of this assertion, not an implementation detail: it is what proves
  // the column being cleared is this pass's own rotation stamp and never another worker's LIVE
  // create lease (a claim can only be granted from PENDING_CREATE, so no claim can exist while
  // the CAS matches). Assert the two together, or the next reader deletes the guard and keeps
  // the wipe.
  assert.equal(updates[0].ifState, 'VALIDATION_FAILED', 'the promote must be state-guarded')
  assert.equal(updates[0].data.lastAttemptAt, null)
  // attempts is NOT reset: remote attempts already spent still count against MAX_ATTEMPTS, or a
  // broken order could ride the retry ladder forever by failing validation in between.
  assert.equal(updates[0].data.attempts, undefined)
  const audited = events.filter((e) => e.action === 'order_validate')
  assert.equal(audited.length, 1)
  assert.equal(audited[0].outcome, 'SUCCEEDED')
  // The audit must say WHICH licence the promote rested on. An auditor should never have to
  // infer "we asked the warehouse" from the absence of anything saying we did not.
  assert.equal((audited[0].after as Record<string, unknown>).warehouseAbsenceProved, true)
})

test('o3d-2k5r r3 revalidate: a disposition that PROVES no call was dispatched is re-queued with no probe at all', async () => {
  // The bottom rung, and the only shape re-queued on IMS's own authority: attempts 0, minted by
  // recordValidationFailure's create branch from an ABSENT link. It must not cost a remote call —
  // this pass runs every sweep, and the whole design rests on it being local.
  const probes: string[] = []
  const link = revalidateLink({ lastError: 'Sales order has a line with no SKU; cannot push to WMS', attempts: 0 })
  const { port, updates, events } = makePort({ revalidatable: { links: [link], total: 1 } })
  const r = await runWmsOrderPushSweepCore(
    connector({ probeOrderPresence: async (n) => { probes.push(n); return 'MISSING' } }), 'mintsoft', port, { now: NOW },
  )
  assert.equal(r.revalidated, 1)
  assert.equal(r.revalidateAmbiguous, 0)
  assert.deepEqual(probes, [], 'a provably pre-call disposition costs no WMS request')
  assert.equal(updates[0].data.state, 'PENDING_CREATE')
  const audited = events.filter((e) => e.action === 'order_validate')
  assert.equal((audited[0].after as Record<string, unknown>).warehouseAbsenceProved, false)
})

test('o3d-92fu revalidate: still-failing for the SAME reason re-stamps the rotation and audits NOTHING', async () => {
  // The issue is explicit that the disposition must be recorded ONCE. The old behaviour audited
  // FAILED and incremented `failed` on every single sweep for the same unpushable order.
  const message = 'Sales order has a line with no SKU; cannot push to WMS'
  const link = revalidateLink({
    lastError: message,
    order: { ...candidate({ lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] }), shipFromWarehouseId: 'wh-1' },
  })
  const { port, updates, events } = makePort({ revalidatable: { links: [link], total: 1 } })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.revalidated, 0)
  assert.equal(r.validationFailed, 0)
  assert.equal(r.failed, 0)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].data.state, undefined, 'it stays VALIDATION_FAILED')
  assert.deepEqual(updates[0].data.lastAttemptAt, NOW(), 'restamped so the rotation moves on')
  assert.deepEqual(events.filter((e) => e.action === 'order_validate'), [])
})

test('o3d-92fu revalidate: a CHANGED reason is audited, because it is new information', async () => {
  const link = revalidateLink({
    lastError: 'some older reason',
    order: { ...candidate({ lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] }), shipFromWarehouseId: 'wh-1' },
  })
  const { port, events } = makePort({ revalidatable: { links: [link], total: 1 } })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  const audited = events.filter((e) => e.action === 'order_validate')
  assert.equal(audited.length, 1)
  assert.equal(audited[0].outcome, 'FAILED')
  assert.match(String(audited[0].error), /no SKU/i)
})

test('o3d-92fu revalidate: the bounded pass SAYS what it did not get to', async () => {
  // A bounded sweep that reports only what it processed reads as "covered everything".
  const link = revalidateLink()
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    const { port } = makePort({ revalidatable: { links: [link], total: 40 } })
    await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { batchSize: 1, now: NOW })
  } finally {
    console.warn = originalWarn
  }
  const notice = warnings.find((line) => line.includes('VALIDATION_FAILED'))
  assert.ok(notice, 'the overflow must be logged')
  assert.match(notice!, /40 orders are parked/)
  assert.match(notice!, /remaining 39/)
  assert.match(notice!, /NOT dropped/)
})

test('o3d-2k5r r2 revalidate: a link that LEFT VALIDATION_FAILED before the write is not re-queued', async () => {
  // The hazard this closes. Two sweeps read the same VALIDATION_FAILED link. A promotes it,
  // claims it under the order row lock and is inside pushOrder; B then reaches this write. The
  // old bare `update({ where: { id } })` had no predicate, so B stamped PENDING_CREATE back over
  // A's claim AND nulled A's live lease — and B's own claim check hits
  // `if (!existing.lastAttemptAt) return true`, so B pushed the same order again. Two warehouse
  // orders, goods shipped twice.
  // attempts 0 deliberately: this test is about the COMPARE-AND-SET on the promote, and at
  // attempts > 0 the ambiguity gate (o3d-2k5r r3) refuses before the write is ever attempted, so
  // the CAS would never be exercised and the test would pass for the wrong reason.
  const link = revalidateLink({ lastError: 'Sales order has a line with no SKU; cannot push to WMS', attempts: 0 })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  let r
  let guardMisses
  try {
    const port = makePort({
      revalidatable: { links: [link], total: 1 },
      // Worker A got there first: by the time this write lands the link is A's live claim.
      stateAtWrite: () => 'PENDING_CREATE',
    })
    guardMisses = port.guardMisses
    r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port.port, { now: NOW })
    assert.deepEqual(port.updates, [], 'nothing may be written over the other worker')
    assert.deepEqual(port.events.filter((e) => e.action === 'order_validate'), [], 'and nothing audited')
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 0, 'a write that did not apply is not a revalidation')
  assert.deepEqual(guardMisses, [{ id: 'link-1', fromState: 'VALIDATION_FAILED', actual: 'PENDING_CREATE' }])
  assert.ok(warnings.some((w) => w.includes('left VALIDATION_FAILED')), 'and the operator is told')
})

test('o3d-2k5r r2 revalidate: the RE-STAMP is state-guarded too, and a lost race audits nothing', async () => {
  // The same read-then-write window on the still-failing branch. Unguarded, this moved the
  // winning worker's lease clock forward and stamped a stale lastError onto a link that had
  // left this pass's jurisdiction.
  const link = revalidateLink({
    lastError: 'some older reason',
    order: { ...candidate({ lines: [{ sku: null, qty: 1, taxForeign: 0, totalForeign: 10, description: 'x' }] }), shipFromWarehouseId: 'wh-1' },
  })
  const { port, updates, events } = makePort({
    revalidatable: { links: [link], total: 1 },
    stateAtWrite: () => 'PENDING_CREATE',
  })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.deepEqual(updates, [])
  // The reason CHANGED, so the un-guarded version would have audited FAILED here.
  assert.deepEqual(events.filter((e) => e.action === 'order_validate'), [])
})

test('o3d-2k5r r2 revalidate: a link carrying a WMS ORDER ID is NOT re-queued — the re-queue reads the delete guard\'s rule', async () => {
  // The MEDIUM. `revalidatableLinks` filtered on state and order eligibility only, so a link the
  // hard-delete guard REFUSES to let go of ("a call may have been dispatched") was promoted
  // straight back into createCandidates — which selects on state alone — and re-pushed with no
  // verification. The comment on the guard says such a link can carry a REAL external id, so
  // that re-push mints a second warehouse order and overwrites the first id.
  const link = revalidateLink({ attempts: 1, dispatchedCallFloor: 1, externalOrderId: 'wms-77' })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  let r
  try {
    const { port, updates, events } = makePort({ revalidatable: { links: [link], total: 1 } })
    r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
    assert.deepEqual(updates, [], 'not promoted, and not re-stamped either')
    assert.deepEqual(events.filter((e) => e.action === 'order_validate'), [])
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 0)
  const notice = warnings.find((w) => w.includes('NOT re-queued'))
  assert.ok(notice, 'an unpromotable parked link must be surfaced, not silently skipped')
  assert.match(notice!, /wms-77/)
})

test('o3d-2k5r r2 revalidate: a PUSH STAMP with no id blocks the re-queue as well', async () => {
  // The other half of the same rule. A released HELD link keeps its pushedAt, and can then be
  // converted to VALIDATION_FAILED — so this shape is reachable, unlike the attempts-0 variant
  // the old predicate comment claimed to catch.
  const link = revalidateLink({ attempts: 1, dispatchedCallFloor: 1, pushedAt: new Date('2026-06-01T00:00:00.000Z') })
  const originalWarn = console.warn
  console.warn = () => {}
  let r
  try {
    const { port, updates } = makePort({ revalidatable: { links: [link], total: 1 } })
    r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
    assert.deepEqual(updates, [])
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 0)
})

/**
 * o3d-2k5r r3 — a WMS that REMEMBERS what it was asked to create.
 *
 * The point of the double: "would this re-queue put a second order in the warehouse?" is then
 * answered BY THE WAREHOUSE, from what it was actually told, rather than asserted by the test. A
 * double whose presence probe returned a value the test hard-coded would agree with whichever rule
 * it was pointed at, and could not falsify either.
 */
function fakeWarehouse() {
  const created: string[] = []
  return {
    created,
    pushOrder: async (input: WmsOrderPushInput): Promise<WmsOrderPushResult> => {
      created.push(input.orderNumber)
      return { externalOrderId: `wms-${created.length}`, externalOrderNumber: `WN-${created.length}`, status: 'NEW' }
    },
    probeOrderPresence: async (orderNumber: string): Promise<'FOUND' | 'MISSING' | 'AMBIGUOUS'> =>
      (created.includes(orderNumber) ? 'FOUND' : 'MISSING'),
  }
}

test('o3d-2k5r r3 revalidate: a create that LANDED before the worker died is NOT re-queued — the second create is a second warehouse order', async () => {
  // THE SCENARIO, end to end, and the one the r2 rule got wrong.
  //
  // Sweep 1 — the create reaches the WMS and the worker dies before ANY writeback. Modelled by a
  // port whose link writes all throw, because that is what a killed process looks like from the
  // row's point of view: the create path's own failure write is `.catch(() => {})`-swallowed, so
  // the only thing left on the link is the claim claimForCreate wrote BEFORE the remote call —
  // PENDING_CREATE at attempts 0.
  const wms = fakeWarehouse()
  const conn = connector({ pushOrder: wms.pushOrder, probeOrderPresence: wms.probeOrderPresence })
  const dying = makePort({ createCandidates: [candidate()], failLinkWrites: true })
  const first = await runWmsOrderPushSweepCore(conn, 'mintsoft', dying.port, { now: NOW })
  assert.equal(wms.created.length, 1, 'the create DID reach the warehouse')
  assert.equal(first.created, 0, 'and IMS recorded nothing about it')

  // The lease then expires and the order stops building a payload (someone clears a SKU), so
  // recordValidationFailure CONVERTS the expired claim: attempts raised to AMBIGUOUS_DISPATCHED_CALL_FLOOR,
  // externalOrderId and pushedAt still null. That the real port writes exactly this shape is
  // proved in tests/wms-order-push-validation-disposition-port.test.ts.
  const converted = revalidateLink({
    dispatchedCallFloor: AMBIGUOUS_DISPATCHED_CALL_FLOOR,
    lastError: 'Sales order has a line with no SKU; cannot push to WMS',
  })

  // Sweep 2 — the data is fixed, so the payload builds again. `createCandidates` selects on STATE
  // alone, exactly as the production query does, so a promote is picked up by the create pass on
  // this same tick. Under the r2 rule that is precisely what happened.
  let second: ReturnType<typeof makePort>
  // eslint-disable-next-line prefer-const
  second = makePort({
    revalidatable: { links: [converted], total: 1 },
    createCandidates: () => (second.updates.some((u) => u.data.state === 'PENDING_CREATE') ? [candidate()] : []),
  })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  let r
  try {
    r = await runWmsOrderPushSweepCore(conn, 'mintsoft', second.port, { now: NOW })
  } finally {
    console.warn = originalWarn
  }

  // THE ASSERTION THAT MATTERS: the warehouse was not told to fulfil the same sale twice.
  assert.equal(wms.created.length, 1)
  assert.equal(r.created, 0)
  assert.equal(r.revalidated, 0)
  assert.equal(r.revalidateAmbiguous, 1)
  // Not silently dropped either: the rotation stamp moves so it does not wedge the head of the
  // batch, and the reason is persisted where the sync-exceptions inbox reads it.
  assert.equal(second.updates.length, 1)
  assert.equal(second.updates[0].ifState, 'VALIDATION_FAILED')
  assert.equal(second.updates[0].data.state, undefined, 'it stays VALIDATION_FAILED')
  assert.deepEqual(second.updates[0].data.lastAttemptAt, NOW())
  assert.match(String(second.updates[0].data.lastError), /may already have been dispatched/i)
  assert.match(String(second.updates[0].data.lastError), /ALREADY holds an order/i)
  const audited = second.events.filter((e) => e.action === 'order_validate')
  assert.equal(audited.length, 1)
  assert.equal(audited[0].outcome, 'FAILED')
  assert.equal((audited[0].after as Record<string, unknown>).remoteOutcomeAmbiguous, true)
  assert.ok(warnings.some((w) => w.includes('NOT re-queued')), 'and the operator is told')
})

test('o3d-2k5r r3 revalidate: the same ambiguous link IS re-queued once the warehouse says the order never arrived', async () => {
  // The guard has to be able to LET GO, or the previous test passes for a rule that simply never
  // re-queues anything. Identical link, identical connector — the only difference is that this
  // warehouse was never told to create it, so its own probe answers MISSING.
  const wms = fakeWarehouse()
  const conn = connector({ pushOrder: wms.pushOrder, probeOrderPresence: wms.probeOrderPresence })
  const converted = revalidateLink({ dispatchedCallFloor: AMBIGUOUS_DISPATCHED_CALL_FLOOR, lastError: 'Sales order has a line with no SKU; cannot push to WMS' })
  let harness: ReturnType<typeof makePort>
  // eslint-disable-next-line prefer-const
  harness = makePort({
    revalidatable: { links: [converted], total: 1 },
    createCandidates: () => (harness.updates.some((u) => u.data.state === 'PENDING_CREATE') ? [candidate()] : []),
  })
  const r = await runWmsOrderPushSweepCore(conn, 'mintsoft', harness.port, { now: NOW })
  assert.equal(r.revalidated, 1)
  assert.equal(r.revalidateAmbiguous, 0)
  assert.equal(r.created, 1)
  assert.deepEqual(wms.created, ['SO-1'], 'and the order the warehouse never had is now there, once')
  assert.equal(harness.updates[0].data.state, 'PENDING_CREATE')
})

test('o3d-2k5r r3 revalidate: a connector that CANNOT prove absence never gets the benefit of the doubt', async () => {
  // No probe is not "no order". A connector without probeOrderPresence must leave the link parked
  // for a human, not fall back to the r2 behaviour of promoting on spent attempts alone.
  const wms = fakeWarehouse()
  const converted = revalidateLink({ dispatchedCallFloor: AMBIGUOUS_DISPATCHED_CALL_FLOOR })
  let harness: ReturnType<typeof makePort>
  // eslint-disable-next-line prefer-const
  harness = makePort({
    revalidatable: { links: [converted], total: 1 },
    createCandidates: () => (harness.updates.some((u) => u.data.state === 'PENDING_CREATE') ? [candidate()] : []),
  })
  const originalWarn = console.warn
  console.warn = () => {}
  let r
  try {
    r = await runWmsOrderPushSweepCore(connector({ pushOrder: wms.pushOrder }), 'mintsoft', harness.port, { now: NOW })
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 0)
  assert.equal(r.revalidateAmbiguous, 1)
  assert.deepEqual(wms.created, [])
  assert.match(String(harness.updates[0].data.lastError), /cannot check whether such an order exists/i)
})

test('o3d-2k5r r3 revalidate: a THROWN presence probe is not absence either, and does not fail the sweep', async () => {
  const converted = revalidateLink({ dispatchedCallFloor: AMBIGUOUS_DISPATCHED_CALL_FLOOR })
  const { port, updates } = makePort({ revalidatable: { links: [converted], total: 1 } })
  const originalWarn = console.warn
  console.warn = () => {}
  let r
  try {
    r = await runWmsOrderPushSweepCore(
      connector({ probeOrderPresence: async () => { throw new Error('WMS unreachable') } }),
      'mintsoft', port, { now: NOW },
    )
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 0)
  assert.equal(r.revalidateAmbiguous, 1)
  assert.equal(r.failed, 0, 'nothing was sent, so this is not a push failure')
  assert.match(String(updates[0].data.lastError), /presence check failed/i)
})

test('o3d-2k5r r3 revalidate: the probe budget DELAYS a decision, it never makes one', async () => {
  // The pass is otherwise local, so the probe is bounded per sweep. Over budget must park the
  // link with a reason that says "later", not re-queue it and not close it out.
  const wms = fakeWarehouse()
  const conn = connector({ pushOrder: wms.pushOrder, probeOrderPresence: wms.probeOrderPresence })
  const links = Array.from({ length: 6 }, (_, i) => revalidateLink({
    id: `link-${i}`,
    orderId: `so-${i}`,
    dispatchedCallFloor: AMBIGUOUS_DISPATCHED_CALL_FLOOR,
    order: { ...candidate({ id: `so-${i}`, orderNumber: `SO-${i}` }), shipFromWarehouseId: 'wh-1' },
  }))
  const { port, updates } = makePort({ revalidatable: { links, total: 6 } })
  const originalWarn = console.warn
  console.warn = () => {}
  let r
  try {
    r = await runWmsOrderPushSweepCore(conn, 'mintsoft', port, { batchSize: 6, now: NOW })
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.revalidated, 5, 'five probes were affordable')
  assert.equal(r.revalidateAmbiguous, 1, 'and the sixth waits rather than being decided without one')
  const parked = updates.find((u) => u.data.state === undefined)
  assert.match(String(parked!.data.lastError), /budget \(5\) is spent/)
  assert.match(String(parked!.data.lastError), /re-checked on a later sweep/)
})

test('o3d-2k5r r2 release: the HELD reset is state-guarded — a link that moved on keeps its new id', async () => {
  // The THIRD write in this sweep that re-opens a create, and the same hazard: this one nulls
  // externalOrderId. A releases the link, claims it and pushes it to SYNCED under a FRESH WMS
  // id; B's unguarded release then stamped PENDING_CREATE back over that and DISCARDED the new
  // id, so the next sweep created a second warehouse order and IMS no longer held a reference
  // to the first.
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  let r
  try {
    const { port, updates, events } = makePort({
      releasable: [heldLink()],
      stateAtWrite: () => 'SYNCED',
    })
    r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
    assert.deepEqual(updates, [])
    assert.deepEqual(events.filter((e) => e.action === 'order_release'), [])
  } finally {
    console.warn = originalWarn
  }
  assert.equal(r.released, 0)
  assert.ok(warnings.some((w) => w.includes('left HELD')))
})

test('o3d-2k5r r2 release: the winning worker DOES release, guarded on HELD', async () => {
  // The negative above is only worth anything if the guarded write applies in the normal case.
  const { port, updates } = makePort({ releasable: [heldLink()] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.released, 1)
  assert.equal(updates[0].ifState, 'HELD')
  assert.equal(updates[0].data.externalOrderId, null)
})

test('release: a HELD link is reset to PENDING_CREATE (external id cleared)', async () => {
  const { port, updates } = makePort({ releasable: [heldLink()] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.released, 1)
  assert.equal(updates[0].id, 'link-1')
  assert.equal(updates[0].data.state, 'PENDING_CREATE')
  assert.equal(updates[0].data.externalOrderId, null)
  assert.equal(updates[0].data.cancelledAt, null)
})

test('update: a changed order is amended; pushedAt bumped, error cleared', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const { port, updates } = makePort({ updatable: [link] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.equal(updates[0].data.lastError, null)
  assert.equal((updates[0].data.pushedAt as Date).toISOString(), NOW().toISOString())
  assert.deepEqual(Object.keys(updates[0].data).sort(), ['lastAttemptAt', 'lastError', 'pushWarehouseId', 'pushedAt', 'sentLineSkus'], 'an amendment never rewrites the first-claim stamp')
})

test('update: an applied amendment (header POST carries WarehouseId) stamps pushWarehouseId in the same write; a refused one does not', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const applied = makePort({ updatable: [link] })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', applied.port, { now: NOW })
  assert.equal(applied.updates.length, 1)
  assert.equal(applied.updates[0].data.pushWarehouseId, 'wh-1', 'the warehouse order was moved to the new ship-from, so a despatch from it is not foreign')
  assert.ok(applied.updates[0].data.pushedAt, 'written together with the amend outcome')
  const refused = makePort({ updatable: [link] })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) }), 'mintsoft', refused.port, { now: NOW })
  assert.equal('pushWarehouseId' in refused.updates[0].data, false, 'a refused amendment moved nothing')
  assert.equal('sentLineSkus' in refused.updates[0].data, false, 'a refused amendment leaves the record of what the warehouse was sent (and its quantities) untouched, though pushedAt is bumped')
  const sentRecord = applied.updates[0].data.sentLineSkus as Record<string, { qty?: number }>
  assert.ok(Object.values(sentRecord).every((entry) => typeof entry.qty === 'number'), 'an applied amendment records the quantity it sent per line')
})

test('update: a past-NEW order is not amended but pushedAt is bumped (no futile retries)', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const notNew = connector({ updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
  const { port, updates } = makePort({ updatable: [link] })
  const r = await runWmsOrderPushSweepCore(notNew, 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 0)
  assert.match(String(updates[0].data.lastError), /not propagated.*NOT_NEW/)
  assert.ok(updates[0].data.pushedAt) // still bumped
  assert.equal('firstClaimedAt' in updates[0].data, false, 'a rejected amendment never rewrites the first-claim stamp')
})

test('o3d-zvec.14: an amendment that finds a MERGED survivor marks the link MERGED AND raises the double-postage check', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const merged = connector({ updateOrder: async () => ({ updated: false, status: 'MERGED_SURVIVOR', mergedSurvivorNumber: 'A+B' }) as never })
  const { port, updates } = makePort({ updatable: [link] })
  const flagged: string[] = []
  port.flagDoublePostage = async (linkId) => { flagged.push(linkId) }
  await runWmsOrderPushSweepCore(merged, 'mintsoft', port, { now: NOW })
  assert.ok(updates.some((u) => u.data.state === 'MERGED'), 'the link was re-pointed as MERGED')
  assert.deepEqual(flagged, ['link-1'], 'and the flag check ran for it, once')
})

test('o3d-zvec.14: an amendment that finds the warehouse order NOT NEW raises no double-postage check', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const notNew = connector({ updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
  const { port } = makePort({ updatable: [link] })
  const flagged: string[] = []
  port.flagDoublePostage = async (linkId) => { flagged.push(linkId) }
  await runWmsOrderPushSweepCore(notNew, 'mintsoft', port, { now: NOW })
  assert.deepEqual(flagged, [])
})

test('hold: an ON_HOLD pushed order is cancelled in the WMS and parked HELD', async () => {
  const { port, updates } = makePort({ holdable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.held, 1)
  assert.equal(updates[0].data.state, 'HELD')
})

test('hold: a no-longer-cancellable WMS order keeps its link LIVE with an operator notice + raises a "raise a query" task', async () => {
  const dispatched = connector({ cancelOrder: async () => ({ cancelled: false, status: 'NOT_CANCELLABLE' }) })
  const { port, updates, tasks } = makePort({ holdable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(dispatched, 'mintsoft', port, { now: NOW })
  assert.equal(r.deadLettered, 0)
  assert.equal(r.held, 0)
  assert.equal(r.operatorNotices, 1)
  // NOT dead-lettered: a dead letter leaves dispatch polling, and the despatch that follows would never be recorded.
  assert.equal(updates[0].data.state, undefined)
  assert.ok(updates[0].data.holdNoticeAt)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].reason, 'PUSH_CONFLICT')
  assert.equal(tasks[0].externalOrderId, 'wms-1')
  assert.match(tasks[0].queryText, /ON HOLD/)
  // The notice is stamped as followed up (the task is recorded), so the retry pass has nothing to do for it.
  assert.ok(updates[0].data.holdNoticeAt)
  assert.ok(updates.some((u) => u.data.holdNoticeCommentAt), 'the notice is stamped once its task is recorded')
})

test('hold: a successful (NEW) cancel raises no task', async () => {
  const { port, tasks } = makePort({ holdable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.held, 1)
  assert.equal(tasks.length, 0)
})

test('hold: a task that cannot be recorded does not break the operator-notice path; the notice stays and is raised next sweep', async () => {
  const dispatched = connector({ cancelOrder: async () => ({ cancelled: false, status: 'NOT_CANCELLABLE' }) })
  const { port, updates } = makePort({ holdable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  port.raiseOperatorTask = async () => { throw new Error('database unavailable') }
  const r = await runWmsOrderPushSweepCore(dispatched, 'mintsoft', port, { now: NOW })
  assert.equal(r.deadLettered, 0)
  assert.equal(r.operatorNotices, 1)
  assert.ok(updates[0].data.holdNoticeAt)
  assert.equal(r.operatorTaskErrors, 1, 'counted, so the cron reports it')
  assert.equal(updates.some((u) => u.data.holdNoticeCommentAt), false, 'not stamped: the retry pass raises it')
})

test('cancel: an IMS-cancelled pushed order is cancelled in the WMS', async () => {
  const { port, updates } = makePort({ cancellable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.cancelled, 1)
  assert.equal(updates[0].data.state, 'CANCELLED')
})

test('cancel: a WMS order that 404s is NOT treated as cancelled (it may be merged away) - an operator notice instead', async () => {
  const gone = connector({ cancelOrder: async () => ({ cancelled: false, status: 'NOT_FOUND' }) })
  const { port, updates } = makePort({ cancellable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(gone, 'mintsoft', port, { now: NOW })
  assert.equal(r.cancelled, 0)
  assert.equal(r.operatorNotices, 1)
  assert.equal(updates[0].data.state, undefined)
  assert.ok(updates[0].data.cancelNoticeAt)
})

test('cancel: a past-NEW order (full refund or IMS cancel) keeps its link live with a raise-a-query notice + operator task', async () => {
  const dispatched = connector({ cancelOrder: async () => ({ cancelled: false, status: 'PROCESSING' }) })
  const { port, updates, tasks } = makePort({ cancellable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  const r = await runWmsOrderPushSweepCore(dispatched, 'mintsoft', port, { now: NOW })
  assert.equal(r.deadLettered, 0)
  assert.equal(r.cancelled, 0)
  assert.equal(r.operatorNotices, 1)
  assert.equal(updates[0].data.state, undefined, 'still polled for despatch')
  assert.ok(updates[0].data.cancelNoticeAt)
  assert.match(String(updates[0].data.lastError), /raise a cancellation query/i)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].reason, 'CANCEL_NOTICE')
  assert.match(tasks[0].queryText, /cancelled \/ fully refunded/i)
})

// --- q66in.4.6: audit-grade mutation events -------------------------------

test('audit: a successful create records an order_create event with before/after + PII-free intent', async () => {
  const { port, events } = makePort({ createCandidates: [candidate({ pushAttempts: 1 })] })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  const event = events.find((entry) => entry.action === 'order_create')
  assert.ok(event)
  assert.equal(event.outcome, 'SUCCEEDED')
  assert.equal(event.direction, 'OUTBOUND')
  assert.equal(event.connector, 'mintsoft')
  assert.equal(event.entityId, 'so-1')
  assert.equal(event.externalId, 'wms-1')
  assert.deepEqual(event.before, { state: 'PENDING_CREATE', attempts: 1 })
  const after = event.after as { state: string; intent: { lines: unknown[]; shippingAddress?: unknown; email?: unknown } }
  assert.equal(after.state, 'SYNCED')
  assert.equal(after.intent.lines.length, 1)
  // The intent projection must never carry the address/email of the order.
  assert.equal('shippingAddress' in after.intent, false)
  assert.equal('email' in after.intent, false)
})

test('audit: a failed create records a FAILED order_create event with the attempt state', async () => {
  const failing = connector({ pushOrder: async () => { throw new Error('boom') } })
  const { port, events } = makePort({ createCandidates: [candidate({ pushAttempts: 4 })] })
  await runWmsOrderPushSweepCore(failing, 'mintsoft', port, { now: NOW })
  const event = events.find((entry) => entry.action === 'order_create')
  assert.ok(event)
  assert.equal(event.outcome, 'FAILED')
  assert.equal(event.error, 'boom')
  assert.deepEqual(event.after, { state: 'DEAD_LETTER', attempts: 5, dispatchedCallFloor: 1 })
})

test('audit: release / hold / cancel each record their state transition', async () => {
  const { port, events } = makePort({
    releasable: [heldLink({ id: 'link-r', orderId: 'o-r', externalOrderId: 'wms-r', order: { id: 'o-r', orderNumber: 'SO-R', externalOrderNumber: null } })],
    holdable: [{ id: 'link-h', orderId: 'o-h', externalOrderId: 'wms-h' }],
    cancellable: [{ id: 'link-c', orderId: 'o-c', externalOrderId: 'wms-c' }],
  })
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  const release = events.find((entry) => entry.action === 'order_release')
  assert.ok(release)
  assert.deepEqual(release.before, { state: 'HELD', externalOrderId: 'wms-r' })
  // o3d-2k5r r6: the row now also records WHICH evidence licensed the re-create, so "why was this
  // order pushed again?" is answerable from the timeline rather than from the code of the day.
  assert.deepEqual(release.after, {
    state: 'PENDING_CREATE',
    externalOrderId: null,
    releaseEvidence: 'remote-cancellation-confirmed',
    warehouseAbsenceProbed: false,
  })
  const hold = events.find((entry) => entry.action === 'order_hold')
  assert.ok(hold)
  assert.equal(hold.outcome, 'SUCCEEDED')
  assert.equal(hold.entityId, 'o-h')
  const cancel = events.find((entry) => entry.action === 'order_cancel')
  assert.ok(cancel)
  assert.equal(cancel.outcome, 'SUCCEEDED')
  assert.equal((cancel.after as { state: string }).state, 'CANCELLED')
})

test('audit: a past-NEW cancel conflict records a FAILED order_cancel and NO order_comment event (nothing is written to the warehouse)', async () => {
  const conflicted = connector({
    cancelOrder: async () => ({ cancelled: false, status: 'PICKING' }),
  })
  const { port, events } = makePort({ cancellable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  await runWmsOrderPushSweepCore(conflicted, 'mintsoft', port, { now: NOW })
  const cancel = events.find((entry) => entry.action === 'order_cancel')
  assert.ok(cancel)
  assert.equal(cancel.outcome, 'FAILED')
  assert.match(cancel.error ?? '', /past NEW/)
  assert.equal(events.some((entry) => entry.action === 'order_comment'), false)
})

test('audit: an update no-op (past NEW) records a FAILED order_update with the WMS status', async () => {
  const noop = connector({ updateOrder: async () => ({ updated: false, status: 'DESPATCHED' }) })
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const { port, events } = makePort({ updatable: [link] })
  await runWmsOrderPushSweepCore(noop, 'mintsoft', port, { now: NOW })
  const event = events.find((entry) => entry.action === 'order_update')
  assert.ok(event)
  assert.equal(event.outcome, 'FAILED')
  assert.equal((event.after as { wmsStatus: string }).wmsStatus, 'DESPATCHED')
})

test('audit: a recordEvent failure never fails the sweep', async () => {
  const { port, upserts } = makePort({ createCandidates: [candidate()] })
  port.recordEvent = async () => { throw new Error('audit sink down') }
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'SYNCED')
})

test('audit: remote create succeeds but the link write fails → event stays SUCCEEDED with linkPersistFailed (Codex r1)', async () => {
  const { port, events } = makePort({ createCandidates: [candidate()] })
  port.upsertByOrder = async () => { throw new Error('db down') }
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 0)
  const event = events.find((entry) => entry.action === 'order_create')
  assert.ok(event)
  assert.equal(event.outcome, 'SUCCEEDED')
  assert.equal(event.externalId, 'wms-1')
  assert.equal((event.after as { linkPersistFailed?: boolean }).linkPersistFailed, true)
  assert.match(event.error ?? '', /db down/)
})

test('audit: a failed release records no event and does not count (Codex r1)', async () => {
  const { port, events } = makePort({ releasable: [heldLink()] })
  // o3d-2k5r r2: the release write is the STATE-GUARDED one now, so that is the write to break.
  port.updateLinkIfState = async () => { throw new Error('db down') }
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.released, 0)
  assert.equal(events.filter((entry) => entry.action === 'order_release').length, 0)
  // The link keeps its state and is retried, but this sweep could not move it: counted, and the cron answers failed.
  assert.equal(r.linkWriteErrors, 1)
  assert.equal(cronOutcome('wms-order-push', r as never), 'failed')
})

test('audit: remote cancel succeeds but the link write fails → SUCCEEDED with linkPersistFailed (Codex r1)', async () => {
  const { port, events } = makePort({ cancellable: [{ id: 'link-1', orderId: 'o1', externalOrderId: 'wms-1' }] })
  port.updateLink = async () => { throw new Error('db down') }
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  const event = events.find((entry) => entry.action === 'order_cancel')
  assert.ok(event)
  assert.equal(event.outcome, 'SUCCEEDED')
  assert.equal((event.after as { linkPersistFailed?: boolean }).linkPersistFailed, true)
})

// --- o3d-38gl: PENDING_CREATE is a lease, not merely a state ------------------

test('claim: a link that has never been pushed is claimable (o3d-38gl)', () => {
  assert.equal(shouldGrantCreateClaim(null, new Date('2026-07-20T12:00:00Z')), true)
})

test('claim: a FRESH PENDING_CREATE is refused — another worker holds it (o3d-38gl)', () => {
  // The defect: worker A wrote PENDING_CREATE and committed; worker B then acquired the order
  // lock, saw PENDING_CREATE, passed the check and also called pushOrder. Worst on a client-side-dedupe-only connector,
  // where preflight and create are separate and partner_order_id is not unique — two winners
  // can create and then fulfil DUPLICATE warehouse orders.
  const held = { state: 'PENDING_CREATE', lastAttemptAt: new Date('2026-07-20T12:00:00Z') }
  assert.equal(
    shouldGrantCreateClaim(held, new Date('2026-07-20T12:00:30Z')),
    false,
    '30 seconds later the first worker is still talking to the WMS',
  )
})

test('claim: an EXPIRED PENDING_CREATE is PARKED, never handed on (o3d-2k5r r4)', () => {
  // This assertion used to be `true`, and that was the defect. o3d-38gl reasoned that a crashed
  // worker must not STRAND the order, and concluded the next worker should take the claim. But the
  // claim is written immediately before pushOrder, so what it actually strands is the KNOWLEDGE
  // that a create left — and re-issuing it on a lapsed timestamp is how one sale became two
  // warehouse orders. The order is still not stranded: it is parked where the reconciliation pass
  // and the operator inbox can both see it.
  const stale = { state: 'PENDING_CREATE', lastAttemptAt: new Date('2026-07-20T12:00:00Z') }
  assert.equal(shouldGrantCreateClaim(stale, new Date('2026-07-20T12:06:00Z')), false)
  assert.equal(decideCreateClaim(stale, new Date('2026-07-20T12:06:00Z')), 'PARK_AMBIGUOUS')
})

test('claim: the lease boundary is inclusive — at the boundary the claim is stale, not live (o3d-2k5r r4)', () => {
  const at = new Date('2026-07-20T12:00:00Z')
  const link = { state: 'PENDING_CREATE', lastAttemptAt: at }
  // One millisecond earlier the holder may still be inside pushOrder, so nothing may touch it.
  assert.equal(decideCreateClaim(link, new Date(at.getTime() + 999), 1000), 'SKIP')
  // At the boundary it stops being live — and becomes PARKABLE, which is a different thing from
  // becoming claimable. The distinction is the whole of o3d-2k5r r4.
  assert.equal(decideCreateClaim(link, new Date(at.getTime() + 1000), 1000), 'PARK_AMBIGUOUS')
  assert.equal(shouldGrantCreateClaim(link, new Date(at.getTime() + 1000), 1000), false)
})

test('claim: a link in any other state is not parkable either — it belongs to another pass (o3d-2k5r r4)', () => {
  // The park is for a LAPSED CREATE CLAIM and nothing else. A SYNCED or DEAD_LETTER link has a
  // writer of its own, and moving it to AMBIGUOUS_CREATE would take a live warehouse order out of
  // the update, hold, cancel and dispatch passes.
  for (const state of ['SYNCED', 'PENDING_VERIFY', 'CANCELLED', 'DEAD_LETTER', 'HELD', 'VALIDATION_FAILED', 'AMBIGUOUS_CREATE']) {
    assert.equal(
      decideCreateClaim({ state, lastAttemptAt: new Date('2026-07-20T12:00:00Z') }, new Date('2026-07-20T12:06:00Z')),
      'SKIP',
      `${state} is not a create claim`,
    )
  }
})

test('disposition: an expired claim may still be CONVERTED, because that write sends nothing (o3d-2k5r r4)', () => {
  // recordValidationFailure and the create claim ask different questions, and they diverged the
  // moment an expired claim stopped being claimable. A test that only checked the claim would let
  // the disposition path silently start refusing every lapsed claim — which would put the
  // "attempts 0 means no call was dispatched" reading back in the hard-delete guard's hands.
  const stale = { state: 'PENDING_CREATE', lastAttemptAt: new Date('2026-07-20T12:00:00Z') }
  const live = { state: 'PENDING_CREATE', lastAttemptAt: new Date('2026-07-20T12:05:59Z') }
  assert.equal(mayDisposeCreateClaim(stale, new Date('2026-07-20T12:06:00Z')), true)
  assert.equal(mayDisposeCreateClaim(live, new Date('2026-07-20T12:06:00Z')), false)
  assert.equal(mayDisposeCreateClaim({ state: 'SYNCED', lastAttemptAt: null }, new Date()), false)
  assert.equal(mayDisposeCreateClaim(null, new Date()), true)
})

test('claim: a link in any OTHER state is never claimable by the create pass (o3d-38gl)', () => {
  for (const state of ['SYNCED', 'CANCELLED', 'DEAD_LETTER', 'HELD', 'PENDING_CANCEL']) {
    assert.equal(
      shouldGrantCreateClaim({ state, lastAttemptAt: null }, new Date()),
      false,
      `${state} belongs to another pass`,
    )
  }
})

test('claim: a PENDING_CREATE with no attempt stamp is claimable (o3d-38gl)', () => {
  // A link written by a path that did not stamp it must not be permanently unclaimable.
  assert.equal(shouldGrantCreateClaim({ state: 'PENDING_CREATE', lastAttemptAt: null }, new Date()), true)
})

// --- o3d-bjc.8: created but not yet proved ours -----------------------------

const VERIFY_LINK: WmsPushVerifyLink = {
  id: 'link-1', orderId: 'so-1', externalOrderId: 'wms-1',
  orderNumber: 'SO-1', externalReference: 'so-1', verifyAttempts: 0,
  courierPending: false, shippingService: null,
}

test('[o3d-bjc.8] a minted-but-unverified id lands PENDING_VERIFY, not SYNCED', async () => {
  const { port, upserts } = makePort({ createCandidates: [candidate()] })
  const r = await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', needsVerification: true }),
      verifyPushedOrder: async () => 'unknown',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.created, 1)
  assert.equal(upserts[0].create.state, 'PENDING_VERIFY')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1', 'the minted id is KEPT — the order exists')
  assert.equal(upserts[0].create.attempts, 0, 'a verifiable id starts with its whole verification budget — it is not an inbox row')
})

test('[o3d-bjc.8 / PR #680 (WMS connector removal) r2] a connector that CANNOT verify does not get SYNCED', async () => {
  // THIS TEST USED TO ASSERT THE OPPOSITE, and it was pinning the defect Codex found (HIGH 4).
  // Its reasoning was "otherwise enabling the state machine would park every order a non-verifying
  // connector creates, forever" — true of a connector that returns `needsVerification: false`, and
  // that connector is unaffected (see the SYNCED assertions elsewhere in this file). It is NOT true
  // of one that explicitly says the id is unproved: there, SYNCED is a claim of ownership the
  // connector has just disclaimed, and SYNCED is what the update, hold, cancel and dispatch passes
  // act on. IMS would amend or cancel an order under an id nobody vouches for.
  //
  // The combination is now untypeable at the registry factory (`WmsRegistrableConnector`), so no
  // registered connector can reach here; this is the runtime fail-safe for one reached past the
  // type — which is why the fixture below has to state the shape by hand.
  const { port, upserts } = makePort({ createCandidates: [candidate()] })
  await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', needsVerification: true }),
      verifyPushedOrder: undefined,
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(upserts[0].create.state, 'PENDING_VERIFY')
  assert.equal(upserts[0].create.externalOrderId, 'wms-1', 'the minted id is KEPT — the order exists and must never be re-pushed')
  // Nothing will ever promote it (there is no verifier), so the reason has to be ON the link.
  assert.match(String(upserts[0].update.lastError), /UNVERIFIED/)
  // Parked for a person: written already at the verification budget so the exception inbox lists it (WMS_PUSH_UNVERIFIED_PARKED_WHERE).
  assert.equal(upserts[0].create.attempts, WMS_VERIFY_EXHAUSTED_ATTEMPTS)
  assert.equal(upserts[0].update.attempts, WMS_VERIFY_EXHAUSTED_ATTEMPTS)
})

// The create LANDED and only recording it failed: that path writes PENDING_VERIFY too, and for a connector with no verify pass nothing
// would ever touch the link again, so it has to be written already at the budget the exception inbox selects on.
for (const canProve of [false, true]) {
  test(`a create whose link write failed, on a connector that ${canProve ? 'CAN' : 'CANNOT'} verify`, async () => {
    const { port, upserts } = makePort({ createCandidates: [candidate()] })
    const record = port.upsertByOrder.bind(port)
    let writes = 0
    port.upsertCreatedLinkWithItems = undefined
    port.upsertByOrder = async (...args) => {
      writes += 1
      if (writes === 1) throw new Error('db down')
      return record(...args)
    }
    await runWmsOrderPushSweepCore(
      connector({
        pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' }),
        verifyPushedOrder: canProve ? async () => 'unknown' as const : undefined,
      }),
      'mintsoft', port, { now: NOW },
    )
    assert.equal(writes, 2, 'the failed write was followed by the keep-the-id write')
    for (const data of [upserts[0].create, upserts[0].update]) {
      assert.equal(data.state, 'PENDING_VERIFY')
      assert.equal(data.externalOrderId, 'wms-1')
      // Listed by WMS_PUSH_UNVERIFIED_PARKED_WHERE only at the budget: a verifiable link must not be listed.
      assert.equal(data.attempts, canProve ? 0 : WMS_VERIFY_EXHAUSTED_ATTEMPTS)
      if (canProve) assert.equal(String(data.lastError), 'db down')
      else assert.match(String(data.lastError), /exists in the warehouse: do not send it again/)
    }
  })
}

test('[o3d-bjc.8] verification promotes to SYNCED and never re-pushes', async () => {
  const pushes: number[] = []
  const { port, updates } = makePort({ verifiable: [VERIFY_LINK] })
  const r = await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => { pushes.push(1); return { externalOrderId: 'wms-2', externalOrderNumber: 'WN-2', status: 'NEW' } },
      verifyPushedOrder: async () => 'ours',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.verified, 1)
  assert.deepEqual(updates, [{ id: 'link-1', data: { state: 'SYNCED', lastError: null } }])
  assert.deepEqual(pushes, [], 'the order already exists in the warehouse — a second create ships two parcels')
})

test('[o3d-bjc.8] an UNKNOWN verdict leaves it PENDING_VERIFY, untouched', async () => {
  const { port, updates } = makePort({ verifiable: [VERIFY_LINK] })
  const r = await runWmsOrderPushSweepCore(
    connector({ verifyPushedOrder: async () => 'unknown' }), 'mintsoft', port, { now: NOW },
  )
  assert.equal(r.verified, 0)
  assert.equal(r.verifyQuarantined, 0)
  assert.equal(r.verifyUnresolved, 1, 'an unknown is counted, never silent')
  assert.equal(updates[0].data.state, undefined, 'the STATE is untouched — guessing duplicates or orphans')
  assert.equal(updates[0].data.attempts, 1, 'but the attempt is stamped, so the batch rotates')
})

test('[o3d-bjc.8] a verification that THROWS is also just unknown', async () => {
  const { port, updates } = makePort({ verifiable: [VERIFY_LINK] })
  const r = await runWmsOrderPushSweepCore(
    connector({ verifyPushedOrder: async () => { throw new Error('Mintsoft timeout') } }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.verified, 0)
  assert.equal(r.verifyUnresolved, 1)
  assert.equal(updates[0].data.state, undefined)
  assert.match(String(updates[0].data.lastError), /timeout/)
})

test('[o3d-bjc.8] a FOREIGN id is quarantined, and still never re-pushed', async () => {
  const pushes: number[] = []
  const { port, updates, events } = makePort({ verifiable: [VERIFY_LINK] })
  const r = await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => { pushes.push(1); return { externalOrderId: 'wms-2', externalOrderNumber: 'WN-2', status: 'NEW' } },
      verifyPushedOrder: async () => 'foreign',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.verifyQuarantined, 1)
  assert.equal(updates[0].data.state, 'DEAD_LETTER')
  assert.match(String(updates[0].data.lastError), /another tenant/)
  assert.deepEqual(pushes, [], 'our create DID happen — a second one would ship the customer two parcels')
  assert.ok(events.some((e) => e.outcome === 'FAILED' && /another tenant/.test(e.summary ?? '')),
    'and it reaches the operator rather than being retried silently')
})

test('[o3d-bjc.8] verification is given OUR identifiers, never the create response\'s', async () => {
  // A create that answered with some OTHER order of ours would verify perfectly
  // against itself — same tenant, same id — and the link would go SYNCED
  // pointing at another customer's order while ours stayed orphaned.
  const seen: Array<{ id: string; reference: unknown }> = []
  const { port } = makePort({ verifiable: [VERIFY_LINK] })
  await runWmsOrderPushSweepCore(
    connector({
      verifyPushedOrder: async (externalOrderId, reference) => {
        seen.push({ id: externalOrderId, reference })
        return 'ours'
      },
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.deepEqual(seen, [{ id: 'wms-1', reference: { orderNumber: 'SO-1', externalReference: 'so-1' } }])
})

test('[o3d-bjc.8] an unknown that never resolves is escalated, not retried forever', async () => {
  const pushes: number[] = []
  const { port, updates, events } = makePort({
    verifiable: [{ ...VERIFY_LINK, verifyAttempts: 4 }],   // one short of the bound
  })
  const r = await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => { pushes.push(1); return { externalOrderId: 'wms-2', externalOrderNumber: 'WN-2', status: 'NEW' } },
      verifyPushedOrder: async () => 'unknown',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(r.verifyQuarantined, 1)
  assert.equal(updates[0].data.state, 'DEAD_LETTER')
  assert.match(String(updates[0].data.lastError), /could not be verified after 5 attempts/)
  assert.deepEqual(pushes, [], 'an order nobody can resolve is an operator decision, not a second create')
  assert.ok(events.some((e) => e.outcome === 'FAILED'))
})

test('[o3d-bjc.8] the courier-fallback task waits until the id is proven ours', async () => {
  // The id is not yet proven to be OUR order — a task would name a warehouse order that may be someone else's.
  const { port, tasks: beforeVerify } = makePort({ createCandidates: [candidate({ shippingService: 'Royal Mail' })] })
  await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', courierFallback: true, needsVerification: true }),
      verifyPushedOrder: async () => 'unknown',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(beforeVerify.length, 0, 'nothing is raised about an unproven order')

  // ...and it lands once verification promotes the link.
  const promoted = makePort({
    verifiable: [{ ...VERIFY_LINK, courierPending: true, shippingService: 'Royal Mail' }],
  })
  await runWmsOrderPushSweepCore(
    connector({ verifyPushedOrder: async () => 'ours' }),
    'mintsoft', promoted.port, { now: NOW },
  )
  const afterVerify = promoted.tasks
  assert.equal(promoted.updates.find((u) => u.data.state === 'SYNCED')?.data.courierTaskService, 'Royal Mail', 'the due-marker is written in the promotion write itself')
  assert.equal(afterVerify.length, 1)
  const note = afterVerify[0]!
  assert.equal(note.reason, 'COURIER_FALLBACK')
  assert.match(note.queryText, /Royal Mail/)
  assert.equal(note.externalOrderId, 'wms-1')
})

test('[o3d-bjc.8] a create that succeeds after failures gets a FULL verification budget', async () => {
  // claimForCreate has already created the link, so the update side of the
  // upsert is what runs — and the verification budget reads that counter.
  // Carrying four failed create attempts into it would quarantine a live WMS
  // order on its first transient unknown.
  const { port, upserts } = makePort({ createCandidates: [candidate({ pushAttempts: 4 })] })
  await runWmsOrderPushSweepCore(
    connector({
      pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', needsVerification: true }),
      verifyPushedOrder: async () => 'unknown',
    }),
    'mintsoft', port, { now: NOW },
  )
  assert.equal(upserts[0].update.attempts, 0)
  assert.equal(upserts[0].create.attempts, 0)
})

test('outbound-write hold (interleaving): a LATE held worker does not erase a NEWER worker claim stamp', async () => {
  const { outboundWriteRefusal, OutboundWriteHeldError } = await import('../lib/security/outbound-write-grant')
  const refusal = outboundWriteRefusal({ connectorName: 'Mintsoft', method: 'PUT', url: 'https://api.mintsoft.co.uk/api/Order', writeScopeId: '89', env: {} })
  assert.ok(refusal)
  const heldText = new OutboundWriteHeldError(refusal, 0).message
  const newerStamp = new Date(NOW().getTime() + 10 * 60 * 1000)
  const slot: { port?: ReturnType<typeof makePort> } = {}
  // Worker A claimed at NOW, is waiting inside pushOrder; its claim lapses and worker B re-claims (stamp
  // newerStamp) BEFORE A's hold surfaces. Driven by the connector double, no sleeps.
  const lateHeld = connector({ pushOrder: async () => { slot.port!.link.lastAttemptAt = newerStamp; throw new Error(heldText) } })
  slot.port = makePort({ createCandidates: [candidate({ pushAttempts: 2 })] })
  console.log('precondition (late held worker): A stamped NOW; B re-claims with a newer stamp while A is inside pushOrder; A then fails with a hop-0 hold')
  const r = await runWmsOrderPushSweepCore(lateHeld, 'mintsoft', slot.port.port, { now: NOW })
  assert.equal(r.deadLettered, 0)
  assert.equal(slot.port.link.lastAttemptAt?.getTime(), newerStamp.getTime(), "B's claim stamp survives A's late hold")
  assert.equal(slot.port.ownedWrites.length, 0, 'A wrote nothing: it no longer owns the claim')
  assert.equal(slot.port.upserts.length, 0)
})

test('outbound-write hold (interleaving): a hold that FOLLOWS a create that was processed (courier-fallback PUT) leaves the stamp (maybe-sent)', async () => {
  const { outboundWriteRefusal, OutboundWriteHeldError, } = await import('../lib/security/outbound-write-grant')
  const { outboundTextAfterEarlierSend } = await import('../lib/security/outbound-write-hold-constants')
  const refusal = outboundWriteRefusal({ connectorName: 'Mintsoft', method: 'POST', url: 'https://api.mintsoft.co.uk/api/Auth', writeScopeId: '89', env: {} })
  assert.ok(refusal)
  const afterSend = outboundTextAfterEarlierSend(new OutboundWriteHeldError(refusal, 0).message, 'Mintsoft')
  console.log('precondition (maybe-sent hold): the connector reports a hold that came AFTER its first PUT was processed and answered (the courier-fallback second PUT is held)')
  const port = makePort({ createCandidates: [candidate({ pushAttempts: 1 })] })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { throw new Error(afterSend) } }), 'mintsoft', port.port, { now: NOW })
  assert.equal(port.ownedWrites.length, 0, 'the stamp is not cleared')
  assert.ok(port.link.lastAttemptAt instanceof Date, 'the dispatch stamp stands: a later sweep parks it ambiguous, never re-PUTs')
  assert.equal(port.upserts[0].update.attempts, 2, 'it is an ordinary failure: an attempt is spent')
  assert.equal(r.failed, 1)
})
