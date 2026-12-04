import assert from 'node:assert/strict'
import net from 'node:net'
import test, { beforeEach, mock } from 'node:test'

/**
 * o3d-6ldlj — the connector half of "an IMS cancel / hold reaches the WooCommerce order": `pushImsStatusToWc`
 * for CANCELLED / ON_HOLD. It used to have NO guard at all (DEFECT A): a failed GET was ignored and the PUT went
 * out BLIND, and an IMS cancel PUT `cancelled` over a WooCommerce order that was completed or refunded.
 *
 * Doubles: the WooCommerce REST edge (`wcFetch`/`wcPut`: counted, never a socket), the database rows the push
 * reads/writes, and the activity log. The importer's reading (readWcOrderStatus) and the classifier are the REAL
 * ones, over a mapping table the tests control.
 */

type Row = Record<string, unknown>

const state = {
  wcStatus: 'processing' as string | undefined,
  fetchError: undefined as string | undefined,
  fetches: [] as string[],
  puts: [] as Array<{ path: string; body: Row }>,
  putError: undefined as string | undefined,
  syncLogs: [] as Row[],
  activity: [] as Row[],
  linked: true,
  mappings: [] as Array<{ externalStatus: string; imsStatus: string }>,
  fetchThrows: false,
  /** Whether the sync log holds IMS's own successful on-hold push for the order (the proof a release needs). */
  holdProven: true,
  proofQueries: [] as Row[],
  /** How the store answers a successful PUT: as asked, with another status, or with none. */
  putAnswer: 'as-asked' as 'as-asked' | 'rewrites-to-processing' | 'rewrites-to-on-hold' | 'no-status' | 'prefixed',
}

mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async (entry: Row) => { state.activity.push(entry) } },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: {
        findUnique: async () => ({
          externalOrderNumber: 'WC-1001',
          trackingNumber: null,
          shippingService: null,
          shoppingLinks: state.linked ? [{ externalOrderId: '1001', externalOrderNumber: '1001' }] : [],
        }),
      },
      shoppingStatusMapping: { findMany: async () => state.mappings },
      setting: { findMany: async () => [] },
      shoppingSyncLog: {
        findMany: async (args: Row) => { state.proofQueries.push(args); return state.holdProven ? [{ payload: { status: 'on-hold' } }] : [] },
        create: async ({ data }: { data: Row }) => { state.syncLogs.push(data); return data },
      },
    },
  },
})
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string) => {
      state.fetches.push(path)
      if (state.fetchThrows) throw new Error('socket hang up')
      if (state.fetchError) return { data: null, totalPages: 0, totalItems: 0, error: state.fetchError }
      return { data: { status: state.wcStatus }, totalPages: 1, totalItems: 1 }
    },
    wcPut: async (path: string, body: Row) => {
      state.puts.push({ path, body })
      if (state.putError) return { data: null, error: state.putError }
      if (state.putAnswer === 'rewrites-to-processing') return { data: { status: 'processing', date_modified_gmt: '2026-10-04T10:00:05' } }
      if (state.putAnswer === 'rewrites-to-on-hold') return { data: { status: 'on-hold', date_modified_gmt: '2026-10-04T10:00:05' } }
      if (state.putAnswer === 'no-status') return { data: { date_modified_gmt: '2026-10-04T10:00:05' } }
      if (state.putAnswer === 'prefixed') return { data: { status: `wc-${String(body.status)}`, date_modified_gmt: '2026-10-04T10:00:05' } }
      return { data: { status: body.status, date_modified_gmt: '2026-10-04T10:00:05' } }
    },
  },
})

beforeEach(() => {
  state.wcStatus = 'processing'
  state.fetchError = undefined
  state.fetches.length = 0
  state.puts.length = 0
  state.putError = undefined
  state.syncLogs.length = 0
  state.activity.length = 0
  state.linked = true
  state.mappings = []
  state.fetchThrows = false
  state.holdProven = true
  state.proofQueries.length = 0
  state.putAnswer = 'as-asked'
})

async function push(status: 'CANCELLED' | 'ON_HOLD' | 'SHIPPED' | 'PROCESSING' | 'RELEASED_FROM_HOLD') {
  const { pushImsStatusToWc } = await import('@/lib/connectors/woocommerce/sync/order-status')
  return pushImsStatusToWc('so-1', status)
}

test('o3d-6ldlj (trap): the repo outbound-network trap is installed in this run, with a LOCAL control that really connects', async () => {
  // Every test in this file reaches WooCommerce only through the counting doubles above. This proves the
  // belt-and-braces trap (tests/no-outbound-network.cjs, loaded by the npm scripts) is live in THIS process, so a
  // forgotten double would fail rather than reach the live store. The control is a listener WE start on loopback.
  const server = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve() })
      socket.on('error', reject)
    })
    let refused: unknown = null
    await new Promise<void>((resolve) => {
      const socket = net.connect(443, '203.0.113.7') // TEST-NET-3: never routable, refused before any connect
      socket.on('error', (error) => { refused = error; resolve() })
      socket.on('connect', () => { socket.destroy(); resolve() })
    })
    assert.equal((refused as Error | null)?.name, 'OutboundNetworkBlockedError', 'a non-loopback connect is refused by the trap')
  } finally {
    server.close()
  }
})

test('o3d-6ldlj (a): a PROCESSING order is cancelled / held with one PUT each', async () => {
  const cancel = await push('CANCELLED')
  assert.equal(state.fetches.length, 1, 'precondition: WooCommerce was asked what state the order is in')
  assert.deepEqual(cancel, { kind: 'pushed' })
  assert.deepEqual(state.puts, [{ path: '/orders/1001', body: { status: 'cancelled' } }])

  state.fetches.length = 0
  state.puts.length = 0
  const hold = await push('ON_HOLD')
  assert.equal(state.fetches.length, 1)
  assert.deepEqual(hold, { kind: 'pushed' })
  assert.deepEqual(state.puts, [{ path: '/orders/1001', body: { status: 'on-hold' } }])
})

test('hold release (a): an ON-HOLD store order is moved to processing with ONE PUT, confirmed by the PUT response, and the echo marker is recorded', async () => {
  state.wcStatus = 'on-hold'
  const outcome = await push('RELEASED_FROM_HOLD')
  assert.equal(state.fetches.length, 1, 'precondition: WooCommerce was asked what state the order is in')
  assert.deepEqual(outcome, { kind: 'pushed' })
  assert.deepEqual(state.puts, [{ path: '/orders/1001', body: { status: 'processing' } }])
  assert.equal((state.syncLogs[0]?.payload as Row).status, 'processing')

  // A prefixed echo (`wc-processing`) is the same slug; a store that answers with ANOTHER status (a plugin put it back on hold) or none is NOT confirmed.
  for (const answer of ['rewrites-to-on-hold', 'no-status'] as const) {
    state.puts.length = 0
    state.syncLogs.length = 0
    state.wcStatus = 'on-hold'
    state.putAnswer = answer
    const unconfirmed = await push('RELEASED_FROM_HOLD')
    assert.equal(state.puts.length, 1, `${answer}: precondition: the PUT went out`)
    assert.equal(unconfirmed.kind, 'unconfirmed', answer)
    assert.deepEqual(state.syncLogs, [], `${answer}: nothing recorded as pushed`)
  }
})

test('hold release (proof): an on-hold store order IMS never put on hold (WooCommerce\'s own unpaid hold: bank transfer, cheque) is NEVER released: needs-operator with a clear cause, zero PUTs; with IMS\'s own on-hold push on record it is released', async () => {
  state.wcStatus = 'on-hold'
  state.holdProven = false
  const outcome = await push('RELEASED_FROM_HOLD')
  assert.equal(state.fetches.length, 1, 'precondition: the status was read')
  assert.equal(state.proofQueries.length, 1, 'precondition: the proof was asked for')
  assert.equal(outcome.kind, 'ineligible')
  if (outcome.kind === 'ineligible') {
    assert.equal(outcome.class, 'needs-operator')
    assert.match(String(outcome.detail), /no record of putting it on hold.*unpaid.*paid/)
  }
  assert.deepEqual(state.puts, [], 'no PUT: it could mark an unpaid order as paid')
  // The proof is the NEWEST landed status push IMS made for THIS order and THIS store order, and it must be on-hold.
  assert.deepEqual(state.proofQueries[0], {
    where: { connector: 'woocommerce', direction: 'TO_CONNECTOR', status: 'SYNCED', entityType: 'SalesOrder', entityId: 'so-1', externalId: '1001' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { payload: true },
    take: 25,
  })

  state.holdProven = true
  assert.deepEqual(await push('RELEASED_FROM_HOLD'), { kind: 'pushed' })
  assert.equal(state.puts.length, 1)

  // The proof is only asked for when the store is on-hold: already processing needs none.
  state.proofQueries.length = 0
  state.puts.length = 0
  state.holdProven = false
  state.wcStatus = 'processing'
  assert.deepEqual(await push('RELEASED_FROM_HOLD'), { kind: 'already-at-target' })
  assert.deepEqual([state.proofQueries.length, state.puts.length], [0, 0])
})

test('hold release (no generic path): a plain PROCESSING request is not pushable (no WooCommerce equivalent), so no generic caller can write processing', async () => {
  state.wcStatus = 'on-hold'
  assert.deepEqual(await push('PROCESSING'), { kind: 'not-applicable' })
  assert.deepEqual([state.fetches.length, state.puts.length], [0, 0])
})

test('hold release (b): a COMPLETED, REFUNDED or CANCELLED store order is never touched, whatever the mapping says: finalised, ZERO PUTs', async () => {
  let evaluated = 0
  for (const slug of ['completed', 'refunded', 'cancelled']) {
    for (const mapping of [null, 'PROCESSING', 'ON_HOLD', 'PACKING'] as const) {
      state.puts.length = 0
      state.fetches.length = 0
      state.wcStatus = slug
      state.mappings = mapping ? [{ externalStatus: slug, imsStatus: mapping }] : []
      const outcome = await push('RELEASED_FROM_HOLD')
      assert.equal(state.fetches.length, 1, `${slug}/${mapping}: precondition: the status was read`)
      assert.deepEqual(outcome, { kind: 'ineligible', wcStatus: slug, class: 'finalised' }, `${slug}/${mapping}`)
      assert.deepEqual(state.puts, [], `${slug}/${mapping}: no PUT over a settled order`)
      evaluated++
    }
  }
  assert.equal(evaluated, 12)
})

test('hold release (c): a store order already at processing (the hold never landed) is a success with ZERO PUTs; any other status needs an operator and sends nothing; an unreadable one is a retry', async () => {
  state.wcStatus = 'processing'
  state.mappings = [{ externalStatus: 'processing', imsStatus: 'ON_HOLD' }]
  assert.deepEqual(await push('RELEASED_FROM_HOLD'), { kind: 'already-at-target' })
  assert.deepEqual(state.puts, [])
  state.mappings = []

  let evaluated = 0
  for (const slug of ['pending', 'failed', 'partial-shipped', 'pending-wdraw', 'withdrawn', 'ready-to-ship', 'weird-custom']) {
    state.puts.length = 0
    state.fetches.length = 0
    state.wcStatus = slug
    const outcome = await push('RELEASED_FROM_HOLD')
    assert.equal(state.fetches.length, 1, `${slug}: precondition: read`)
    assert.equal(outcome.kind, 'ineligible', slug)
    if (outcome.kind === 'ineligible') {
      assert.equal(outcome.class, 'needs-operator', slug)
      assert.match(String(outcome.detail), /./, `${slug}: carries its own cause`)
    }
    assert.deepEqual(state.puts, [], `${slug}: no PUT`)
    evaluated++
  }
  assert.equal(evaluated, 7)

  state.puts.length = 0
  state.fetchError = 'HTTP 503'
  assert.deepEqual(await push('RELEASED_FROM_HOLD'), { kind: 'read-failed', error: 'HTTP 503' })
  assert.deepEqual(state.puts, [], 'a failed read never becomes a blind PUT')
})

test('hold release (d): the release PUT is refused once IMS no longer wants it (held again mid-attempt), and sent when it still does', async () => {
  const { runWithWcAttemptFence } = await import('@/lib/connectors/woocommerce/attempt-fence')
  for (const [wanted, puts] of [[false, 0], [true, 1]] as const) {
    state.puts.length = 0
    state.wcStatus = 'on-hold'
    const outcome = await runWithWcAttemptFence({ signal: new AbortController().signal, stillOwned: async () => true, stillWanted: async () => wanted }, () => push('RELEASED_FROM_HOLD'))
    assert.equal(state.puts.length, puts, `wanted=${wanted}`)
    assert.equal(outcome.kind, wanted ? 'pushed' : 'error')
  }
})

test('o3d-6ldlj (b, DEFECT A): an UNREADABLE WooCommerce status sends NO PUT and is a read-failure to retry', async () => {
  let evaluated = 0
  for (const status of ['CANCELLED', 'ON_HOLD'] as const) {
    state.puts.length = 0
    state.fetches.length = 0
    state.activity.length = 0
    state.fetchError = 'HTTP 503'
    const outcome = await push(status)
    assert.equal(state.fetches.length, 1, `${status}: precondition — the read was attempted and failed`)
    assert.deepEqual(outcome, { kind: 'read-failed', error: 'HTTP 503' }, status)
    assert.deepEqual(state.puts, [], `${status}: the blind PUT is closed`)
    const skipped = state.activity.filter((a) => a.action === 'wc_status_push_skipped')
    assert.equal(skipped.length, 1, status)
    assert.equal(skipped[0].level, 'WARNING')
    assert.match(String(skipped[0].description), /this attempt sent nothing/, `${status}: true here, because the read failed before any PUT (puts asserted 0 above)`)
    evaluated++
  }
  assert.equal(evaluated, 2)
})

test('o3d-6ldlj (b2): a THROWING WooCommerce read is an error and sends no PUT', async () => {
  state.fetchThrows = true
  const outcome = await push('CANCELLED')
  assert.equal(state.fetches.length, 1, 'precondition: the throwing double was reached')
  assert.deepEqual(outcome, { kind: 'error', error: 'socket hang up' })
  assert.deepEqual(state.puts, [])
})

test('o3d-6ldlj (c): a COMPLETED or REFUNDED order is never overwritten by a cancel or hold, even mapped to an in-flight status', async () => {
  let evaluated = 0
  for (const status of ['CANCELLED', 'ON_HOLD'] as const) {
    for (const slug of ['completed', 'refunded']) {
      for (const mapping of [null, 'PROCESSING', 'PACKING'] as const) {
        state.puts.length = 0
        state.fetches.length = 0
        state.wcStatus = slug
        state.mappings = mapping ? [{ externalStatus: slug, imsStatus: mapping }] : []
        const outcome = await push(status)
        assert.equal(state.fetches.length, 1, `${status}/${slug}/${mapping}: precondition — the status was read`)
        assert.deepEqual(outcome, { kind: 'ineligible', wcStatus: slug, class: 'finalised' }, `${status}/${slug}/${mapping}`)
        assert.deepEqual(state.puts, [], `${status}/${slug}/${mapping}: no PUT over a settled order`)
        evaluated++
      }
    }
  }
  assert.equal(evaluated, 12)
})

test('o3d-6ldlj (d): a held push never goes over a cancelled order, even with a mapping row sending cancelled to PROCESSING', async () => {
  state.wcStatus = 'cancelled'
  state.mappings = [{ externalStatus: 'cancelled', imsStatus: 'PROCESSING' }]
  const outcome = await push('ON_HOLD')
  assert.equal(state.fetches.length, 1, 'precondition: read')
  assert.deepEqual(outcome, { kind: 'ineligible', wcStatus: 'cancelled', class: 'finalised' })
  assert.deepEqual(state.puts, [])
  // and the same order is simply already at target for a cancel
  state.fetches.length = 0
  assert.deepEqual(await push('CANCELLED'), { kind: 'already-at-target' })
  assert.deepEqual(state.puts, [])
})

test('o3d-6ldlj (e): partial-shipped and EU-withdrawal statuses are never pushed over automatically: needs-operator, zero PUTs', async () => {
  let evaluated = 0
  for (const status of ['CANCELLED', 'ON_HOLD'] as const) {
    for (const slug of ['partial-shipped', 'pending-wdraw', 'withdrawn']) {
      state.puts.length = 0
      state.fetches.length = 0
      state.wcStatus = slug
      state.mappings = [{ externalStatus: slug, imsStatus: 'PROCESSING' }] // the mapping must not make it pushable
      const outcome = await push(status)
      assert.equal(state.fetches.length, 1, `${status}/${slug}: precondition — read`)
      assert.equal(outcome.kind, 'ineligible', `${status}/${slug}`)
      if (outcome.kind === 'ineligible') assert.deepEqual({ wcStatus: outcome.wcStatus, class: outcome.class, hasDetail: typeof outcome.detail === 'string' }, { wcStatus: slug, class: 'needs-operator', hasDetail: true }, `${status}/${slug}`)
      assert.deepEqual(state.puts, [], `${status}/${slug}`)
      evaluated++
    }
  }
  assert.equal(evaluated, 6)
})

test('o3d-6ldlj (f): an UNMAPPED custom status is held with class unknown; a custom in-flight status mapped to PICKING is pushed', async () => {
  state.wcStatus = 'awaiting-courier'
  assert.deepEqual(await push('CANCELLED'), { kind: 'ineligible', wcStatus: 'awaiting-courier', class: 'unknown' })
  assert.deepEqual(state.puts, [])

  state.wcStatus = 'picking-custom'
  state.mappings = [{ externalStatus: 'picking-custom', imsStatus: 'PICKING' }]
  assert.deepEqual(await push('ON_HOLD'), { kind: 'pushed' })
  assert.equal(state.puts.length, 1)
})

test('o3d-6ldlj (g): a failed write is logged and nothing is recorded as pushed; a good one records the echo marker', async () => {
  state.putError = 'HTTP 500'
  assert.deepEqual(await push('CANCELLED'), { kind: 'write-failed', error: 'HTTP 500' })
  assert.equal(state.puts.length, 1, 'precondition: the write was attempted')
  assert.deepEqual(state.syncLogs, [])
  assert.equal(state.activity.filter((a) => a.action === 'wc_push_failed').length, 1)

  state.putError = undefined
  state.puts.length = 0
  assert.deepEqual(await push('ON_HOLD'), { kind: 'pushed' })
  const logs: Row[] = state.syncLogs
  assert.equal(logs.length, 1)
  const payload = logs[0].payload as Row
  assert.equal(payload.status, 'on-hold')
  assert.equal(payload.pushedDateModifiedGmt, '2026-10-04T10:00:05')
})

test('o3d-6ldlj (h): an order with no WooCommerce link is left alone', async () => {
  state.linked = false
  assert.deepEqual(await push('CANCELLED'), { kind: 'not-applicable' })
  assert.deepEqual(state.fetches, [])
  assert.deepEqual(state.puts, [])
})

test('o3d-6ldlj (i): the PUT is refused once the deadline passed, the worker lost its job, or IMS no longer wants it, and sent when none', async () => {
  const { runWithWcAttemptFence } = await import('@/lib/connectors/woocommerce/attempt-fence')
  const expired = new AbortController()
  expired.abort()
  const live = () => new AbortController().signal
  const cases: Array<{
    name: string
    fence: { signal: AbortSignal; stillOwned: () => Promise<boolean>; stillWanted?: () => Promise<boolean> }
    puts: number
    outcome: string
    error?: RegExp
  }> = [
    { name: 'deadline passed', fence: { signal: expired.signal, stillOwned: async () => true, stillWanted: async () => true }, puts: 0, outcome: 'error', error: /deadline passed/ },
    { name: 'lock lost (parked/replayed)', fence: { signal: live(), stillOwned: async () => false, stillWanted: async () => true }, puts: 0, outcome: 'error', error: /no longer owns/ },
    { name: 'IMS no longer wants it (hold released mid-attempt)', fence: { signal: live(), stillOwned: async () => true, stillWanted: async () => false }, puts: 0, outcome: 'error', error: /no longer in the status/ },
    { name: 'owned, wanted, inside the deadline', fence: { signal: live(), stillOwned: async () => true, stillWanted: async () => true }, puts: 1, outcome: 'pushed' },
  ]
  let evaluated = 0
  for (const c of cases) {
    state.puts.length = 0
    state.fetches.length = 0
    state.wcStatus = 'processing'
    const outcome = await runWithWcAttemptFence(c.fence, () => push('ON_HOLD'))
    assert.equal(state.fetches.length, 1, `${c.name}: precondition — the status was read, so only the pre-write check can explain the result`)
    assert.equal(outcome.kind, c.outcome, c.name)
    if (c.error && outcome.kind === 'error') assert.match(outcome.error, c.error, c.name)
    assert.equal(state.puts.length, c.puts, c.name)
    evaluated++
  }
  assert.equal(evaluated, 4)
})

test('o3d-6ldlj (j): a mapping row can NOT make IMS skip the PUT: processing mapped to CANCELLED / ON_HOLD is still PUT, and a custom slug mapped to the target is needs-operator (no PUT, no success)', async () => {
  let evaluated = 0
  for (const [status, mapped, wcTarget] of [['CANCELLED', 'CANCELLED', 'cancelled'], ['ON_HOLD', 'ON_HOLD', 'on-hold']] as const) {
    state.puts.length = 0
    state.fetches.length = 0
    state.wcStatus = 'processing'
    state.mappings = [{ externalStatus: 'processing', imsStatus: mapped }]
    const outcome = await push(status)
    assert.equal(state.fetches.length, 1, `${status}: precondition — read`)
    assert.deepEqual(outcome, { kind: 'pushed' }, `${status}: WooCommerce really changed`)
    assert.deepEqual(state.puts, [{ path: '/orders/1001', body: { status: wcTarget } }], status)
    evaluated++

    state.puts.length = 0
    state.fetches.length = 0
    state.wcStatus = 'voided-custom'
    state.mappings = [{ externalStatus: 'voided-custom', imsStatus: mapped }]
    const custom = await push(status)
    assert.equal(state.fetches.length, 1)
    assert.equal(custom.kind, 'ineligible', `${status}: custom slug mapped to the target`)
    if (custom.kind === 'ineligible') assert.equal(custom.class, 'needs-operator')
    assert.deepEqual(state.puts, [])
    evaluated++
  }
  assert.equal(evaluated, 4)
})

test('o3d-6ldlj (j2): a REAL-slug already-at-target is still a success with ZERO PUTs, even with a hostile mapping', async () => {
  state.puts.length = 0
  state.wcStatus = 'cancelled'
  state.mappings = [{ externalStatus: 'cancelled', imsStatus: 'PROCESSING' }]
  assert.deepEqual(await push('CANCELLED'), { kind: 'already-at-target' })
  state.wcStatus = 'on-hold'
  state.mappings = [{ externalStatus: 'on-hold', imsStatus: 'PROCESSING' }]
  assert.deepEqual(await push('ON_HOLD'), { kind: 'already-at-target' })
  assert.deepEqual(state.puts, [])
})

test('o3d-6ldlj (k, round 2): a 200 whose echoed status is NOT the requested slug is UNCONFIRMED: nothing recorded as pushed, WARNING logged, never `pushed` — cancel, hold AND the shared completion push', async () => {
  let evaluated = 0
  for (const [status, wcTarget] of [['CANCELLED', 'cancelled'], ['ON_HOLD', 'on-hold'], ['SHIPPED', 'completed']] as const) {
    for (const answer of ['rewrites-to-processing', 'no-status'] as const) {
      state.puts.length = 0
      state.fetches.length = 0
      state.syncLogs.length = 0
      state.activity.length = 0
      state.wcStatus = 'processing'
      state.putAnswer = answer
      const outcome = await push(status)
      assert.equal(state.puts.length, 1, `${status}/${answer}: precondition — the PUT was sent and answered 200`)
      assert.equal(outcome.kind, 'unconfirmed', `${status}/${answer}`)
      if (outcome.kind === 'unconfirmed') {
        assert.equal(outcome.requested, wcTarget)
        assert.match(outcome.error, answer === 'no-status' ? /without a status instead of/ : new RegExp(`answered with status processing instead of ${wcTarget}`))
      }
      assert.deepEqual(state.syncLogs, [], `${status}/${answer}: no SYNCED row (the echo log must not claim a push that did not hold)`)
      assert.equal(state.activity.filter((a) => a.action === 'wc_status_push_unconfirmed' && a.level === 'WARNING').length, 1, `${status}/${answer}`)
      assert.equal(state.activity.filter((a) => a.action === 'wc_status_pushed').length, 0)
      evaluated++
    }
    // The control: the same call answered as asked (also with a wc- prefix) is pushed and recorded.
    for (const answer of ['as-asked', 'prefixed'] as const) {
      state.puts.length = 0
      state.syncLogs.length = 0
      state.putAnswer = answer
      assert.deepEqual(await push(status), { kind: 'pushed' }, `${status}/${answer}`)
      assert.equal(state.syncLogs.length, 1)
      evaluated++
    }
  }
  assert.equal(evaluated, 12)
})

test('o3d-6ldlj (l, round 2): needs-operator carries the SPECIFIC cause, per class, and no other class\'s words', async () => {
  const cases: Array<{ name: string; slug: string; mapping: string | null; status: 'CANCELLED' | 'ON_HOLD'; must: RegExp; mustNot: RegExp[] }> = [
    { name: 'partial-shipped', slug: 'partial-shipped', mapping: null, status: 'CANCELLED', must: /"partial-shipped": part of the order has already shipped/, mustNot: [/withdrawal/i, /Status Mapping/] },
    { name: 'withdrawal submitted', slug: 'pending-wdraw', mapping: 'PROCESSING', status: 'ON_HOLD', must: /"pending-wdraw": the customer has submitted an EU right-of-withdrawal request/, mustNot: [/part of the order/, /Status Mapping/] },
    { name: 'withdrawal approved', slug: 'withdrawn', mapping: 'PROCESSING', status: 'CANCELLED', must: /"withdrawn": an EU right-of-withdrawal request was approved/, mustNot: [/part of the order/, /Status Mapping/] },
    { name: 'custom mapped to CANCELLED', slug: 'voided-custom', mapping: 'CANCELLED', status: 'CANCELLED', must: /custom status "voided-custom", which your Status Mapping reads as CANCELLED/, mustNot: [/part of the order/, /withdrawal/i] },
    { name: 'custom mapped to ON_HOLD', slug: 'awaiting-custom', mapping: 'ON_HOLD', status: 'ON_HOLD', must: /custom status "awaiting-custom", which your Status Mapping reads as ON_HOLD/, mustNot: [/part of the order/, /withdrawal/i] },
  ]
  for (const c of cases) {
    state.puts.length = 0
    state.wcStatus = c.slug
    state.mappings = c.mapping ? [{ externalStatus: c.slug, imsStatus: c.mapping }] : []
    const outcome = await push(c.status)
    assert.equal(outcome.kind, 'ineligible', c.name)
    if (outcome.kind !== 'ineligible') continue
    assert.equal(outcome.class, 'needs-operator', c.name)
    assert.match(String(outcome.detail), c.must, c.name)
    for (const bad of c.mustNot) assert.doesNotMatch(String(outcome.detail), bad, c.name)
    assert.deepEqual(state.puts, [], c.name)
  }
  console.log(`needs-operator causes rendered: ${cases.length}`)
})
