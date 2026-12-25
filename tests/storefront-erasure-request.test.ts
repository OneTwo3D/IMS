import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
  customers: [] as Array<{ id: string; email: string | null; externalCustomerId?: number; _count: { shoppingLinks: number } }>,
  orderLinks: [] as Array<{ order: { customerId: string } }>,
  request: { status: 'PENDING', memberIds: ['c1', 'c2'], excludedMemberIds: [] as string[], memberIdentityKeys: {} as Record<string, unknown> } as { status: string; memberIds: string[]; excludedMemberIds: string[]; memberIdentityKeys?: Record<string, unknown> } | null,
  orders: [] as Array<{ customerId: string | null; customerEmail: string | null; externalCustomerId: number | null }>,
  wooLinks: [] as Array<{ customerId: string; externalCustomerId: string }>,
  clusterIds: [] as string[],
  asked: [] as string[],
  wooReads: [] as string[],
  erasedBefore: 0,
  erasedIds: [] as string[],
  requestReads: 0,
  requestAt: null as null | ((n: number) => { status: string; memberIds: string[]; excludedMemberIds: string[]; memberIdentityKeys?: Record<string, unknown> } | null),
  wooReply: (() => ({ data: { email: 'account@shop.test' } })) as (path: string) => { data: unknown; error?: string },
}

mock.module('@/lib/settings-store', {
  namedExports: { getSettingValues: async (keys: string[]) => new Map(keys.map((k) => [k, state.settings.get(k) ?? ''] as const)) },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: { connectorFetch: async (url: string, init: RequestInit) => { state.fetchCalls.push({ url: String(url), init }); return state.fetchResult() } },
})
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: { wcFetch: async (path: string, params: Record<string, string> = {}) => { const full = Object.keys(params).length > 0 ? `${path}?${new URLSearchParams(params).toString()}` : path; state.wooReads.push(full); return state.wooReply(full) } },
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
      $queryRaw: async (strings: TemplateStringsArray, set: string[], address: string) => {
        const same = (a: string | null) => (a ?? '').trim().toLowerCase() === address.trim().toLowerCase()
        if (strings.join('?').includes('sales_orders')) return state.orders.filter((o) => o.customerId !== null && !set.includes(o.customerId) && same(o.customerEmail) && state.customers.some((c) => c.id === o.customerId)).map((o) => ({ id: o.customerId }))
        return state.customers.filter((c) => !set.includes(c.id) && same(c.email)).map((c) => ({ id: c.id }))
      },
      customerClusterErasure: { findUnique: async () => { state.requestReads += 1; return state.requestAt ? state.requestAt(state.requestReads) : state.request } },
      customer: {
        findMany: async (a: { where: { id: { in?: string[]; notIn?: string[] }; email?: { equals: string }; externalCustomerId?: number } }) => {
          const w = a.where
          if (w.id.notIn) return state.customers.filter((c) => !w.id.notIn!.includes(c.id) && (w.email ? (c.email ?? '').trim().toLowerCase() === w.email.equals.trim().toLowerCase() : true) && (w.externalCustomerId !== undefined ? c.externalCustomerId === w.externalCustomerId : true))
          return state.customers.filter((c) => w.id.in!.includes(c.id))
        },
        findUnique: async (a: { where: { id: string } }) => { const c = state.customers.find((x) => x.id === a.where.id); return c ? { email: c.email, externalCustomerId: c.externalCustomerId ?? null, gdprAnonymisedAt: null, firstName: `First ${c.id}`, lastName: 'Last', company: null } : null },
        count: async (a: { where: { id: { in: string[] } } }) => (state.erasedIds.length > 0 ? a.where.id.in.filter((i) => state.erasedIds.includes(i)).length : state.erasedBefore),
      },
      salesOrder: { findMany: async (a: { where: { customerId?: string | { in?: string[]; notIn?: string[]; not?: null }; customerEmail?: { equals: string }; OR?: Array<{ customerId: null | { notIn: string[] } }>; externalCustomerId?: number } }) => {
        const w = a.where
        if (w.customerEmail) {
          const notIn = (typeof w.customerId === 'object' ? w.customerId.notIn : undefined) ?? []
          return state.orders.filter((o) => o.customerId !== null && !notIn.includes(o.customerId) && (o.customerEmail ?? '').trim().toLowerCase() === w.customerEmail!.equals.trim().toLowerCase()).map((o) => ({ customerId: o.customerId }))
        }
        if (w.externalCustomerId !== undefined && typeof w.customerId === 'object') {
          const notIn = w.customerId.notIn ?? []
          return state.orders.filter((o) => o.externalCustomerId === w.externalCustomerId && o.customerId !== null && !notIn.includes(o.customerId)).map((o) => ({ customerId: o.customerId }))
        }
        const cid = w.customerId
        return state.orders.filter((o) => (typeof cid === 'string' ? o.customerId === cid && o.externalCustomerId !== null : cid!.in!.includes(o.customerId as string)))
      } },
      shoppingCustomerLink: { findMany: async (a: { where: { customerId?: string | { in?: string[]; notIn?: string[] }; externalCustomerId?: string } }) => {
        const w = a.where
        if (w.externalCustomerId !== undefined) return state.wooLinks.filter((l) => l.externalCustomerId === w.externalCustomerId && !((w.customerId as { notIn: string[] }).notIn ?? []).includes(l.customerId)).map((l) => ({ customerId: l.customerId }))
        return state.wooLinks.filter((l) => (typeof w.customerId === 'string' ? l.customerId === w.customerId : w.customerId!.in!.includes(l.customerId)))
      } },
      shoppingOrderLink: { findMany: async () => state.orderLinks },
    },
  },
})

const requestWooErasure = (email: string) => import('@/lib/connectors/woocommerce/erasure-request').then((m) => m.requestWooErasure(email))
async function runStep(ids: string[], erasedSoFar = 0) {
  // no real waiting between the retries of a shop read
  ;(await import('@/lib/domain/erasure/spared-identity')).wooReadRetry.backoffMs = 0
  const m = await import('@/lib/domain/erasure/storefront-erasure')
  const step = m.createStorefrontErasureStep('u1')
  const error = await step.run(ids, 'req1', erasedSoFar)
  return { error, summary: step.summary }
}

function reset() {
  state.settings = new Map([['wc_erasure_request_enabled', 'true'], ['wc_url', 'https://shop.example.com'], ['wc_erasure_api_user', 'eraser'], ['wc_erasure_api_password', 'app pass'], ['wc_erasure_api_password_url', 'https://shop.example.com']])
  state.fetchCalls = []
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', replayed: false }, { status: 200 })
  state.shadow = null
  state.egressHeld = false
  state.logged = []
  state.customers = []
  state.orderLinks = []
  state.orders = []
  state.wooLinks = []
  state.request = { status: 'PENDING', memberIds: ['c1', 'c2', 'reseller'], excludedMemberIds: [] }
  state.clusterIds = []
  state.asked = []
  state.wooReads = []
  state.erasedBefore = 0
  state.erasedIds = []
  state.requestReads = 0
  state.requestAt = null
  state.wooReply = () => ({ data: { email: 'account@shop.test' } })
}

test('requestWooErasure posts the email to the plugin route with Basic auth and maps a completed answer', async () => {
  reset()
  const out = await requestWooErasure('jane@example.com')
  assert.deepEqual(out, { status: 'completed', requestId: 41, replayed: false, retained: [] })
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
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.equal(r.summary.mode, 'off')
  assert.equal(state.fetchCalls.length, 0)
  assert.equal(state.logged.length, 0)
})

test('step: a contact with no storefront account or orders is local-only and says so on the audit row', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'x@y.co', _count: { shoppingLinks: 0 } }]
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.equal(r.summary.mode, 'local-only')
  assert.equal(state.fetchCalls.length, 0)
  assert.equal((state.logged[0]!.metadata as { outcome: string }).outcome, 'local-only')
})

test('step: only the members it is GIVEN are asked (an id not passed is never sent), the request id is audited without the email', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'reseller', email: 'shop@reseller.co', _count: { shoppingLinks: 1 } }]
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.deepEqual(r.summary.requestIds, [41])
  assert.deepEqual(state.asked, ['c1'])
  assert.ok(state.fetchCalls.every((c) => !String(c.init.body).includes('reseller')))
  assert.deepEqual(state.logged[0]!.metadata, { outcome: 'completed', erasureRequestId: 'req1', wooRequestId: 41, replayed: false, httpStatus: null, retainedErasers: [] })
  assert.ok(!JSON.stringify(state.logged).includes('jane@example.com'))
})

test('step: an order-linked contact is asked too, and a replayed request is reported as replayed', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 0 } }]
  state.orderLinks = [{ order: { customerId: 'c1' } }]
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', replayed: true }, { status: 200 })
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.deepEqual([r.summary.mode, r.summary.requestIds, r.summary.replayed], ['storefront', [41], 1])
})

test('step: items the storefront RETAINED are reported and audited, not plain success', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }]
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', erasers: [{ id: 'woocommerce-customer-data', name: 'WooCommerce Customer Data', items_retained: false }, { id: 'woocommerce-order-data', name: 'WooCommerce Order Data', items_retained: true }] }, { status: 200 })
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.deepEqual(r.summary.retained, ['WooCommerce Order Data'])
  assert.deepEqual((state.logged[0]!.metadata as { retainedErasers: string[] }).retainedErasers, ['WooCommerce Order Data'])
})

test('step: a failed, held or incomplete call returns an error (so IMS erases nothing), is audited as a warning, stops before the next record, and never claims the storefront was untouched after a 202 or 500', async () => {
  for (const [make, untouched] of [
    [() => { state.fetchResult = () => Response.json({}, { status: 500 }) }, false],
    [() => { state.shadow = { notice: 'held by hold' } }, true],
    [() => { state.fetchResult = () => Response.json({ request_id: 5, status: 'incomplete' }, { status: 202 }) }, false],
  ] as const) {
    reset()
    state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
    make()
    const r = await runStep(['c1', 'c2'])
    assert.ok(r.error, 'an error text')
    assert.equal(state.logged.length, 1, 'stopped at the first failure')
    assert.equal(state.logged[0]!.level, 'WARNING')
    assert.equal(/Nothing was erased in IMS or at the storefront/.test(r.error!), untouched)
    if (!untouched) assert.match(r.error!, /may already have erased part/)
  }
})

test('step: a linked record with no usable email refuses BEFORE any request is sent', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: null, _count: { shoppingLinks: 1 } }]
  const r = await runStep(['c1', 'c2'])
  assert.match(r.error!, /no usable email/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: the mid-run "lost its email" refusal says records were already erased; a first call does not', async () => {
  for (const erasedSoFar of [1, 0]) {
    reset()
    // the email is there when the members are read first, and gone when it is re-read just before the send
    let reads = 0
    state.customers = [{ id: 'c1', get email() { reads += 1; return reads <= 2 ? 'a@b.co' : null }, _count: { shoppingLinks: 1 } } as never]
    const r = await runStep(['c1'], erasedSoFar)
    assert.match(r.error!, /lost its email/, JSON.stringify(r))
    assert.equal(/already erased/.test(r.error!), erasedSoFar > 0)
    assert.match(r.error!, /stays open/)
  }
})

test('step: a failure after an earlier record completed says the earlier one was erased at the storefront', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
  let n = 0
  state.fetchResult = () => (++n === 1 ? Response.json({ request_id: 1, status: 'completed' }, { status: 200 }) : Response.json({}, { status: 500 }))
  const r = await runStep(['c1', 'c2'])
  assert.match(r.error!, /already erased 1 earlier record/)
})

test('requestWooErasure: a 400 says to erase by hand in WP admin', async () => {
  reset()
  state.fetchResult = () => Response.json({ code: 'o3d_privacy_bad_email' }, { status: 400 })
  const out = await requestWooErasure('a@b.co')
  assert.equal(out.status, 'failed')
  assert.match((out as { error: string }).error, /by hand in WP admin/)
})

test('step: a member spared (excluded) since the list was made is skipped, and a cancelled request stops the step, before any POST', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
  state.request = { status: 'PENDING', memberIds: ['c1', 'c2'], excludedMemberIds: ['c2'] }
  const r = await runStep(['c1', 'c2'])
  assert.equal(r.error, null)
  assert.deepEqual(state.asked, ['c1'], 'the spared member is never asked about')
  assert.ok(state.logged.some((l) => (l.metadata as { outcome: string }).outcome === 'skipped-spared'))
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }]
  state.request = { status: 'CANCELLED', memberIds: ['c1'], excludedMemberIds: [] }
  const cancelled = await runStep(['c1'])
  assert.match(cancelled.error!, /cancelled while the storefront step was running/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: a refusal on a mid-run call does not claim nothing was erased (the cluster erasure adds the already-erased count); the mode and retained note survive a later local-only call', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c9', email: null, _count: { shoppingLinks: 1 } }]
  state.request = { status: 'PENDING', memberIds: ['c1', 'c9'], excludedMemberIds: [] }
  const m = await import('@/lib/domain/erasure/storefront-erasure')
  const step = m.createStorefrontErasureStep('u1')
  state.fetchResult = () => Response.json({ request_id: 41, status: 'completed', erasers: [{ name: 'WooCommerce Order Data', items_retained: true }] }, { status: 200 })
  assert.equal(await step.run(['c1'], 'req1', 0), null)
  const refusal = await step.run(['c9'], 'req1', 1)
  assert.match(refusal!, /no usable email/)
  assert.ok(!/Nothing was erased/.test(refusal!))
  assert.match(refusal!, /stays open and clicking Anonymise again resumes it/)
  state.customers = [{ id: 'c3', email: 'z@z.co', _count: { shoppingLinks: 0 } }]
  assert.equal(await step.run(['c3'], 'req1', 1), null)
  assert.equal(step.summary.mode, 'storefront', 'a later local-only call does not downgrade the mode')
  assert.deepEqual(step.summary.retained, ['WooCommerce Order Data'])
})

test('step: a send failure on a mid-run call says earlier records were already erased and the request resumes', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }]
  state.fetchResult = () => Response.json({}, { status: 500 })
  const r = await runStep(['c1'], 2)
  assert.match(r.error!, /already erased in IMS \(and, where they had a storefront account or orders, at the storefront\)/)
  assert.match(r.error!, /resumes it/)
  assert.ok(!/Nothing was erased/.test(r.error!))
})

test('step: a request COMPLETED by another click is reported as completed, not cancelled, and audited as such; a cancel says a new click starts a NEW request', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }]
  state.request = { status: 'COMPLETE', memberIds: ['c1'], excludedMemberIds: [] }
  const done = await runStep(['c1'])
  assert.match(done.error!, /completed by another click/)
  assert.doesNotMatch(done.error!, /cancelled/)
  assert.ok(state.logged.some((l) => (l.metadata as { outcome: string }).outcome === 'stopped-completed'))
  assert.ok(!state.logged.some((l) => (l.metadata as { outcome: string }).outcome === 'stopped-cancelled'))
  assert.equal(state.fetchCalls.length, 0)
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }]
  state.request = { status: 'CANCELLED', memberIds: ['c1'], excludedMemberIds: [] }
  const cancelled = await runStep(['c1'])
  assert.match(cancelled.error!, /NEW request/)
  assert.doesNotMatch(cancelled.error!, /resumes it/)
})

test('step: a stop-complete after this click sent a request still keeps the storefront summary for the dialog', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@b.co', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'c@d.co', _count: { shoppingLinks: 1 } }]
  state.request = { status: 'PENDING', memberIds: ['c1', 'c2'], excludedMemberIds: [] }
  // another click completes the request while the first storefront request is running
  state.fetchResult = () => { state.request = { status: 'COMPLETE', memberIds: ['c1', 'c2'], excludedMemberIds: [] }; return Response.json({ request_id: 41, status: 'completed', erasers: [{ id: 'woocommerce-order-data', name: 'WooCommerce Order Data', items_retained: true }] }, { status: 200 }) }
  const r = await runStep(['c1', 'c2'])
  assert.match(r.error!, /completed by another click/)
  assert.equal(r.summary.mode, 'storefront')
  assert.deepEqual(r.summary.requestIds, [41])
  assert.deepEqual(r.summary.retained, ['WooCommerce Order Data'])
})

test('step: the "lost its email" refusal reuses the earlier-erasure wording, including storefront erasures this call already made, with no ";" before a capital', async () => {
  for (const [erasedSoFar, sent, wantIms] of [[0, true, false], [1, false, true], [1, true, true], [0, false, false]] as const) {
    reset()
    let reads = 0
    state.customers = [
      { id: 'c1', email: 'a@b.co', _count: { shoppingLinks: sent ? 1 : 0 } },
      { id: 'c2', get email() { reads += 1; return reads <= 2 ? 'c@d.co' : null }, _count: { shoppingLinks: 1 } } as never,
    ]
    state.request = { status: 'PENDING', memberIds: ['c1', 'c2'], excludedMemberIds: [] }
    const r = await runStep(['c1', 'c2'], erasedSoFar)
    assert.match(r.error!, /lost its email/, JSON.stringify(r))
    assert.equal(/stay erased \(in IMS\)/.test(r.error!), wantIms)
    assert.equal(/the storefront already erased 1 earlier record/i.test(r.error!), sent)
    assert.doesNotMatch(r.error!, /;\s+[A-Z]/)
    assert.match(r.error!, /This request stays open/)
  }
})

const spareReq = (spared: string[], keys: Record<string, unknown> = {}) => { state.request = { status: 'PENDING', memberIds: ['c1', 'c2'], excludedMemberIds: spared, memberIdentityKeys: keys } }
const hashOf = (e: string) => createHash('sha256').update(e.trim().toLowerCase(), 'utf8').digest('hex')

test('step: a member whose email equals (ignoring capitals) a SPARED record\'s is refused before anything is sent, with the colliding record on the audit row and no address in the text', async () => {
  reset()
  state.customers = [
    { id: 'c1', email: 'Shared@Example.com', _count: { shoppingLinks: 1 } },
    { id: 'c2', email: 'other@example.com', _count: { shoppingLinks: 1 } },
    { id: 'spared', email: ' shared@example.COM ', _count: { shoppingLinks: 1 } },
  ]
  spareReq(['spared'])
  const r = await runStep(['c2', 'c1'])
  assert.match(r.error ?? '', /exclude .* from this erasure request/)
  assert.match(r.error ?? '', /customer id spared/, 'the colliding record is named by id and name')
  assert.match(r.error ?? '', /First spared Last/)
  assert.match(r.error ?? '', /nothing was erased/)
  assert.doesNotMatch(r.error ?? '', /different (email )?address/i, 'the refusal never offers an address edit as the way through')
  assert.equal(state.fetchCalls.length, 0, 'not even the unrelated member was sent first')
  assert.deepEqual(state.logged.map((l) => [(l.metadata as { outcome: string }).outcome, (l.metadata as { collidesWith?: string }).collidesWith]), [['refused-shared-identity', 'spared']])
  assert.ok(!JSON.stringify([state.logged, r.error]).toLowerCase().includes('shared@example'))
})

test('step: the Woo side counts, not only the spared record\'s IMS email: a spared person whose IMS email was EDITED after sparing (saved hash), whose order billing email, or whose storefront account differs, still blocks the send', async () => {
  // (1) edited after sparing: the request still holds the address it had when it was spared
  reset()
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'edited@elsewhere.test', _count: { shoppingLinks: 0 } }]
  spareReq(['spared'], { 'sparedEmail:spared': hashOf('Shared@Example.com') })
  assert.match((await runStep(['c1'])).error ?? '', /shares an email address/)
  assert.equal(state.fetchCalls.length, 0)
  // (2) the billing email on the spared person's order at the shop
  reset()
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'x@other.test', _count: { shoppingLinks: 0 } }]
  state.orders = [{ customerId: 'spared', customerEmail: ' SHARED@example.com', externalCustomerId: null }]
  spareReq(['spared'])
  assert.match((await runStep(['c1'])).error ?? '', /shares an email address/)
  assert.equal(state.fetchCalls.length, 0)
  // (3) the same storefront customer id (the member's address is unrelated)
  reset()
  state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'b@two.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'c1', externalCustomerId: '77' }, { customerId: 'spared', externalCustomerId: '77' }]
  spareReq(['spared'])
  assert.match((await runStep(['c1'])).error ?? '', /shares an email address \(ignoring capitals\) or a storefront customer/)
  assert.equal(state.fetchCalls.length, 0)
  // (4) a record HELD BACK by the erasure is protected the same way, through its orders
  reset()
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'held', email: 'held@x.test', _count: { shoppingLinks: 0 } }]
  state.orders = [{ customerId: 'held', customerEmail: 'SHARED@example.com', externalCustomerId: 5 }]
  spareReq([])
  const m = await import('@/lib/domain/erasure/storefront-erasure')
  const step = m.createStorefrontErasureStep('u1')
  assert.match((await step.run(['c1'], 'req1', 0, ['held'])) ?? '', /held back/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: a +tag variant of a spared address is not the same storefront address, so it is sent as usual', async () => {
  reset()
  state.customers = [
    { id: 'c1', email: 'shared+tag@example.com', _count: { shoppingLinks: 1 } },
    { id: 'spared', email: 'shared@example.com', _count: { shoppingLinks: 1 } },
  ]
  spareReq(['spared'])
  const r = await runStep(['c1'])
  assert.equal(r.error, null)
  assert.equal(state.fetchCalls.length, 1)
})

test('step: held records saved on the request protect the send on a later click, even though this click recomputed no held ids', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'held', email: 'edited@x.test', _count: { shoppingLinks: 0 } }]
  spareReq([], { 'heldEmail:held': hashOf('SHARED@example.com') })
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /was held back/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: the CURRENT Woo account email of a spared record is read (GET only) and blocks a member with that address; a failed read refuses the send (fail closed)', async () => {
  // the spared record is linked to Woo customer 42, whose account email is now the member's address
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  state.wooReply = () => ({ data: { email: 'Office@Example.com' } })
  spareReq(['spared'])
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /shares an email address/)
  assert.deepEqual(state.wooReads, ['/customers/42'])
  assert.equal(state.fetchCalls.length, 0, 'nothing was written to the shop')
  assert.ok(!JSON.stringify([state.logged, r.error]).toLowerCase().includes('office@example'))
  // a different account email: sent, and the shop was only READ before
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  spareReq(['spared'])
  assert.equal((await runStep(['c1'])).error, null)
  assert.deepEqual(state.wooReads, ['/customers/42', '/customers/42'], 'read for the check and read AGAIN immediately before the send')
  assert.equal(state.fetchCalls.length, 1)
  assert.equal(state.fetchCalls[0]!.init.method, 'POST')
  // the read fails: refused, nothing sent
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  state.wooReply = () => ({ data: null, error: 'WC API error: 500 boom' })
  spareReq(['spared'])
  const failed = await runStep(['c1'])
  assert.match(failed.error ?? '', /could not be read from the shop/)
  assert.equal(state.fetchCalls.length, 0)
  // a customer the shop no longer has (404) holds nothing
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  state.wooReply = () => ({ data: null, error: 'WC API error: 404 woocommerce_rest_invalid_id: Invalid resource ID.' })
  spareReq(['spared'])
  assert.equal((await runStep(['c1'])).error, null)
  // no member to send (local only): the shop is not read at all
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 0 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  spareReq(['spared'])
  assert.equal((await runStep(['c1'])).error, null)
  assert.deepEqual(state.wooReads, [])
})

test('step: a shared-identity refusal on a resume does not say nothing was erased when earlier clicks already erased records', async () => {
  reset()
  state.erasedBefore = 2
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'SHARED@example.com', _count: { shoppingLinks: 1 } }]
  spareReq(['spared'])
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /already erased stay erased/)
  assert.doesNotMatch(r.error ?? '', /nothing was erased/)
})

const spared42 = () => {
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  spareReq(['spared'])
}

test('step: only a 404 with the WooCommerce invalid-id code means the customer is gone; any other 404, a 5xx mentioning 404 or an unreadable 200 refuses the send', async () => {
  for (const reply of [
    () => ({ data: null, error: 'WC API error: 404 rest_no_route: No route was found matching the URL and request method.' }),
    () => ({ data: null, error: 'WC API error: 404 Not Found' }),
    () => ({ data: null, error: 'WC API error: 502 upstream said 404 woocommerce_rest_invalid_id' }),
    () => ({ data: { id: 42 } }),
    () => ({ data: [] }),
    () => ({ data: { email: null } }),
  ]) {
    reset()
    spared42()
    state.wooReply = reply
    const r = await runStep(['c1'])
    assert.match(r.error ?? '', /could not be read|cannot read|cannot identify/)
    assert.equal(state.fetchCalls.length, 0, 'nothing sent')
  }
  // an account with neither an account email nor a billing email cannot be identified: refused, and the text says so (not "the connection")
  reset()
  spared42()
  state.wooReply = () => ({ data: { email: '', billing: { email: '' } } })
  const none = await runStep(['c1'])
  assert.match(none.error ?? '', /cannot identify the storefront account/)
  assert.match(none.error ?? '', /Retrying will not help/)
  assert.doesNotMatch(none.error ?? '', /safe to retry|tried \d times|WooCommerce connection/)
  assert.equal(state.fetchCalls.length, 0)
  // an empty (possibly redacted) account email with a billing email is refused too: the billing address is not proof of whose account it is
  reset()
  spared42()
  state.wooReply = () => ({ data: { email: '', billing: { email: 'account@shop.test' } } })
  const redacted = await runStep(['c1'])
  assert.match(redacted.error ?? '', /cannot identify the storefront account/)
  assert.equal(state.fetchCalls.length, 0)
})

test('step: the read refusal says what is true for each cause (outage retried, definite refusal, unreadable answer)', async () => {
  const cases: Array<[() => { data: unknown; error?: string }, RegExp, RegExp]> = [
    [() => ({ data: null, error: 'WC API error: 503 down' }), /tried 3 times/, /safe to retry/],
    [() => ({ data: null, error: 'WC API error: 403 forbidden' }), /HTTP 403, which a retry will not change/, /API user can read customers/],
    [() => ({ data: { id: 42 } }), /form IMS cannot read/, /retry will not change/],
  ]
  for (const [reply, a, b] of cases) {
    reset()
    spared42()
    state.wooReply = reply
    const r = await runStep(['c1'])
    assert.match(r.error ?? '', a)
    assert.match(r.error ?? '', b)
    if (!/tried 3 times/.test(r.error ?? '')) assert.doesNotMatch(r.error ?? '', /tried 3 times|safe to retry/)
  }
})

test('step: a refusal after this click already sent storefront requests on a RESUMED request reports both the IMS part and the storefront part', async () => {
  reset()
  state.erasedBefore = 1
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'joe@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'other@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '12' }]
  spareReq(['spared'])
  let reads = 0
  state.wooReply = () => (reads++ < 2 ? { data: { email: 'account@shop.test' } } : { data: null, error: 'WC API error: 503 down' })
  const r = await runStep(['c1', 'c2'])
  assert.match(r.error ?? '', /already erased stay erased \(in IMS\)/)
  assert.match(r.error ?? '', /the storefront already erased 1 earlier record of this person during this click/)
  // the failed-request tail says it too
  reset()
  state.erasedBefore = 1
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'joe@example.com', _count: { shoppingLinks: 1 } }]
  let posts = 0
  state.fetchResult = () => (posts++ === 0 ? Response.json({ request_id: 41, status: 'completed', replayed: false }, { status: 200 }) : Response.json({ code: 'x' }, { status: 500 }))
  const failed = await runStep(['c1', 'c2'])
  assert.match(failed.error ?? '', /already erased in IMS \(and, where they had a storefront account or orders, at the storefront\), and this click made the storefront erase 1 more record that IMS has not erased yet/)
})

test('step: the account email is read for EVERY storefront customer id of the spared record, including ids only its orders carry', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  state.orders = [{ customerId: 'spared', customerEmail: 'old@x.test', externalCustomerId: 43 }]
  spareReq(['spared'])
  state.wooReply = (path) => ({ data: { email: path.endsWith('/43') ? 'OFFICE@example.com' : 'other@shop.test' } })
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /customer id spared/)
  assert.ok(state.wooReads.includes('/customers/43'))
  assert.equal(state.fetchCalls.length, 0)
})

test('step: the shop is read again before EACH send (no stale answer across sends)', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'b@two.test', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 0 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '42' }]
  spareReq(['spared'])
  state.wooReply = () => ({ data: { email: 'account@shop.test' } })
  assert.equal((await runStep(['c1', 'c2'])).error, null)
  assert.equal(state.wooReads.length, 3, 'one pre-check read and one fresh read per send')
})

test('step: the "earlier clicks erased records" wording counts the whole request, not only the records of the extra round', async () => {
  reset()
  state.erasedIds = ['m0']
  state.request = { status: 'PENDING', memberIds: ['m0', 'c1'], excludedMemberIds: ['spared'], memberIdentityKeys: {} }
  state.customers = [{ id: 'c1', email: 'shared@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'SHARED@example.com', _count: { shoppingLinks: 1 } }]
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /already erased stay erased/)
  assert.doesNotMatch(r.error ?? '', /nothing was erased/)
})

test('step: a transient shop read failure (429) is retried and the send proceeds; the refusal after exhausted retries says what the storefront already erased', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'other@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '12' }]
  spareReq(['spared'])
  let n = 0
  state.wooReply = () => (n++ < 2 ? { data: null, error: 'WC API error: 429 slow down' } : { data: { email: 'account@shop.test' } })
  assert.equal((await runStep(['c1'])).error, null)
  assert.ok(state.wooReads.length >= 3)
  // a shop that stays down: refused; the wording must not claim IMS erased records the storefront alone erased
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'joe@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'other@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'spared', externalCustomerId: '12' }]
  spareReq(['spared'])
  let reads = 0
  state.wooReply = () => (reads++ < 2 ? { data: { email: 'account@shop.test' } } : { data: null, error: 'WC API error: 503 down' })
  const down = await runStep(['c1', 'c2'])
  assert.match(down.error ?? '', /tried 3 times/)
  assert.match(down.error ?? '', /the storefront already erased 1 earlier record of this person during this click \(IMS mirrors it/)
  assert.doesNotMatch(down.error ?? '', /already erased stay erased \(in IMS\)/)
})

test('step: a replayed request is not counted as erased by this click, and a second call of the same click counts only its own requests', async () => {
  reset()
  state.erasedBefore = 1
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'joe@example.com', _count: { shoppingLinks: 1 } }]
  let posts = 0
  state.fetchResult = () => (posts++ === 0 ? Response.json({ request_id: 41, status: 'completed', replayed: true }, { status: 200 }) : Response.json({ code: 'x' }, { status: 500 }))
  const failed = await runStep(['c1', 'c2'])
  assert.doesNotMatch(failed.error ?? '', /made the storefront erase/, 'a replay was erased by an earlier click')
  // two calls on one step (plan members, then the extra round): the first call's request does not show up in the second call's refusal
  reset()
  state.customers = [{ id: 'c1', email: 'jane@example.com', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'joe@example.com', _count: { shoppingLinks: 1 } }]
  const m = await import('@/lib/domain/erasure/storefront-erasure')
  const step = m.createStorefrontErasureStep('u1')
  assert.equal(await step.run(['c1'], 'req1', 0), null)
  state.erasedBefore = 1
  state.fetchResult = () => Response.json({ code: 'x' }, { status: 500 })
  const second = await step.run(['c2'], 'req1', 1)
  assert.doesNotMatch(second ?? '', /made the storefront erase|already erased 1 earlier/)
})

test('step: too many storefront accounts for one pass is refused with its own text (retry will not help), not as an outage', async () => {
  reset()
  state.customers = [{ id: 'c1', email: 'office@example.com', _count: { shoppingLinks: 1 } }, { id: 'spared', email: 'old@x.test', _count: { shoppingLinks: 1 } }]
  state.wooLinks = Array.from({ length: 3 }, (_, i) => ({ customerId: 'spared', externalCustomerId: String(40 + i) }))
  spareReq(['spared'])
  const { wooReadRetry } = await import('@/lib/domain/erasure/spared-identity')
  const original = { ...wooReadRetry }
  let clock = 0
  wooReadRetry.now = () => clock
  state.wooReply = () => { clock += 20_000; return { data: { email: `a${clock}@shop.test` } } }
  try {
    const r = await runStep(['c1'])
    assert.match(r.error ?? '', /more storefront accounts than IMS can read in the time allowed/)
    assert.match(r.error ?? '', /Retrying gives the same answer/)
    assert.doesNotMatch(r.error ?? '', /safe to retry|tried \d+ times/)
    assert.equal(state.fetchCalls.length, 0)
  } finally {
    Object.assign(wooReadRetry, original)
  }
})

const sentEmails = () => state.fetchCalls.map((c) => (JSON.parse(String(c.init.body)) as { email: string }).email)
/** The shop's account reads (`/customers/<id>`). Order emails are never looked up at the shop. */
function shop(account: Record<string, string | null> = {}) {
  state.wooReply = (path) => {
    const one = /^\/customers\/(\d+)$/.exec(path)
    if (one) return { data: { email: account[one[1]!] ?? 'account@shop.test' } }
    return { data: null, error: `WC API error: 404 unexpected ${path}` }
  }
}
const stepFor = async () => (await import('@/lib/domain/erasure/storefront-erasure')).createStorefrontErasureStep('u1')

test('addresses: the current email and order emails that FOLD to it are sent once each; any other order email is NOT sent and NOT looked up at the shop, and is counted', async () => {
  reset()
  shop()
  state.customers = [{ id: 'c1', email: 'j.doe@gmail.com', _count: { shoppingLinks: 1 } }]
  state.orders = [
    { customerId: 'c1', customerEmail: ' J.Doe@gmail.com ', externalCustomerId: null },
    { customerId: 'c1', customerEmail: 'jdoe+shop@gmail.com', externalCustomerId: null },
    { customerId: 'c1', customerEmail: 'billing@elsewhere.test', externalCustomerId: null },
    { customerId: 'c1', customerEmail: 'billing@elsewhere.test', externalCustomerId: null },
    { customerId: 'c1', customerEmail: null, externalCustomerId: null },
    { customerId: 'c1', customerEmail: 'not an address', externalCustomerId: null },
  ]
  const step = await stepFor()
  assert.equal(await step.run(['c1'], 'req1', 0), null)
  assert.deepEqual(sentEmails().sort(), ['j.doe@gmail.com', 'jdoe+shop@gmail.com'])
  assert.equal(step.summary.skippedAddresses, 2, 'the billing address and the text that is not an address')
  assert.equal(step.verdictFor('c1'), 'addresses-skipped', 'not everything was sent: never a plain "erased"')
  assert.deepEqual(state.wooReads, [], 'no shop read for an order email')
  assert.ok(state.logged.some((l) => (l.metadata as { outcome: string }).outcome === 'skipped-unproven-address'))
  assert.ok(!JSON.stringify(state.logged).includes('elsewhere') && !JSON.stringify(state.logged).includes('gmail'), 'no address on the audit rows')
})

test('every address that would be SENT is refused when a live customer outside the erasure (email, order email) carries it; nothing is sent; a guest order with the own address does not refuse', async () => {
  for (const via of ['email', 'order'] as const) {
    reset()
    shop()
    state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }, { id: 'other', email: via === 'email' ? 'New+Shop@Example.com' : 'unrelated@example.com', _count: { shoppingLinks: 0 } }]
    // the order address folds to the record's own email, so it WOULD be sent
    state.orders = [{ customerId: 'c1', customerEmail: 'new+shop@example.com', externalCustomerId: null }, ...(via === 'order' ? [{ customerId: 'other', customerEmail: ' NEW+SHOP@example.com', externalCustomerId: null }] : [])]
    const r = await runStep(['c1'])
    assert.match(r.error ?? '', /customer id other/)
    assert.doesNotMatch(r.error ?? '', /example\.com/i, 'no address in the text')
    assert.equal(state.fetchCalls.length, 0)
    assert.equal((state.logged[0]!.metadata as { outcome: string }).outcome, 'refused-other-customer')
  }
  // the CURRENT email of the record is checked the same way
  reset()
  shop()
  state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }, { id: 'other', email: 'NEW@example.com', _count: { shoppingLinks: 0 } }]
  assert.match((await runStep(['c1'])).error ?? '', /customer id other/)
  assert.equal(state.fetchCalls.length, 0)
  // a guest order (linked to no customer) carrying the record's own email, or a folded form of it, is theirs: nothing refuses and the addresses are sent
  reset()
  shop()
  state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }]
  state.orders = [{ customerId: null, customerEmail: 'NEW@example.com', externalCustomerId: null }, { customerId: null, customerEmail: 'new+guest@example.com', externalCustomerId: null }, { customerId: 'c1', customerEmail: 'new+guest@example.com', externalCustomerId: null }]
  assert.equal((await runStep(['c1'])).error, null)
  assert.deepEqual(sentEmails().sort(), ['new+guest@example.com', 'new@example.com'])
})

test('CRIT: a storefront customer id carried only by an ORDER is never this record\'s own; the account email behind it is not read or sent', async () => {
  reset()
  shop({ '7': 'victim@shop.test' })
  state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 0 } }, { id: 'victim', email: 'v@two.test', _count: { shoppingLinks: 1 } }]
  state.orderLinks = [{ order: { customerId: 'c1' } }]
  state.wooLinks = [{ customerId: 'victim', externalCustomerId: '7' }]
  state.orders = [{ customerId: 'c1', customerEmail: 'a@one.test', externalCustomerId: 7 }]
  assert.equal((await runStep(['c1'])).error, null)
  assert.deepEqual(sentEmails(), ['a@one.test'], 'only the record\'s own email')
  assert.ok(!state.wooReads.includes('/customers/7'), 'the account behind an order-carried id is not even read')
})

test('own storefront customer (its own link) is read and its account email sent; the id is refused when a live record outside the erasure also carries it; a blank account email refuses', async () => {
  reset()
  shop({ '7': 'Account@Shop.test' })
  state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'c1', externalCustomerId: '7' }]
  assert.equal((await runStep(['c1'])).error, null)
  assert.deepEqual(sentEmails().sort(), ['Account@Shop.test', 'new@example.com'])

  for (const carrier of ['order', 'customer-row'] as const) {
    reset()
    shop({ '7': 'Account@Shop.test' })
    state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }, { id: 'other', email: 'o@two.test', externalCustomerId: carrier === 'customer-row' ? 7 : undefined, _count: { shoppingLinks: 0 } }]
    state.wooLinks = [{ customerId: 'c1', externalCustomerId: '7' }]
    state.orders = carrier === 'order' ? [{ customerId: 'other', customerEmail: null, externalCustomerId: 7 }] : []
    const r = await runStep(['c1'])
    assert.match(r.error ?? '', /customer id other/)
    assert.equal(state.fetchCalls.length, 0)
  }

  reset()
  shop({ '7': '' })
  state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }]
  state.wooLinks = [{ customerId: 'c1', externalCustomerId: '7' }]
  assert.match((await runStep(['c1'])).error ?? '', /cannot identify the storefront account/)
  assert.equal(state.fetchCalls.length, 0)
})

test('partial failure: a record whose second address fails (also when the first was REPLAYED) is reported as possibly partly erased, is not counted as erased, and gets no verdict', async () => {
  for (const replayed of [false, true]) {
    reset()
    shop()
    state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 1 } }, { id: 'c2', email: 'b@two.test', _count: { shoppingLinks: 1 } }]
    state.orders = [{ customerId: 'c2', customerEmail: 'B+old@two.test', externalCustomerId: null }]
    let n = 0
    state.fetchResult = () => { n += 1; return n <= 2 ? Response.json({ request_id: 40 + n, status: 'completed', replayed: replayed && n === 2 }, { status: 200 }) : Response.json({}, { status: 500 }) }
    const step = await stepFor()
    const error = await step.run(['c1', 'c2'], 'req1', 0)
    assert.match(error ?? '', /may already be partly erased at the storefront \(1 of its 2 addresses/)
    assert.equal(step.verdictFor('c1'), 'propagated')
    assert.equal(step.verdictFor('c2'), undefined)
    if (!replayed) assert.match(error ?? '', /already erased 1 earlier record of this person/)
  }
  reset()
  shop()
  state.customers = [{ id: 'c2', email: 'b@two.test', _count: { shoppingLinks: 1 } }]
  state.orders = [{ customerId: 'c2', customerEmail: 'b+old@two.test', externalCustomerId: null }]
  let n = 0
  state.fetchResult = () => { n += 1; return n === 1 ? Response.json({ request_id: 41, status: 'completed', replayed: false }, { status: 200 }) : Response.json({ request_id: 42, status: 'incomplete' }, { status: 202 }) }
  const only = await runStep(['c2'])
  assert.match(only.error ?? '', /may already have erased part/)
  assert.doesNotMatch(only.error ?? '', /Nothing was erased/)
})

test('an address that collides with a record held back AFTER the first check is refused by the per-send re-check, nothing sent', async () => {
  reset()
  shop()
  state.customers = [{ id: 'c1', email: 'new@example.com', _count: { shoppingLinks: 1 } }, { id: 'held', email: 'elsewhere@example.net', _count: { shoppingLinks: 0 } }]
  state.orders = [{ customerId: 'c1', customerEmail: 'new+old@example.com', externalCustomerId: null }]
  const { emailHash } = await import('@/lib/domain/erasure/spared-identity')
  const base = { status: 'PENDING', memberIds: ['c1'], excludedMemberIds: [] as string[], memberIdentityKeys: {} as Record<string, unknown> }
  state.request = base
  // reads: 1 start, 2 live check, 3 latest keys: the record is held (its email hash saved) only from the third read on
  state.requestAt = (n) => (n >= 3 ? { ...base, memberIdentityKeys: { 'heldEmail:held': emailHash('new+old@example.com')! } } : base)
  const r = await runStep(['c1'])
  assert.match(r.error ?? '', /customer id held/)
  assert.equal(state.fetchCalls.length, 0)
})

test('storefront customers that only an ORDER or the customer row carry (not its own link) are not sent, are counted, and the record is addresses-skipped; the shop is not asked about them', async () => {
  for (const carrier of ['order', 'customer-row'] as const) {
    reset()
    shop({ '5': 'own@shop.test' })
    state.customers = [{ id: 'c1', email: 'a@one.test', externalCustomerId: carrier === 'customer-row' ? 88 : undefined, _count: { shoppingLinks: 1 } }]
    state.wooLinks = [{ customerId: 'c1', externalCustomerId: '5' }]
    state.orders = [{ customerId: 'c1', customerEmail: 'a@one.test', externalCustomerId: carrier === 'order' ? 77 : 5 }]
    const step = await stepFor()
    assert.equal(await step.run(['c1'], 'req1', 0), null)
    assert.deepEqual(sentEmails().sort(), ['a@one.test', 'own@shop.test'])
    assert.equal(step.summary.skippedAccounts, 1)
    assert.equal(step.verdictFor('c1'), 'addresses-skipped')
    assert.deepEqual([...new Set(state.wooReads)], ['/customers/5'], 'only the own account is read')
    assert.ok(state.logged.some((l) => (l.metadata as { skippedAccounts?: number }).skippedAccounts === 1))
  }
})

test('an order email that is not shaped like an address is counted as skipped (it cannot leave a plain "erased" verdict)', async () => {
  reset()
  shop()
  state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 1 } }]
  state.orders = [{ customerId: 'c1', customerEmail: 'not an address', externalCustomerId: null }]
  const step = await stepFor()
  assert.equal(await step.run(['c1'], 'req1', 0), null)
  assert.equal(step.summary.skippedAddresses, 1)
  assert.equal(step.verdictFor('c1'), 'addresses-skipped')
})

test('verdicts: two requests completed -> propagated, second one kept items -> propagated-items-kept; the same with an order email left out -> addresses-skipped; both a left-out address and kept items -> addresses-skipped-items-kept; one address failing -> none', async () => {
  const run = async (results: Array<() => Response>, orders: string[]) => {
    reset()
    shop()
    state.customers = [{ id: 'c1', email: 'a@one.test', _count: { shoppingLinks: 1 } }]
    state.orders = orders.map((customerEmail) => ({ customerId: 'c1', customerEmail, externalCustomerId: null }))
    let i = 0
    state.fetchResult = () => results[Math.min(i++, results.length - 1)]!()
    const step = await stepFor()
    const error = await step.run(['c1'], 'req1', 0)
    return { error, verdict: step.verdictFor('c1'), sent: sentEmails().length }
  }
  const ok = () => Response.json({ request_id: 41, status: 'completed' }, { status: 200 })
  const kept = () => Response.json({ request_id: 42, status: 'completed', erasers: [{ name: 'WooCommerce Order Data', items_retained: true }] }, { status: 200 })
  const two = ['a+old@one.test']
  assert.deepEqual(await run([ok, ok], two), { error: null, verdict: 'propagated', sent: 2 })
  assert.deepEqual(await run([ok, kept], two), { error: null, verdict: 'propagated-items-kept', sent: 2 })
  assert.deepEqual(await run([ok, kept], [...two, 'billing@elsewhere.test']), { error: null, verdict: 'addresses-skipped-items-kept', sent: 2 }, 'a left-out address AND kept items: both are recorded, neither hides the other')
  const failed = await run([ok, () => Response.json({}, { status: 500 })], two)
  assert.ok(failed.error)
  assert.equal(failed.verdict, undefined)
})

test('password binding: a stored password with no binding, or bound to another storefront, is refused with a clear message and nothing is sent', async () => {
  reset()
  state.settings.delete('wc_erasure_api_password_url')
  const unbound = await requestWooErasure('a@b.co')
  assert.equal(unbound.status, 'not_configured')
  assert.match((unbound as { error: string }).error, /not tied to a storefront|enter the application password again/i)
  assert.equal(state.fetchCalls.length, 0)

  reset()
  state.settings.set('wc_erasure_api_password_url', 'https://other-shop.example.org')
  const other = await requestWooErasure('a@b.co')
  assert.equal(other.status, 'not_configured')
  assert.match((other as { error: string }).error, /different storefront/i)
  assert.equal(state.fetchCalls.length, 0)
  assert.ok(!JSON.stringify(other).includes('app pass'))

  reset()
  state.settings.set('wc_erasure_api_password_url', 'HTTPS://Shop.Example.com/')
  assert.equal((await requestWooErasure('a@b.co')).status, 'completed', 'the same storefront written differently is the same storefront')
})

test('password binding: scheme and host compare ignoring case, but a different PATH case is a different storefront', async () => {
  reset()
  state.settings.set('wc_url', 'https://shop.example.com/Store')
  state.settings.set('wc_erasure_api_password_url', 'HTTPS://Shop.Example.com/Store/')
  assert.equal((await requestWooErasure('a@b.co')).status, 'completed', 'only scheme, host and a trailing slash differ')

  reset()
  state.settings.set('wc_url', 'https://shop.example.com/Store')
  state.settings.set('wc_erasure_api_password_url', 'https://shop.example.com/store')
  const other = await requestWooErasure('a@b.co')
  assert.equal(other.status, 'not_configured')
  assert.match((other as { error: string }).error, /different storefront/i)
  assert.equal(state.fetchCalls.length, 0)
})
