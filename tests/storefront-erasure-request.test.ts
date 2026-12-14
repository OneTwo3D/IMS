import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Anonymise through the storefront erasure request: the call to the o3d-privacy endpoint and the order of the steps.
 * Fakes the settings, the transport and the seams; no network, no database.
 */

const state = {
  settings: new Map<string, string>(),
  fetchCalls: [] as Array<{ url: string; init: RequestInit }>,
  fetchResult: (() => new Response('{}', { status: 200 })) as () => Response,
  shadow: null as { notice: string } | null,
  egressHeld: false,
  logged: [] as Array<Record<string, unknown>>,
  customers: [] as Array<{ id: string; email: string | null; _count: { shoppingLinks: number } }>,
  orderLinks: [] as Array<{ order: { customerId: string } }>,
  pending: null as { id: string; memberIds: string[]; excludedMemberIds: string[] } | null,
  clusterIds: [] as string[],
  asked: [] as string[],
}

mock.module('@/lib/settings-store', {
  namedExports: { getSettingValues: async (keys: string[]) => new Map(keys.map((k) => [k, state.settings.get(k) ?? ''] as const)) },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: { connectorFetch: async (url: string, init: RequestInit) => { state.fetchCalls.push({ url: String(url), init }); return state.fetchResult() } },
})
mock.module('@/lib/connectors/woocommerce/producer-egress', {
  namedExports: { wooEgressHold: () => (state.egressHeld ? { held: true, notice: 'egress held', queuedNotice: '', reason: 'x' } : { held: false }) },
})
mock.module('@/lib/connectors/woocommerce/operator-action-seam', {
  namedExports: { wooErasureRequestShadow: async (id: string) => { state.asked.push(id); return state.shadow } },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (p: Record<string, unknown>) => { state.logged.push(p) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      customerClusterErasure: { findFirst: async () => state.pending },
      customer: { findMany: async (a: { where: { id: { in: string[] } } }) => state.customers.filter((c) => a.where.id.in.includes(c.id)) },
      shoppingOrderLink: { findMany: async () => state.orderLinks },
    },
  },
})
mock.module('@/lib/domain/erasure/cluster-erasure', {
  namedExports: { CLUSTER_CHANGED_ERROR: 'changed', CLUSTER_TOO_LARGE_ERROR: 'too large', currentErasureCluster: async () => ({ ids: state.clusterIds, truncated: false }) },
})

const requestWooErasure = (email: string) => import('@/lib/connectors/woocommerce/erasure-request').then((m) => m.requestWooErasure(email))
const runStorefrontErasureStep = (...a: [string, string[], string | null]) => import('@/lib/domain/erasure/storefront-erasure').then((m) => m.runStorefrontErasureStep(...a))

function reset() {
  state.settings = new Map([['wc_erasure_request_enabled', 'true'], ['wc_url', 'https://shop.example.com'], ['wc_erasure_api_user', 'eraser'], ['wc_erasure_api_password', 'app pass']])
  state.fetchCalls = []
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', replayed: false }, { status: 200 })
  state.shadow = null
  state.egressHeld = false
  state.logged = []
  state.customers = []
  state.orderLinks = []
  state.pending = null
  state.clusterIds = []
  state.asked = []
}

test('requestWooErasure posts the email to the plugin route with Basic auth and maps a completed answer', async () => {
  reset()
  const out = await requestWooErasure('jane@example.com')
  assert.deepEqual(out, { status: 'completed', requestId: 41, replayed: false })
  assert.equal(state.fetchCalls[0]!.url, 'https://shop.example.com/wp-json/o3d-privacy/v1/erasure-requests')
  assert.equal(state.fetchCalls[0]!.init.method, 'POST')
  assert.equal(state.fetchCalls[0]!.init.body, JSON.stringify({ email: 'jane@example.com' }))
  assert.equal((state.fetchCalls[0]!.init.headers as Record<string, string>).Authorization, `Basic ${Buffer.from('eraser:app pass').toString('base64')}`)
})

test('requestWooErasure: missing credentials, held, 202, 403, 404, 500 failed and a transport error each map to a clear non-success', async () => {
  reset()
  state.settings.set('wc_erasure_api_password', '')
  assert.equal((await requestWooErasure('a@b.co')).status, 'not_configured')
  assert.equal(state.fetchCalls.length, 0)

  reset()
  state.egressHeld = true
  assert.deepEqual(await requestWooErasure('a@b.co'), { status: 'held', notice: 'egress held' })
  assert.equal(state.fetchCalls.length, 0, 'nothing is sent while held')

  reset()
  state.fetchResult = () => Response.json({ request_id: 7, status: 'incomplete' }, { status: 202 })
  assert.deepEqual(await requestWooErasure('a@b.co'), { status: 'incomplete', requestId: 7 })

  for (const [code, text] of [[403, /refused the erasure user/], [404, /no erasure endpoint/], [409, /already running/]] as const) {
    reset()
    state.fetchResult = () => Response.json({ code: 'x' }, { status: code })
    const out = await requestWooErasure('a@b.co')
    assert.equal(out.status, 'failed')
    assert.match((out as { error: string }).error, text)
    assert.match((out as { error: string }).error, /Retrying is safe/)
  }

  reset()
  state.fetchResult = () => Response.json({ request_id: 9, status: 'failed', error: 'eraser-failed:x' }, { status: 500 })
  const failed = await requestWooErasure('a@b.co')
  assert.equal(failed.status, 'failed')
  assert.equal((failed as { requestId: number | null }).requestId, 9)
  assert.match((failed as { error: string }).error, /eraser failed/)

  reset()
  state.fetchResult = () => { throw new Error('boom jane@example.com') }
  const thrown = await requestWooErasure('jane@example.com')
  assert.equal(thrown.status, 'failed')
  assert.ok(!JSON.stringify(thrown).includes('jane@example.com'), 'no email in an error')
})

test('step: off setting does nothing', async () => {
  reset()
  state.settings.set('wc_erasure_request_enabled', 'false')
  const r = await runStorefrontErasureStep('c1', ['c1'], 'u1')
  assert.deepEqual(r, { ok: true, mode: 'off', requestIds: [], replayed: 0 })
  assert.equal(state.fetchCalls.length, 0)
  assert.equal(state.logged.length, 0)
})

test('step: a contact with no storefront account or orders is local-only and says so on the audit row', async () => {
  reset()
  state.clusterIds = ['c1']
  state.customers = [{ id: 'c1', email: 'x@y.co', _count: { shoppingLinks: 0 } }]
  const r = await runStorefrontErasureStep('c1', ['c1'], 'u1')
  assert.deepEqual(r, { ok: true, mode: 'local-only', requestIds: [], replayed: 0 })
  assert.equal(state.fetchCalls.length, 0)
  assert.equal((state.logged[0]!.metadata as { outcome: string }).outcome, 'local-only')
})

test('step: a storefront-linked contact is asked, the request id is audited without the email, and success lets IMS erase', async () => {
  reset()
  state.clusterIds = ['c1']
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }]
  const r = await runStorefrontErasureStep('c1', ['c1'], 'u1')
  assert.deepEqual(r, { ok: true, mode: 'storefront', requestIds: [41], replayed: 0 })
  assert.deepEqual(state.asked, ['c1'])
  const row = state.logged[0]!
  assert.equal(row.action, 'gdpr_storefront_erasure_requested')
  assert.deepEqual(row.metadata, { outcome: 'completed', wooRequestId: 41, replayed: false, httpStatus: null })
  assert.ok(!JSON.stringify(state.logged).includes('jane@example.com'))
})

test('step: an order-linked contact (no storefront account) is asked too, and a retry that the shop replays is reported as replayed', async () => {
  reset()
  state.clusterIds = ['c1']
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 0 } }]
  state.orderLinks = [{ order: { customerId: 'c1' } }]
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', replayed: true }, { status: 200 })
  const r = await runStorefrontErasureStep('c1', ['c1'], 'u1')
  assert.deepEqual(r, { ok: true, mode: 'storefront', requestIds: [41], replayed: 1 })
})

test('step: a failed, held or incomplete call refuses (so IMS erases nothing), is audited as a warning, and stops before the next record', async () => {
  for (const make of [
    () => { state.fetchResult = () => Response.json({}, { status: 500 }) },
    () => { state.shadow = { notice: 'held by hold' } },
    () => { state.fetchResult = () => Response.json({ request_id: 5, status: 'incomplete' }, { status: 202 }) },
  ]) {
    reset()
    state.clusterIds = ['c1', 'c2']
    state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
    make()
    const r = await runStorefrontErasureStep('c1', ['c1', 'c2'], 'u1')
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /Nothing (else )?was erased|already erased 0|Nothing was erased in IMS or at the storefront/)
    assert.equal(state.logged.length, 1, 'stopped at the first failure')
    assert.equal(state.logged[0]!.level, 'WARNING')
  }
})

test('step: a changed person (the list the operator saw is not the cluster) is refused before anything is sent', async () => {
  reset()
  state.clusterIds = ['c1', 'c2']
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
  const r = await runStorefrontErasureStep('c1', ['c1'], 'u1')
  assert.deepEqual(r, { ok: false, error: 'changed' })
  assert.equal(state.fetchCalls.length, 0)
})

test('step (resume): an operator-EXCLUDED record never gets a storefront request, even if the browser sends it; the server derives who is asked', async () => {
  reset()
  state.pending = { id: 'req', memberIds: ['c1', 'c2', 'reseller'], excludedMemberIds: ['reseller'] }
  state.clusterIds = ['c1', 'c2']
  state.customers = [
    { id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } },
    { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } },
    { id: 'reseller', email: 'shop@reseller.co', _count: { shoppingLinks: 1 } },
  ]
  const sent = await runStorefrontErasureStep('c1', ['c1', 'c2', 'reseller'], 'u1')
  assert.deepEqual(sent, { ok: false, error: 'changed' })
  assert.equal(state.fetchCalls.length, 0, 'nothing is sent for a browser list that includes the excluded record')
  const ok = await runStorefrontErasureStep('c1', ['c1', 'c2'], 'u1')
  assert.equal(ok.ok, true)
  assert.deepEqual(state.asked, ['c1', 'c2'], 'only the saved members minus the excluded one')
  assert.ok(state.fetchCalls.every((c) => !String(c.init.body).includes('reseller')))
})

test('step (resume): a saved member missing from the browser list is refused (it would be erased locally without a storefront request); one that joined the cluster since is covered', async () => {
  reset()
  state.pending = { id: 'req', memberIds: ['c1', 'c2'], excludedMemberIds: [] }
  state.clusterIds = ['c1', 'c2']
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }, { id: 'c3', email: 'n@w.co', _count: { shoppingLinks: 1 } }]
  assert.deepEqual(await runStorefrontErasureStep('c1', ['c1'], 'u1'), { ok: false, error: 'changed' })
  assert.equal(state.fetchCalls.length, 0)
  state.clusterIds = ['c1', 'c2', 'c3']
  const grown = await runStorefrontErasureStep('c1', ['c1', 'c2', 'c3'], 'u1')
  assert.equal(grown.ok, true)
  assert.deepEqual(state.asked, ['c1', 'c2', 'c3'])
})

test('step: a linked record with no usable email refuses BEFORE any request is sent', async () => {
  reset()
  state.clusterIds = ['c1', 'c2']
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: null, _count: { shoppingLinks: 1 } }]
  const r = await runStorefrontErasureStep('c1', ['c1', 'c2'], 'u1')
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /no usable email/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: a failure after an earlier record completed says the earlier one was erased at the storefront (not "nothing erased")', async () => {
  reset()
  state.clusterIds = ['c1', 'c2']
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
  let n = 0
  state.fetchResult = () => (++n === 1 ? Response.json({ request_id: 1, status: 'completed' }, { status: 200 }) : Response.json({}, { status: 500 }))
  const r = await runStorefrontErasureStep('c1', ['c1', 'c2'], 'u1')
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /already erased 1 earlier record/)
  assert.ok(!/Nothing was erased in IMS or at the storefront/.test((r as { error: string }).error))
})

test('requestWooErasure: a 400 says to erase by hand in WP admin', async () => {
  reset()
  state.fetchResult = () => Response.json({ code: 'o3d_privacy_bad_email' }, { status: 400 })
  const out = await requestWooErasure('a@b.co')
  assert.equal(out.status, 'failed')
  assert.match((out as { error: string }).error, /by hand in WP admin/)
})
