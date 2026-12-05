import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { OUTBOUND_GRANT_ENV } from '../lib/security/outbound-write-hold-constants.ts'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '../lib/security/producer-disposition-constants.ts'
import type {
  WmsOrderPushPort,
  WmsPushCandidate,
  WmsPushLinkRef,
  WmsPushUpdateLink,
  WmsPushVerifyLink,
} from '../lib/domain/wms/order-push-sweep.ts'
import type { WmsOrderCancelResult, WmsOrderPushInput, WmsOrderPushResult, WmsOrderUpdateResult } from '../lib/connectors/wms/types.ts'

/**
 * THE ORDER-PUSH SWEEP UNDER THE PRODUCER-SIDE HOLD: THE DIFFERENTIAL, AND "NOTHING IS CLAIMED, NOTHING IS WRITTEN, NOTHING IS REVIVED".
 *
 * Every arm drives the REAL sweep (runWmsOrderPushSweepCore) with a recording port and a recording connector double, with the
 * switch OFF (the default: the legacy behaviour, the control that proves the doubles can see a write) and ON with no grant (the
 * posture that must write nothing to Mintsoft on ANY pass). Mintsoft is LIVE: the connector is a double, nothing here can reach it,
 * and tests/no-outbound-network.cjs fails the file if anything tried to leave the box. The shadow store is a recording fake.
 *
 * The named signals are the ones ONLY the seam produces: a shadow record per piece of work, and a port that was never called. The
 * transport barrier behind it has its own counter in tests/connectors/mintsoft-egress-control.test.ts.
 *
 * Named mutations (shown red in the PR, restored from a copy, md5-verified):
 *  a  claim-then-shadow       the create pass claims the order and only then asks the seam: the "no claim" arm goes red
 *  b  obligation-dropped      the create pass stops passing the order's paid time: the "paid before the live-from instant" arm goes red
 *  c  reopen-passes-run       the release / revalidation / ambiguous passes ignore the hold: the "nothing is revived" arm goes red
 *  d  cancel-by-method        the hold and cancel passes shadow by HTTP method instead of by operation: the P2 arm goes red
 *  e  verify-converts         a withdrawn PENDING_VERIFY link is cancelled/parked while held: the verify arm goes red
 */

const ORIGIN = 'https://wms.example.test'
const GRANT = `${ORIGIN}|89`
const ENV_KEYS = [PRODUCER_HOLD_ENFORCED_ENV, OUTBOUND_GRANT_ENV.mintsoft, PRODUCER_CUTOFF_ENV.mintsoft]
const CUTOFF = '2026-06-01T00:00:00Z'
const OFF = {}
const HELD = { [PRODUCER_HOLD_ENFORCED_ENV]: 'mintsoft' }
const LIVE = { ...HELD, [OUTBOUND_GRANT_ENV.mintsoft]: GRANT, [PRODUCER_CUTOFF_ENV.mintsoft]: CUTOFF }
const NOW = () => new Date('2026-06-26T00:00:00.000Z')
const BINDINGS = [{ warehouseId: 'wh-1', externalWarehouseId: '301' }]
const BEFORE_CUTOFF = new Date('2026-05-20T00:00:00.000Z')
const AFTER_CUTOFF = new Date('2026-06-10T00:00:00.000Z')

// A recording shadow store in place of the database. Created before the sweep module is imported.
let failShadowWrites = false
const shadows: Array<{ operation: string; subjectType: string; subjectId: string; reason: string }> = []
const fakeDb = {
  $queryRaw: async (query: { strings?: readonly string[]; values?: readonly unknown[] }) => {
    const text = (query.strings ?? []).join('?')
    if (!text.includes('outbound_shadow_writes')) return []
    if (failShadowWrites) throw new Error('connection reset')
    const values = query.values ?? []
    const existing = shadows.filter((shadow) => shadow.operation === String(values[1]) && shadow.subjectId === String(values[3])).length
    shadows.push({ operation: String(values[1]), subjectType: String(values[2]), subjectId: String(values[3]), reason: String(values[6]) })
    return [{ id: `shadow-${shadows.length}`, inserted: existing === 0, occurrences: existing + 1, accounting_sync_log_id: null, sync_row_exists: false }]
  },
  $executeRaw: async () => 1,
}
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value
  shadows.length = 0
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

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
    paidAt: AFTER_CUTOFF,
    createdAt: AFTER_CUTOFF,
    ...overrides,
  }
}

type Seed = {
  releasable?: Parameters<NonNullable<WmsOrderPushPort['releasableHeldOrders']>>[0] extends never ? never : Awaited<ReturnType<WmsOrderPushPort['releasableHeldOrders']>>
  createCandidates?: WmsPushCandidate[]
  updatable?: WmsPushUpdateLink[]
  holdable?: WmsPushLinkRef[]
  cancellable?: WmsPushLinkRef[]
  verifiable?: WmsPushVerifyLink[]
  revalidatable?: Awaited<ReturnType<NonNullable<WmsOrderPushPort['revalidatableLinks']>>>
  ambiguous?: Awaited<ReturnType<NonNullable<WmsOrderPushPort['ambiguousCreateLinks']>>>
  withdrawn?: boolean
  /** With `withdrawn`: the withdrawal is APPROVED (a cancel), not merely held. */
  approved?: boolean
}

function makePort(seed: Seed) {
  const reads: string[] = []
  const writes: string[] = []
  const events: string[] = []
  const tasks: string[] = []
  const port: WmsOrderPushPort = {
    activeBindings: async () => BINDINGS,
    releasableHeldOrders: async () => { reads.push('releasableHeldOrders'); return seed.releasable ?? [] },
    createCandidates: async () => { reads.push('createCandidates'); return seed.createCandidates ?? [] },
    revalidatableLinks: async () => { reads.push('revalidatableLinks'); return seed.revalidatable ?? { links: [], total: 0 } },
    ambiguousCreateLinks: async () => { reads.push('ambiguousCreateLinks'); return seed.ambiguous ?? { links: [], total: 0 } },
    recordValidationFailure: async (orderId) => { writes.push(`recordValidationFailure:${orderId}`); return true },
    claimForCreate: async (orderId) => { writes.push(`claimForCreate:${orderId}`); return 'CLAIMED' },
    verifiableLinks: async () => { reads.push('verifiableLinks'); return seed.verifiable ?? [] },
    updatableLinks: async () => { reads.push('updatableLinks'); return seed.updatable ?? [] },
    holdableLinks: async () => { reads.push('holdableLinks'); return seed.holdable ?? [] },
    cancellableLinks: async () => { reads.push('cancellableLinks'); return seed.cancellable ?? [] },
    upsertByOrder: async (orderId, create) => { writes.push(`upsertByOrder:${orderId}:${String(create.state)}`) },
    updateLink: async (id, data) => { writes.push(`updateLink:${id}:${String(data.state ?? '-')}`) },
    updateLinkByOrder: async (orderId, data) => { writes.push(`updateLinkByOrder:${orderId}:${String(data.state ?? '-')}`) },
    updateLinkIfState: async (id, fromState, data) => { writes.push(`updateLinkIfState:${id}:${fromState}->${String(data.state ?? '-')}`); return true },
    updateLinkIfCreateClaimOwned: async (orderId) => { writes.push(`updateLinkIfCreateClaimOwned:${orderId}`); return true },
    readWithdrawalState: async () => (seed.withdrawn ? { withdrawalHoldAt: new Date(), withdrawalApprovedAt: seed.approved ? new Date() : null } : { withdrawalHoldAt: null, withdrawalApprovedAt: null }),
    screenLiveWithdrawals: async () => { reads.push('screenLiveWithdrawals'); return new Set<string>() },
    verifyWithdrawalFence: async () => { reads.push('verifyWithdrawalFence'); return true },
    // An operator task is a local write: nothing is sent to the warehouse, so the producer-side hold neither shadows nor withholds it.
    raiseOperatorTask: async (task) => { tasks.push(`${task.reason}:${task.externalOrderId}`); return true },
    recordEvent: async (event) => { events.push(String(event.action)) },
  }
  return { port, reads, writes, events, tasks }
}

function makeConnector(options: { cancelStatus?: string; verdict?: 'ours' | 'foreign' | 'unknown'; cancelThrows?: boolean; survivor?: { kind: 'FOUND'; externalOrderId: string; externalOrderNumber: string } | { kind: 'ABSENT' } | { kind: 'INCONCLUSIVE'; reason: string } } = {}) {
  const calls: string[] = []
  const clearances: unknown[] = []
  const connector = {
    pushOrder: async (input: WmsOrderPushInput, clearance: unknown): Promise<WmsOrderPushResult> => { calls.push(`pushOrder:${input.orderNumber}`); clearances.push(clearance); return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' } },
    updateOrder: async (id: string, _input: WmsOrderPushInput, clearance: unknown): Promise<WmsOrderUpdateResult> => { calls.push(`updateOrder:${id}`); clearances.push(clearance); return { updated: true, status: 'NEW' } },
    cancelOrder: async (id: string, clearance: unknown): Promise<WmsOrderCancelResult> => {
      calls.push(`cancelOrder:${id}`); clearances.push(clearance)
      if (options.cancelThrows) throw new Error('Mintsoft down')
      return options.cancelStatus ? { cancelled: false, status: options.cancelStatus, ...(options.cancelStatus === 'MERGED_SURVIVOR' || options.cancelStatus.startsWith('IDENTITY_') ? { mergedSurvivorNumber: 'WN-9' } : {}) } : { cancelled: true, status: 'CANCELLED' }
    },
    verifyPushedOrder: async (id: string) => { calls.push(`verifyPushedOrder:${id}`); return options.verdict ?? 'ours' },
    ...(options.survivor ? { findMergedSurvivor: async (number: string) => { calls.push(`findMergedSurvivor:${number}`); return options.survivor! } } : {}),
    probeOrderPresence: async (reference: string) => { calls.push(`probeOrderPresence:${reference}`); return 'MISSING' as const },
  }
  return { connector, calls, clearances }
}

const verifyLink = (overrides: Partial<WmsPushVerifyLink> = {}): WmsPushVerifyLink => ({
  id: 'link-v', orderId: 'so-v', externalOrderId: 'wms-v', orderNumber: 'SO-V', externalReference: 'so-v', verifyAttempts: 0, courierPending: false, shippingService: null, ...overrides,
})
const updateLink = (overrides: Partial<WmsPushUpdateLink> = {}): WmsPushUpdateLink => ({
  id: 'link-u', externalOrderId: 'wms-u', order: { ...candidate({ id: 'so-u', orderNumber: 'SO-U' }), shipFromWarehouseId: 'wh-1' }, ...overrides,
})
const ref = (id: string): WmsPushLinkRef => ({ id: `link-${id}`, orderId: id, externalOrderId: `wms-${id}` })
const heldLink = () => ({
  id: 'link-h', orderId: 'so-h', externalOrderId: 'wms-h', cancelledAt: new Date('2026-06-25T00:00:00.000Z'), order: { id: 'so-h', orderNumber: 'SO-H', externalOrderNumber: null },
})

async function sweep(seed: Seed, connectorOptions: Parameters<typeof makeConnector>[0] = {}, connectorId = 'mintsoft') {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const harness = makePort(seed)
  const double = makeConnector(connectorOptions)
  const result = await runWmsOrderPushSweepCore(double.connector, connectorId, harness.port, { now: NOW })
  return { result, ...harness, ...double }
}

// ───────────────────────── 1. the differential ─────────────────────────

test('CONTROL / DIFFERENTIAL: switch OFF is the legacy sweep: the order is claimed, pushed with a clearance, linked, and the result has no `shadowed` key', async () => {
  await withEnv(OFF, async () => {
    const run = await sweep({ createCandidates: [candidate()], updatable: [updateLink()], holdable: [ref('so-h2')], cancellable: [ref('so-c')] })
    console.log(`# OFF: calls=${JSON.stringify(run.calls)} writes=${JSON.stringify(run.writes)} shadows=${shadows.length}`)
    assert.deepEqual(run.calls, ['pushOrder:SO-1', 'updateOrder:wms-u', 'cancelOrder:wms-so-h2', 'cancelOrder:wms-so-c'])
    assert.ok(run.clearances.every((clearance) => clearance !== undefined && clearance !== null), 'every write received a clearance')
    assert.deepEqual(run.writes.slice(0, 2), ['claimForCreate:so-1', 'upsertByOrder:so-1:SYNCED'])
    assert.equal(run.result.created, 1)
    assert.equal(run.result.updated, 1)
    assert.equal(run.result.held, 1)
    assert.equal(run.result.cancelled, 1)
    assert.equal('shadowed' in run.result, false, 'byte-identical result: the key is absent, not zero')
    assert.equal(shadows.length, 0)
    assert.ok(run.reads.includes('screenLiveWithdrawals') && run.reads.includes('releasableHeldOrders') && run.reads.includes('revalidatableLinks') && run.reads.includes('ambiguousCreateLinks'))
  })
})

test('OFF for another destination only: the sweep is the legacy sweep too', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero,woocommerce' }, async () => {
    const run = await sweep({ createCandidates: [candidate()] })
    assert.deepEqual(run.calls, ['pushOrder:SO-1'])
    assert.equal(run.result.created, 1)
    assert.equal(shadows.length, 0)
  })
})

// ───────────────────────── 2. ON, no grant: the create pass ─────────────────────────

test('ON and no grant: the create pass claims NOTHING, writes no link, calls no connector, screens nothing, and records one shadow per order', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ createCandidates: [candidate({ id: 'so-1' }), candidate({ id: 'so-2', orderNumber: 'SO-2' })] })
    console.log(`# ON create: calls=${JSON.stringify(run.calls)} writes=${JSON.stringify(run.writes)} shadows=${JSON.stringify(shadows)}`)
    assert.deepEqual(run.calls, [], 'no connector method of any kind was called')
    assert.deepEqual(run.writes, [], 'no claim, no link write, no attempt, no validation failure, no audit')
    assert.deepEqual(run.events, [])
    assert.equal(run.reads.includes('screenLiveWithdrawals'), false, 'the storefront is not even asked: nothing in the batch can be pushed')
    assert.equal(run.reads.includes('verifyWithdrawalFence'), false)
    assert.equal(run.result.shadowed, 2)
    assert.equal(run.result.created, 0)
    assert.equal(run.result.failed, 0)
    assert.equal(run.result.deadLettered, 0)
    assert.deepEqual(shadows.map((shadow) => [shadow.operation, shadow.subjectType, shadow.subjectId, shadow.reason]), [
      ['order.create', 'SalesOrder', 'so-1', 'no_grant'],
      ['order.create', 'SalesOrder', 'so-2', 'no_grant'],
    ])
  })
})

test('ON: a repeat tick offers the same orders again and counts them again (nothing was consumed, nothing is revived)', async () => {
  await withEnv(HELD, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const { port, writes } = makePort({ createCandidates: [candidate()] })
    const { connector, calls } = makeConnector()
    const first = await runWmsOrderPushSweepCore(connector, 'mintsoft', port, { now: NOW })
    const second = await runWmsOrderPushSweepCore(connector, 'mintsoft', port, { now: NOW })
    assert.equal(first.shadowed, 1)
    assert.equal(second.shadowed, 1)
    assert.equal(shadows.length, 2, 'two productions of the same work (the table counts them as occurrences of one row)')
    assert.deepEqual(calls, [])
    assert.deepEqual(writes, [])
  })
})

test('ON: an order whose payload cannot be built is a shadow too, with NO validation-failed link (a local data error does not change state while held)', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ createCandidates: [candidate({ shippingAddress: {}, billingAddress: {} } as Partial<WmsPushCandidate>)] })
    assert.equal(run.result.shadowed, 1)
    assert.equal(run.result.validationFailed, 0)
    assert.deepEqual(run.writes, [], 'recordValidationFailure was not called')
    assert.equal(shadows.length, 1, 'the shadow still records that the order would have been pushed')
  })
  await withEnv(OFF, async () => {
    const run = await sweep({ createCandidates: [candidate({ shippingAddress: {}, billingAddress: {} } as Partial<WmsPushCandidate>)] })
    assert.equal(run.result.validationFailed, 1, 'CONTROL: the legacy path records the validation failure')
    assert.deepEqual(run.writes, ['recordValidationFailure:so-1'])
  })
})

// ───────────────────────── 3. ON: the passes that only re-open a create stand down ─────────────────────────

test('ON: the release, revalidation and ambiguous-create passes read nothing and change nothing; OFF they all run (the control)', async () => {
  const seed: Seed = {
    releasable: [heldLink()],
    revalidatable: { links: [], total: 3 },
    ambiguous: { links: [], total: 2 },
  }
  await withEnv(OFF, async () => {
    const run = await sweep(seed)
    for (const name of ['releasableHeldOrders', 'revalidatableLinks', 'ambiguousCreateLinks']) assert.ok(run.reads.includes(name), `CONTROL: ${name} runs when the hold is not enforced`)
  })
  await withEnv(HELD, async () => {
    const run = await sweep(seed)
    console.log(`# ON reads: ${JSON.stringify(run.reads)}`)
    for (const name of ['releasableHeldOrders', 'revalidatableLinks', 'ambiguousCreateLinks']) assert.equal(run.reads.includes(name), false, `${name} stood down`)
    assert.deepEqual(run.writes, [], 'a HELD link is neither released nor parked while the warehouse is held')
    assert.deepEqual(run.calls, [])
  })
})

// ───────────────────────── 4. ON: amend, hold and cancel ─────────────────────────

test('ON: the update, hold and cancel passes call no connector method and write no link; each piece of work is a shadow of its own operation', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ updatable: [updateLink()], holdable: [ref('so-h')], cancellable: [ref('so-c')] })
    console.log(`# ON amend/hold/cancel: ${JSON.stringify(shadows.map((s) => [s.operation, s.subjectId]))}`)
    assert.deepEqual(run.calls, [])
    assert.deepEqual(run.writes, [], 'not even the error note of a link: the same unchanged link is offered when the warehouse may be written')
    assert.equal(run.result.shadowed, 3)
    assert.equal(run.result.updated + run.result.held + run.result.cancelled + run.result.failed + run.result.deadLettered, 0)
    assert.deepEqual(shadows.map((s) => [s.operation, s.subjectId]), [['order.amend', 'so-u'], ['order.hold', 'so-h'], ['order.cancel', 'so-c']])
  })
})

test('ON: an amendment whose payload cannot be built is still a shadow and still touches no link', async () => {
  await withEnv(HELD, async () => {
    const broken = updateLink({ order: { ...candidate({ id: 'so-u', shippingAddress: {}, billingAddress: {} } as Partial<WmsPushCandidate>), shipFromWarehouseId: 'wh-1' } })
    const run = await sweep({ updatable: [broken] })
    assert.equal(run.result.shadowed, 1)
    assert.equal(run.result.failed, 0)
    assert.deepEqual(run.writes, [])
  })
  await withEnv(OFF, async () => {
    const broken = updateLink({ order: { ...candidate({ id: 'so-u', shippingAddress: {}, billingAddress: {} } as Partial<WmsPushCandidate>), shipFromWarehouseId: 'wh-1' } })
    const run = await sweep({ updatable: [broken] })
    assert.equal(run.result.failed, 1, 'CONTROL: the legacy path counts the failure and stamps the link')
    assert.equal(run.writes.length, 1)
  })
})

// ───────────────────────── 5. ON: the verify pass ─────────────────────────

test('ON: a PENDING_VERIFY link is still PROVED (a read) but is never converted: a withdrawn one is not cancelled and its link is left exactly as it is', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ verifiable: [verifyLink()], withdrawn: true }, { verdict: 'ours' })
    console.log(`# ON verify: calls=${JSON.stringify(run.calls)} writes=${JSON.stringify(run.writes)}`)
    assert.deepEqual(run.calls, ['verifyPushedOrder:wms-v'], 'the proof is a read and still happens; no cancel')
    // Only the ROTATION column moves (the verify queue is least-recently-attempted first and bounded): the state is untouched, so nothing becomes a
    // shadow state, but the link goes to the back of the queue instead of heading it for ever and starving the verifications behind it.
    assert.deepEqual(run.writes, ['updateLinkIfState:link-v:PENDING_VERIFY->-'])
    assert.equal(run.result.shadowed, 1)
    assert.deepEqual(shadows.map((s) => s.operation), ['order.hold'])
  })
  await withEnv(OFF, async () => {
    const run = await sweep({ verifiable: [verifyLink()], withdrawn: true }, { verdict: 'ours' })
    assert.deepEqual(run.calls, ['verifyPushedOrder:wms-v', 'cancelOrder:wms-v'], 'CONTROL: the legacy path cancels the withdrawn order')
    assert.equal(run.result.held, 1)
  })
})

type Captured = { id: string; data: Record<string, unknown> }
async function withdrawnSweep(links: WmsPushVerifyLink[], connectorOptions: Parameters<typeof makeConnector>[0], extra: { breaker?: unknown; approved?: boolean } = {}) {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const harness = makePort({ verifiable: links, withdrawn: true, approved: extra.approved ?? true })
  const double = makeConnector(connectorOptions)
  const links_: Captured[] = []
  const states: Captured[] = []
  const wrapped = harness.port.updateLink
  harness.port.updateLink = async (id, data) => { links_.push({ id, data: data as Record<string, unknown> }); return wrapped(id, data) }
  const wrappedIf = harness.port.updateLinkIfState
  harness.port.updateLinkIfState = async (id, from, data) => { states.push({ id, data: data as Record<string, unknown> }); return wrappedIf(id, from, data) }
  if (extra.breaker) (harness.port as unknown as { systemicBreaker: unknown }).systemicBreaker = extra.breaker
  const result = await runWmsOrderPushSweepCore(double.connector, 'mintsoft', harness.port, { now: NOW })
  return { ...harness, ...double, result, linkWrites: links_, quarantines: states }
}
const CANCEL_MARK = 'Withdrawn order not cancelled:'

test('M1 interleave: ownership-read failures between cancel failures keep the marker and the SAME budget, and end with the manual-cancel text, never "could not be verified"', async () => {
  await withEnv(OFF, async () => {
    // C (cancel fails) -> R (read fails) -> C -> R -> C, across five sweeps, each starting from what the previous one wrote.
    let link = verifyLink({ verifyAttempts: 0, lastError: null })
    const script: Array<'C' | 'R'> = ['C', 'R', 'C', 'R', 'C']
    let last: Captured | undefined
    for (const [i, step] of script.entries()) {
      const run = await withdrawnSweep([link], step === 'C' ? { verdict: 'ours', cancelThrows: true } : { verdict: 'unknown' })
      last = run.linkWrites.at(-1)
      assert.ok(last, `sweep ${i + 1} wrote the link`)
      const text = String(last!.data.lastError)
      assert.ok(text.startsWith(CANCEL_MARK) || i === 0 ? true : false, `sweep ${i + 1}: ${text}`)
      if (i < 4) {
        assert.equal(last!.data.state, undefined, `sweep ${i + 1} is still a retry`)
        assert.equal(last!.data.attempts, i + 1, `one budget: attempt ${i + 1}`)
        assert.ok(text.startsWith(CANCEL_MARK), `sweep ${i + 1} keeps the marker: ${text}`)
        link = verifyLink({ verifyAttempts: Number(last!.data.attempts), lastError: text })
      }
    }
    assert.equal(last!.data.state, 'DEAD_LETTER')
    assert.match(String(last!.data.lastError), /may still be live in the warehouse/)
    assert.doesNotMatch(String(last!.data.lastError), /could not be verified/)
  })
  // A read failure as the FINAL step on a proven-ours withdrawn link also gets the manual-cancel text.
  await withEnv(OFF, async () => {
    const run = await withdrawnSweep([verifyLink({ verifyAttempts: 4, lastError: `${CANCEL_MARK} x — IMS will retry` })], { verdict: 'unknown' })
    const w = run.linkWrites.at(-1)!
    assert.equal(w.data.state, 'DEAD_LETTER')
    assert.match(String(w.data.lastError), /may still be live in the warehouse/)
    assert.doesNotMatch(String(w.data.lastError), /could not be verified/)
  })
})

test('M1 refusal branches: IDENTITY_MISMATCH and MERGED_SURVIVOR settle at once (no retry, no dead-letter) and the HOLD intent raises a hold notice', async () => {
  await withEnv(OFF, async () => {
    for (const status of ['IDENTITY_MISMATCH', 'IDENTITY_UNVERIFIABLE', 'MERGED_SURVIVOR']) {
      const run = await withdrawnSweep([verifyLink({ verifyAttempts: 4 })], { verdict: 'ours', cancelStatus: status })
      assert.equal(run.linkWrites[0]!.data.state, 'SYNCED', status)
      assert.equal(run.quarantines.length, 0, status)
      assert.equal(run.result.deadLettered, 0, status)
      assert.equal(run.calls.filter((c) => c.startsWith('cancelOrder')).length, 1, `${status}: one cancel, no retry loop`)
      assert.ok(run.linkWrites.length >= 2, `${status}: a notice/re-point was written after the promotion`)
    }
    const hold = await withdrawnSweep([verifyLink({ verifyAttempts: 4 })], { verdict: 'ours', cancelStatus: 'NOT_CANCELLABLE' }, { approved: false })
    assert.equal(hold.linkWrites[0]!.data.state, 'SYNCED')
    const notice = hold.linkWrites.find((w) => 'holdNoticeAt' in w.data)
    assert.ok(notice, 'a HOLD notice (not a cancel notice) is written')
    assert.equal(hold.linkWrites.some((w) => 'cancelNoticeAt' in w.data), false)
    assert.match(String(notice!.data.lastError), /refused to hold/)
  })
})

test('M1 transient: a THROWN cancel stays PENDING_VERIFY with the cancel marker (never SYNCED), counted as failed only', async () => {
  await withEnv(OFF, async () => {
    const run = await withdrawnSweep([verifyLink({ verifyAttempts: 3 })], { verdict: 'ours', cancelThrows: true })
    assert.equal(run.linkWrites.length, 1)
    const data = run.linkWrites[0]!.data
    assert.equal(data.state, undefined, 'no state change')
    assert.equal(data.attempts, 1, 'the cancel budget restarts: earlier ownership reads are not cancel failures')
    assert.ok(String(data.lastError).startsWith(CANCEL_MARK), String(data.lastError))
    assert.equal(run.result.failed, 1)
    assert.equal(run.result.verifyUnresolved, 0, 'one bucket only')
    assert.equal(run.result.deadLettered, 0)
  })
})

test('M1 boundary: cancel failures count 1..5 while the last error is a cancel failure; the 5th dead-letters with text saying it may still be live', async () => {
  await withEnv(OFF, async () => {
    const mark = `${CANCEL_MARK} earlier failure`
    const fourth = await withdrawnSweep([verifyLink({ verifyAttempts: 3, lastError: mark })], { verdict: 'ours', cancelThrows: true })
    assert.equal(fourth.linkWrites[0]!.data.attempts, 4)
    assert.equal(fourth.linkWrites[0]!.data.state, undefined, 'the 4th failure is still a retry')
    const fifth = await withdrawnSweep([verifyLink({ verifyAttempts: 4, lastError: mark })], { verdict: 'ours', cancelThrows: true })
    assert.equal(fifth.linkWrites[0]!.data.state, 'DEAD_LETTER')
    const text = String(fifth.linkWrites[0]!.data.lastError)
    assert.ok(text.startsWith(CANCEL_MARK))
    assert.match(text, /could not be confirmed/)
    assert.match(text, /may still be live in the warehouse/)
    assert.doesNotMatch(text, /could not be verified after/)
    assert.equal(fifth.result.deadLettered, 1)
    assert.equal(fifth.result.failed, 0, 'not also counted failed')
    // Attempts spent on ownership reads (no cancel marker) are NOT carried into the cancel budget.
    const fresh = await withdrawnSweep([verifyLink({ verifyAttempts: 4, lastError: 'read timed out' })], { verdict: 'ours', cancelThrows: true })
    assert.equal(fresh.linkWrites[0]!.data.state, undefined)
    assert.equal(fresh.linkWrites[0]!.data.attempts, 1)
  })
})

test('M1 definitive: a REFUSED cancel (NOT_CANCELLABLE) is settled at once: SYNCED (dispatch/merge passes keep seeing it) with a cancel notice that says it was refused, never "could not be verified"', async () => {
  await withEnv(OFF, async () => {
    const run = await withdrawnSweep([verifyLink({ verifyAttempts: 4 })], { verdict: 'ours', cancelStatus: 'NOT_CANCELLABLE' })
    assert.equal(run.linkWrites[0]!.data.state, 'SYNCED')
    assert.equal(run.quarantines.length, 0)
    const notice = run.linkWrites.find((w) => 'cancelNoticeAt' in w.data)
    assert.ok(notice, 'an operator-visible cancel notice is written')
    const text = String(notice!.data.lastError)
    assert.match(text, /refused to cancel/)
    assert.match(text, /already picked or despatched/)
    assert.doesNotMatch(text, /could not be verified/)
    assert.deepEqual(run.calls, ['verifyPushedOrder:wms-v', 'cancelOrder:wms-v'], 'no retry loop')
    assert.equal(run.result.deadLettered, 0)
  })
})

test('a NOT_FOUND on the verified-then-withdrawn cancel is NOT recorded as a cancellation or a hold: the link is promoted SYNCED and an operator-visible not-found notice is raised', async () => {
  await withEnv(OFF, async () => {
    for (const approved of [true, false]) {
      const run = await withdrawnSweep([verifyLink({ verifyAttempts: 2 })], { verdict: 'ours', cancelStatus: 'NOT_FOUND' }, { approved })
      const states = run.linkWrites.map((w) => w.data.state).filter(Boolean)
      assert.deepEqual(states, ['SYNCED'], `approved=${approved}: promoted, never CANCELLED/HELD`)
      assert.equal(run.linkWrites.some((w) => 'cancelledAt' in w.data && w.data.cancelledAt), false, 'no cancelledAt evidence is stamped')
      const notice = run.linkWrites.find((w) => 'cancelNoticeAt' in w.data || 'holdNoticeAt' in w.data)
      assert.ok(notice, 'an operator-visible notice is written')
      assert.match(String(notice!.data.lastError), /was not found/)
      assert.match(String(notice!.data.lastError), /NOT recorded it as/)
      assert.equal(run.result.cancelled, 0)
      assert.equal(run.result.held, 0)
      assert.equal(run.result.deadLettered, 0)
      assert.deepEqual(run.calls, ['verifyPushedOrder:wms-v', 'cancelOrder:wms-v'], 'no retry loop')
    }
  })
})

test('verify-pass NOT_FOUND with an INCONCLUSIVE merge lookup is never silent: a not-found notice is raised at once, even when the verify link had spent 4 attempts, and the promotion write restarts the attempts', async () => {
  await withEnv(OFF, async () => {
    for (const approved of [true, false]) {
      const run = await withdrawnSweep([verifyLink({ verifyAttempts: 4, externalOrderNumber: 'WN-V' } as Partial<WmsPushVerifyLink>)], { verdict: 'ours', cancelStatus: 'NOT_FOUND', survivor: { kind: 'INCONCLUSIVE', reason: 'lookup timed out' } }, { approved })
      assert.equal(run.linkWrites[0]!.data.state, 'SYNCED')
      assert.equal(run.linkWrites[0]!.data.attempts, 0, 'the verify attempts are not carried into the merge check or the passes that follow')
      assert.ok(run.calls.includes('findMergedSurvivor:WN-V'))
      const notice = run.linkWrites.find((w) => 'cancelNoticeAt' in w.data || 'holdNoticeAt' in w.data)
      assert.ok(notice, `approved=${approved}: the operator is told`)
      assert.match(String(notice!.data.lastError), /merge was inconclusive \(lookup timed out\)/)
      assert.doesNotMatch(String(notice!.data.lastError), /after \d+ sweeps/)
      assert.equal(run.linkWrites.some((w) => w.data.state === 'CANCELLED' || w.data.state === 'HELD'), false)
    }
  })
})

test('verify-pass NOT_FOUND with the merge lookup ABSENT raises the plain not-found notice; a FOUND survivor whose lineage cannot be proven raises the could-not-be-proven notice and re-points nothing', async () => {
  await withEnv(OFF, async () => {
    const absent = await withdrawnSweep([verifyLink({ externalOrderNumber: 'WN-V' } as Partial<WmsPushVerifyLink>)], { verdict: 'ours', cancelStatus: 'NOT_FOUND', survivor: { kind: 'ABSENT' } })
    assert.match(String(absent.linkWrites.find((w) => 'cancelNoticeAt' in w.data)?.data.lastError), /was not found/)
    const found = await withdrawnSweep([verifyLink({ externalOrderNumber: 'WN-V' } as Partial<WmsPushVerifyLink>)], { verdict: 'ours', cancelStatus: 'NOT_FOUND', survivor: { kind: 'FOUND', externalOrderId: 'wms-s', externalOrderNumber: 'WN-V+X' } })
    assert.equal(found.linkWrites.some((w) => w.data.state === 'MERGED'), false)
    assert.ok(found.linkWrites.find((w) => 'cancelNoticeAt' in w.data), 'an operator notice, not silence')
  })
})

test('M2: write-side cancel failures feed the systemic-failure breaker, so a write-only outage does NOT dead-letter the withdrawn links', async () => {
  const rows = new Map<string, unknown>()
  const raised: unknown[] = []
  const { EMPTY_SYSTEMIC_STATE } = await import('../lib/domain/wms/systemic-failure.ts')
  const store = {
    async load(sweep: string) { return rows.get(sweep) ?? { ...EMPTY_SYSTEMIC_STATE } },
    async save(sweep: string, state: unknown) { rows.set(sweep, state); return true },
    async raise(incident: unknown) { raised.push(incident) },
    async resolve() {},
  }
  await withEnv(OFF, async () => {
    const mark = `${CANCEL_MARK} earlier failure`
    const links = [1, 2, 3, 4, 5].map((i) => verifyLink({ id: `link-${i}`, orderId: `so-${i}`, externalOrderId: `wms-${i}`, verifyAttempts: 4, lastError: mark }))
    const run = await withdrawnSweep(links, { verdict: 'ours', cancelThrows: true }, { breaker: store })
    assert.equal(run.quarantines.length, 0, 'nothing quarantined while the connector is down')
    assert.equal(run.result.deadLettered, 0)
    assert.ok((run.result.systemicSuppressed ?? 0) >= 5, JSON.stringify(run.result))
    assert.ok(raised.length >= 1, 'one incident raised')
  })
  // CONTROL: ONE failing link among healthy ones is not a systemic fault, so it IS parked as before.
  await withEnv(OFF, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const mark = `${CANCEL_MARK} earlier failure`
    const links = [1, 2, 3, 4].map((i) => verifyLink({ id: `link-${i}`, orderId: `so-${i}`, externalOrderId: `wms-${i}`, verifyAttempts: i === 1 ? 4 : 0, lastError: i === 1 ? mark : null }))
    const harness = makePort({ verifiable: links, withdrawn: true, approved: true })
    const parked: string[] = []
    const wrappedIf = harness.port.updateLinkIfState
    harness.port.updateLinkIfState = async (id, from, data) => { parked.push(`${id}:${String((data as Record<string, unknown>).state)}`); return wrappedIf(id, from, data) }
    ;(harness.port as unknown as { systemicBreaker: unknown }).systemicBreaker = store
    const double = makeConnector({ verdict: 'ours' })
    const original = double.connector.cancelOrder
    double.connector.cancelOrder = async (id, clearance) => { if (id === 'wms-1') throw new Error('boom'); return original(id, clearance) }
    const result = await runWmsOrderPushSweepCore(double.connector, 'mintsoft', harness.port, { now: NOW })
    assert.deepEqual(parked, ['link-1:DEAD_LETTER'], 'the lone failing link is parked')
    assert.equal(result.deadLettered, 1)
  })
})

test('ON: a verified link that is not withdrawn is promoted to SYNCED as before (a local write), and its courier task is raised (a local write, nothing sent: not a shadow)', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ verifiable: [verifyLink({ courierPending: true })] }, { verdict: 'ours' })
    assert.deepEqual(run.calls, ['verifyPushedOrder:wms-v'], 'nothing was sent to the warehouse')
    assert.deepEqual(run.writes, ['updateLink:link-v:SYNCED'])
    assert.equal(run.result.verified, 1)
    assert.equal(run.result.shadowed, undefined)
    assert.deepEqual(run.tasks, ['COURIER_FALLBACK:wms-v'])
    assert.deepEqual(shadows, [])
  })
})

// ───────────────────────── 6. the live phase: the obligation time ─────────────────────────

test(`LIVE (grant and ${CUTOFF}): an order paid AFTER the instant is created; one paid BEFORE it is a shadow and is never claimed; one with no paid time is a shadow`, async () => {
  await withEnv(LIVE, async () => {
    const run = await sweep({
      createCandidates: [
        candidate({ id: 'so-after', orderNumber: 'SO-AFTER', paidAt: AFTER_CUTOFF }),
        candidate({ id: 'so-before', orderNumber: 'SO-BEFORE', paidAt: BEFORE_CUTOFF, createdAt: BEFORE_CUTOFF }),
        candidate({ id: 'so-none', orderNumber: 'SO-NONE', paidAt: null, createdAt: undefined }),
        candidate({ id: 'so-created', orderNumber: 'SO-CREATED', paidAt: null, createdAt: AFTER_CUTOFF }),
      ],
    })
    console.log(`# LIVE create: calls=${JSON.stringify(run.calls)} shadows=${JSON.stringify(shadows.map((s) => [s.subjectId, s.reason]))}`)
    assert.deepEqual(run.calls, ['pushOrder:SO-AFTER', 'pushOrder:SO-CREATED'])
    assert.deepEqual(run.writes.filter((w) => w.startsWith('claimForCreate')), ['claimForCreate:so-after', 'claimForCreate:so-created'], 'the pre-cutoff order was never claimed')
    assert.deepEqual(shadows.map((s) => [s.subjectId, s.reason]), [['so-before', 'obligation_before_cutoff'], ['so-none', 'obligation_time_required']])
    assert.equal(run.result.created, 2)
    assert.equal(run.result.shadowed, 2)
  })
})

test('LIVE: an amendment is judged on the time of the CHANGE, not the paid time: a pre-cutover order changed after the instant IS amended; a change made before it, or one with no change time, stays a shadow; cancel and hold have no obligation time and go ahead', async () => {
  await withEnv(LIVE, async () => {
    const link = (id: string, updatedAt: Date | undefined) => updateLink({ id: `link-${id}`, externalOrderId: `wms-${id}`, order: { ...candidate({ id: `so-${id}`, orderNumber: id.toUpperCase(), paidAt: BEFORE_CUTOFF, createdAt: BEFORE_CUTOFF }), updatedAt, shipFromWarehouseId: 'wh-1' } })
    const run = await sweep({ updatable: [link('changed-before', BEFORE_CUTOFF), link('changed-after', AFTER_CUTOFF), link('no-time', undefined)], holdable: [ref('so-h')], cancellable: [ref('so-c')] })
    console.log(`# LIVE amend: calls=${JSON.stringify(run.calls)} shadows=${JSON.stringify(shadows.map((s) => [s.subjectId, s.reason]))}`)
    assert.deepEqual(run.calls, ['updateOrder:wms-changed-after', 'cancelOrder:wms-so-h', 'cancelOrder:wms-so-c'])
    assert.deepEqual(shadows.map((s) => [s.operation, s.subjectId, s.reason]), [
      ['order.amend', 'so-changed-before', 'obligation_before_cutoff'],
      ['order.amend', 'so-no-time', 'obligation_time_required'],
    ])
    assert.equal(run.result.shadowed, 2)
    assert.equal(run.result.updated, 1)
  })
})

test('LIVE: a past-NEW cancellation raises its operator task and posts no comment; the re-open passes run', async () => {
  await withEnv(LIVE, async () => {
    const run = await sweep({ cancellable: [ref('so-c')], releasable: [heldLink()] }, { cancelStatus: 'NOT_CANCELLABLE' })
    assert.ok(run.calls.includes('cancelOrder:wms-so-c'))
    assert.ok(!run.calls.some((call) => call.startsWith('addOrderComment')), 'IMS writes no comment to the warehouse')
    assert.deepEqual(run.tasks, ['CANCEL_NOTICE:wms-so-c'])
    assert.ok(run.reads.includes('releasableHeldOrders') && run.reads.includes('revalidatableLinks') && run.reads.includes('ambiguousCreateLinks'))
    assert.equal(shadows.length, 0)
  })
})

// ───────────────────────── 7. a connector this build does not register is not governed ─────────────────────────

test('ON: a connector id this build does not register has no ownership map: the sweep is the legacy sweep for it', async () => {
  await withEnv(HELD, async () => {
    const run = await sweep({ createCandidates: [candidate()] }, {}, 'acme-wms')
    assert.deepEqual(run.calls, ['pushOrder:SO-1'])
    assert.equal(run.result.created, 1)
    assert.equal(shadows.length, 0)
  })
})

test('PHASE CHANGES MID-SWEEP: the sweep starts held, the live-from instant passes before the create pass; an unscreened candidate with no suppression row is NOT created (deferred to the next tick)', async () => {
  await withEnv(HELD, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const harness = makePort({ createCandidates: [candidate({ id: 'so-1' })] })
    const inner = harness.port.createCandidates
    harness.port.createCandidates = async (...args) => {
      Object.assign(process.env, { [OUTBOUND_GRANT_ENV.mintsoft]: GRANT, [PRODUCER_CUTOFF_ENV.mintsoft]: CUTOFF })
      return inner(...args)
    }
    const { connector, calls } = makeConnector()
    const result = await runWmsOrderPushSweepCore(connector, 'mintsoft', harness.port, { now: NOW })
    console.log(`# mid-sweep: calls=${JSON.stringify(calls)} writes=${JSON.stringify(harness.writes)} reads=${JSON.stringify(harness.reads)}`)
    assert.deepEqual(calls, [], 'no warehouse order was created for an unscreened candidate')
    assert.deepEqual(harness.writes, [], 'nothing claimed')
    assert.equal(result.created, 0)
    // the next tick (now live from its start) screens and creates
    const next = await runWmsOrderPushSweepCore(connector, 'mintsoft', harness.port, { now: NOW })
    assert.equal(next.created, 1)
    assert.ok(harness.reads.includes('screenLiveWithdrawals'))
  })
})

test('STARVATION: more shadowed pre-cutoff candidates than the batch size do not stop a post-cutoff candidate being created (the query leaves them out)', async () => {
  await withEnv(LIVE, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const old = [1, 2, 3].map((n) => candidate({ id: `old-${n}`, orderNumber: `OLD-${n}`, paidAt: BEFORE_CUTOFF, createdAt: BEFORE_CUTOFF }))
    const fresh = candidate({ id: 'new-1', orderNumber: 'NEW-1' })
    const harness = makePort({})
    // A port that behaves like the real query: oldest first, bounded by the limit, and honouring the floor when it is given.
    harness.port.createCandidates = async (_connector, _bound, limit, paidNotBefore) => {
      return [...old, fresh].filter((row) => !paidNotBefore || (row.paidAt !== null && row.paidAt !== undefined && row.paidAt >= paidNotBefore)).slice(0, limit)
    }
    const { connector, calls } = makeConnector()
    const result = await runWmsOrderPushSweepCore(connector, 'mintsoft', harness.port, { now: NOW, batchSize: 2 })
    console.log(`# starvation: calls=${JSON.stringify(calls)} shadowed=${result.shadowed ?? 0}`)
    assert.deepEqual(calls, ['pushOrder:NEW-1'])
    assert.equal(result.created, 1)
  })
})

// ───────────────────────── 5. LIVE: no recovery pass re-queues an order the create query would exclude ─────────────────────────

const recoveryOrder = (id: string, paidAt: Date) => ({ ...candidate({ id, orderNumber: id.toUpperCase(), paidAt, createdAt: paidAt }), shipFromWarehouseId: 'wh-1' })
const recoveryCases = [
  {
    name: 'HELD release',
    seed: (id: string, paidAt: Date): Seed => ({ releasable: [{ ...heldLink(), id: `link-${id}`, orderId: id, order: { id, orderNumber: id.toUpperCase(), externalOrderNumber: null, paidAt } }] }),
    counter: 'released' as const,
  },
  {
    name: 'VALIDATION_FAILED revalidation',
    seed: (id: string, paidAt: Date): Seed => ({ revalidatable: { total: 1, links: [{ id: `link-${id}`, orderId: id, lastError: 'old error', attempts: 0, dispatchedCallFloor: 0, pushedAt: null, externalOrderId: null, order: recoveryOrder(id, paidAt) }] } }),
    counter: 'revalidated' as const,
  },
  {
    name: 'AMBIGUOUS_CREATE re-queue',
    seed: (id: string, paidAt: Date): Seed => ({ ambiguous: { total: 1, links: [{ id: `link-${id}`, orderId: id, lastError: 'old error', attempts: 1, dispatchedCallFloor: 1, pushedAt: null, externalOrderId: null, order: recoveryOrder(id, paidAt) }] } }),
    counter: 'ambiguousCreateRequeued' as const,
  },
]
for (const recovery of recoveryCases) {
  test(`LIVE, ${recovery.name}: an order paid BEFORE the live-from instant is NOT re-queued (link untouched, refusal counted); one paid AFTER still is`, async () => {
    await withEnv(LIVE, async () => {
      const pre = await sweep(recovery.seed('so-pre', BEFORE_CUTOFF))
      console.log(`# ${recovery.name} pre-cutoff: writes=${JSON.stringify(pre.writes)} refused=${pre.result.recoveryRefusedPreCutoff}`)
      assert.deepEqual(pre.writes.filter((write) => !write.startsWith('claimForCreate') && !write.startsWith('upsertByOrder')), [], 'no link write of any kind (no state, error, id or stamp changed)')
      assert.equal(pre.result.recoveryRefusedPreCutoff, 1)
      assert.equal(pre.result[recovery.counter], 0, 'and it is not reported as recovered')
      const post = await sweep(recovery.seed('so-post', AFTER_CUTOFF))
      assert.equal(post.result[recovery.counter], 1, 'a post-cutoff order is still re-queued')
      assert.equal(post.result.recoveryRefusedPreCutoff, undefined, 'the key is absent when nothing was refused')
    })
  })
}

test('OFF: a pre-cutoff order in each recovery state is re-queued exactly as before (no floor, no refusal key)', async () => {
  await withEnv(OFF, async () => {
    for (const recovery of recoveryCases) {
      const run = await sweep(recovery.seed('so-pre', BEFORE_CUTOFF))
      assert.equal(run.result[recovery.counter], 1, recovery.name)
      assert.equal('recoveryRefusedPreCutoff' in run.result, false)
    }
  })
})

test('STARVATION (amend queue): more shadowed pre-cutoff-changed links than the batch size do not stop a post-cutoff-changed one being amended', async () => {
  await withEnv(LIVE, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const link = (id: string, updatedAt: Date) => updateLink({ id: `link-${id}`, externalOrderId: `wms-${id}`, order: { ...candidate({ id: `so-${id}`, orderNumber: id.toUpperCase(), paidAt: BEFORE_CUTOFF }), updatedAt, shipFromWarehouseId: 'wh-1' } })
    const rows = [1, 2, 3].map((n) => link(`old-${n}`, BEFORE_CUTOFF)).concat(link('fresh', AFTER_CUTOFF))
    const harness = makePort({})
    // Oldest change first, bounded by the limit, honouring the floor when given: like the real query.
    harness.port.updatableLinks = async (_connector, limit, changedNotBefore) =>
      rows.filter((row) => !changedNotBefore || (row.order.updatedAt as Date) >= changedNotBefore).slice(0, limit)
    const { connector, calls } = makeConnector()
    const result = await runWmsOrderPushSweepCore(connector, 'mintsoft', harness.port, { now: NOW, batchSize: 2 })
    assert.deepEqual(calls, ['updateOrder:wms-fresh'])
    assert.equal(result.updated, 1)
  })
})

test('CLAIM-TIME RE-PROOF: paidAt corrected to before the live-from instant between the create decision and the claim: no claim write, no connector call, counted; unchanged still proceeds', async () => {
  await withEnv(LIVE, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const { wmsPaidBeforeCreateFloor } = await import('../lib/domain/wms/create-eligibility.ts')
    for (const changed of [true, false]) {
      const harness = makePort({ createCandidates: [candidate({ id: 'so-1', paidAt: AFTER_CUTOFF })] })
      // The real port re-reads the CURRENT paid time under the row lock and refuses before any write; this double does the same.
      harness.port.claimForCreate = async (orderId, _connector, _at, paidNotBefore) => {
        const current = changed ? BEFORE_CUTOFF : AFTER_CUTOFF
        if (paidNotBefore && wmsPaidBeforeCreateFloor(current, paidNotBefore)) return 'REFUSED_PRE_CUTOVER'
        harness.writes.push(`claimForCreate:${orderId}`)
        return 'CLAIMED'
      }
      const { connector, calls } = makeConnector()
      const result = await runWmsOrderPushSweepCore(connector, 'mintsoft', harness.port, { now: NOW })
      if (changed) {
        assert.deepEqual(calls, [], 'no create sent for the bridge-owned order')
        assert.deepEqual(harness.writes, [], 'nothing claimed, link untouched')
        assert.equal(result.created, 0)
        assert.equal(result.recoveryRefusedPreCutoff, 1)
      } else {
        assert.deepEqual(calls, ['pushOrder:SO-1'])
        assert.equal(result.created, 1)
      }
    }
  })
})

test('HELD verify queue: the verified-then-withdrawn shadow stamps only lastAttemptAt (the rotation column), never the state or the error; the live path is untouched', async () => {
  const stamped: Array<{ id: string; from: string; data: Record<string, unknown> }> = []
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  await withEnv(HELD, async () => {
    const harness = makePort({ verifiable: [verifyLink()], withdrawn: true })
    const original = harness.port.updateLinkIfState
    harness.port.updateLinkIfState = async (id, from, data) => { stamped.push({ id, from, data: data as Record<string, unknown> }); return original(id, from, data) }
    await runWmsOrderPushSweepCore(makeConnector({ verdict: 'ours' }).connector, 'mintsoft', harness.port, { now: NOW })
  })
  console.log(`# held verify stamp: ${JSON.stringify(stamped.map((s) => Object.keys(s.data)))}`)
  assert.equal(stamped.length, 1)
  assert.deepEqual(Object.keys(stamped[0]!.data), ['lastAttemptAt'])
  assert.equal(stamped[0]!.from, 'PENDING_VERIFY')
})

test('HELD create pass walks the candidates by a rotating cursor: the page after the cursor is asked for, the cursor advances on a full page and resets on a short one; OFF asks the legacy question with no cursor', async () => {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const run = async (env: Record<string, string>, initial: string | null, pageIds: string[]) => {
    const state = { cursor: initial, asked: [] as Array<unknown>, writes: [] as Array<string | null> }
    await withEnv(env, async () => {
      const harness = makePort({ createCandidates: pageIds.map((id) => candidate({ id, orderNumber: id })) })
      harness.port.createCandidates = async (_c, _b, _l, _p, rotation) => { state.asked.push(rotation ?? null); return pageIds.map((id) => candidate({ id, orderNumber: id })) }
      harness.port.heldCreateCursor = { read: async () => state.cursor, write: async (value) => { state.writes.push(value); state.cursor = value } }
      await runWmsOrderPushSweepCore(makeConnector().connector, 'mintsoft', harness.port, { now: NOW, batchSize: 2 })
    })
    return state
  }
  const full = await run(HELD, 'so-a', ['so-b', 'so-c'])
  assert.deepEqual(full.asked, [{ afterId: 'so-a' }])
  assert.deepEqual(full.writes, ['so-c'], 'a full page advances the cursor to its last id')
  const short = await run(HELD, 'so-c', ['so-d'])
  assert.deepEqual(short.writes, [null], 'a short page ends the walk and the next tick starts at the head')
  const off = await run(OFF, null, ['so-b', 'so-c'])
  assert.deepEqual(off.asked, [null], 'CONTROL: switch OFF asks the legacy question with no rotation')
  assert.deepEqual(off.writes, [], 'CONTROL: and keeps no cursor')
})

test('HELD create whose shadow write FAILS: not a clean held outcome (counted apart, logged, no link, no claim); the batch is not blocked; the next pass records it once; OFF is untouched', async () => {
  const logged: string[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
  try {
    await withEnv(HELD, async () => {
      failShadowWrites = true
      const failing = await sweep({ createCandidates: [candidate({ id: 'so-a', orderNumber: 'SO-A' }), candidate({ id: 'so-b', orderNumber: 'SO-B' })] })
      failShadowWrites = false
      console.log(`# unrecorded: ${JSON.stringify(failing.result)} writes=${JSON.stringify(failing.writes)} calls=${JSON.stringify(failing.calls)}`)
      assert.equal(failing.result.shadowUnrecorded, 2, 'both are reported as unrecorded, and the second is still attempted (the failing order does not block the batch)')
      assert.equal('shadowed' in failing.result, false, 'and neither is counted as a clean shadow')
      assert.deepEqual(failing.writes, [], 'no claim, no link write')
      assert.deepEqual(failing.calls, [], 'nothing sent')
      assert.ok(logged.filter((line) => line.includes('shadow_create_unrecorded')).length === 2, 'each is logged with the closed code')
      const retry = await sweep({ createCandidates: [candidate({ id: 'so-a', orderNumber: 'SO-A' }), candidate({ id: 'so-b', orderNumber: 'SO-B' })] })
      assert.equal(retry.result.shadowed, 2, 'the next pass records them')
      assert.equal('shadowUnrecorded' in retry.result, false)
      assert.deepEqual(shadows.map((s) => s.subjectId).sort(), ['so-a', 'so-b'])
    })
  } finally {
    console.error = originalError
    failShadowWrites = false
  }
  await withEnv(OFF, async () => {
    const run = await sweep({ createCandidates: [candidate()] })
    assert.equal('shadowUnrecorded' in run.result, false, 'CONTROL: switch off never reaches the arm')
    assert.deepEqual(run.calls, ['pushOrder:SO-1'])
  })
})

test('HOLD intent: the dead-letter text says the order is ours, IMS asked for a HOLD, check it and hold it there; never "cancel it there"; error text embedded after the marker cannot flip the intent', async () => {
  await withEnv(OFF, async () => {
    const { withdrawnCancelIntentOf } = await import('../lib/domain/wms/withdrawn-cancel-text.ts')
    const { buildBlockedWmsPushRow } = await import('../lib/domain/wms/push-recovery-affordance.ts')
    // A prior hold failure whose EMBEDDED error text mentions "(cancel)" and "warehouse cancel": only IMS's own segment is read.
    const prior = `${CANCEL_MARK} (hold) the customer withdrew this order but the warehouse hold could not be confirmed (upstream said: (cancel) warehouse cancel failed) — IMS will retry`
    assert.equal(withdrawnCancelIntentOf(prior), 'hold')
    const run = await withdrawnSweep([verifyLink({ verifyAttempts: 4, lastError: prior })], { verdict: 'ours', cancelThrows: true }, { approved: false })
    const w = run.linkWrites.at(-1)!
    assert.equal(w.data.state, 'DEAD_LETTER')
    const text = String(w.data.lastError)
    assert.match(text, /is verified as ours[^]*asked the warehouse to HOLD it[^]*not yet established[^]*hold could not be confirmed/)
    assert.match(text, /check it there and hold it if it must not ship/)
    assert.doesNotMatch(text, /cancel it there by hand/)
    const row = buildBlockedWmsPushRow({
      orderId: 'so-h', connector: 'mintsoft', state: 'DEAD_LETTER', attempts: 5, dispatchedCallFloor: 5, externalOrderId: 'M-3', pushedAt: new Date(), lastError: text,
      lastAttemptAt: new Date(), order: { id: 'so-h', orderNumber: 'SO-H', externalOrderNumber: null },
    })
    assert.match(String(row.replayRefusal), /IS this order's own[^]*HOLD it[^]*hold it there if it must not ship/)
    assert.doesNotMatch(String(row.replayRefusal), /Cancel it in the warehouse system/)
    // Cancel intent keeps the cancel wording.
    const cancel = await withdrawnSweep([verifyLink({ verifyAttempts: 4, lastError: `${CANCEL_MARK} (cancel) x — IMS will retry` })], { verdict: 'ours', cancelThrows: true })
    assert.match(String(cancel.linkWrites.at(-1)!.data.lastError), /cancel it there by hand/)
  })
})
