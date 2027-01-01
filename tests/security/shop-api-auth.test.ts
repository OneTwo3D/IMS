import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { mock } from 'node:test'
import { pathToFileURL } from 'node:url'
import { format } from 'node:util'

/**
 * THE DOOR OF THE SHOP API (lib/domain/cart/http): the switch, the version header, the service credential, the request limit, the body and the
 * one error shape. The database is an in-memory fake with the shape the code asks for; the credential table itself is in
 * tests/db/shop-api-clients.test.ts.
 */

type FakeClient = { id: string; name: string; tokenHash: string; revokedAt: Date | null; lastSeenAt: Date | null }

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const TOKEN = `o3dshop_${'a'.repeat(64)}`
const OTHER_TOKEN = `o3dshop_${'b'.repeat(64)}`
const REVOKED_TOKEN = `o3dshop_${'c'.repeat(64)}`
const UNKNOWN_TOKEN = `o3dshop_${'d'.repeat(64)}`
const GUEST_TOKEN = 'e'.repeat(64)

const state = {
  switch: 'true' as string | null,
  clients: [] as FakeClient[],
  carts: [] as Array<Record<string, unknown>>,
  dbCalls: [] as string[],
  lastSeenFails: null as Error | null,
}

function called<T>(name: string, result: T): T {
  state.dbCalls.push(name)
  return result
}

const fakeDb = {
  shopApiClient: {
    findUnique: async ({ where, select }: { where: { tokenHash: string }; select: Record<string, true> }) => {
      const found = state.clients.find((c) => c.tokenHash === where.tokenHash)
      return called('client.find', found ? Object.fromEntries(Object.keys(select).map((key) => [key, found[key as keyof FakeClient]])) : null)
    },
    updateMany: async ({ where, data }: { where: { id: string; OR: [{ lastSeenAt: null }, { lastSeenAt: { lte: Date } }] }; data: { lastSeenAt: Date } }) => {
      called('client.seen', null)
      if (state.lastSeenFails) throw state.lastSeenFails
      const due = where.OR[1].lastSeenAt.lte
      const hit = state.clients.filter((c) => c.id === where.id && (c.lastSeenAt === null || c.lastSeenAt <= due))
      for (const c of hit) c.lastSeenAt = data.lastSeenAt
      return { count: hit.length }
    },
  },
  cart: { findUnique: async ({ where }: { where: { id: string } }) => called('cart.find', state.carts.find((c) => c.id === where.id) ?? null) },
  organisation: { findFirst: async () => called('organisation', { baseCurrency: 'GBP' }) },
  currency: { findMany: async () => called('currencies', [{ code: 'USD' }, { code: 'GBP' }, { code: 'EUR' }]) },
  activityLog: { create: async () => {} },
  $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
}

mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValue: async (key: string) => (key === 'cart_engine_enabled' ? state.switch : null) } })

const modules = async () => ({
  route: await import('@/lib/domain/cart/http/shop-route'),
  auth: await import('@/lib/domain/cart/http/service-auth'),
  service: await import('@/lib/domain/cart/basket/service'),
  limits: await import('@/lib/security/rate-limit'),
  memory: await import('@/lib/security/rate-limit-memory'),
})

const lines: string[] = []
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  mock.method(console, level, (...args: unknown[]) => void lines.push(format(...args)))
}

test.beforeEach(async () => {
  const { limits, memory } = await modules()
  state.switch = 'true'
  state.clients = [
    { id: 'client-1', name: 'Webshop', tokenHash: sha(TOKEN), revokedAt: null, lastSeenAt: null },
    { id: 'client-2', name: 'Second', tokenHash: sha(OTHER_TOKEN), revokedAt: null, lastSeenAt: null },
    { id: 'client-3', name: 'Old', tokenHash: sha(REVOKED_TOKEN), revokedAt: new Date('2026-01-01'), lastSeenAt: null },
  ]
  state.carts = []
  state.dbCalls = []
  state.lastSeenFails = null
  lines.length = 0
  delete process.env.RATE_LIMIT_BACKEND
  limits.resetRateLimitBackendForTests()
  await memory.memoryRateLimitBackend.clear('shop-api:client-1')
  await memory.memoryRateLimitBackend.clear('shop-api:client-2')
})

type Init = { token?: string | null; authorization?: string; version?: string | null; headers?: Record<string, string>; method?: string; body?: string }

function request({ token = TOKEN, authorization, version = '1', headers = {}, method, body }: Init = {}): Request {
  const bearer = authorization ?? (token === null ? null : `Bearer ${token}`)
  return new Request('https://ims.example.test/api/shop/v1/probe', {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(bearer === null ? {} : { authorization: bearer }), ...(version === null ? {} : { 'x-api-version': version }), ...headers },
    body,
  })
}

const noParams = { params: Promise.resolve({}) }
type ErrorBody = { error: { code: string; message: string; details?: unknown } }
const errorOf = async (res: Response) => ((await res.json()) as ErrorBody).error

async function okHandler() {
  const { route } = await modules()
  return route.shopRoute({}, async (_req, ctx) => ({ client: ctx }))
}
async function bodyHandler(options: { allowEmptyBody?: boolean; bodyTimeoutMs?: number } = {}) {
  const { route } = await modules()
  return route.shopRoute<{ id?: string }, unknown>({ parse: (body, params) => ({ body, params }), ...options }, async (_req, _ctx, _params, input) => input)
}

test('every route answers 404 while cart_engine_enabled is off, with a valid credential, with a bad one and with none', async () => {
  const { discoverApiRouteFiles, apiRoutePathFromFile } = await import('../../scripts/list-api-routes.ts')
  const files = (await discoverApiRouteFiles()).filter((file) => apiRoutePathFromFile(file).startsWith('/api/shop/v1/'))
  assert.ok(files.length >= 1, 'the walk must find the shop routes')
  let calls = 0
  for (const file of files) {
    const handlers = (await import(pathToFileURL(file).href)) as Record<string, (req: Request, route: unknown) => Promise<Response>>
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      if (!handlers[method]) continue
      for (const off of ['false', null, 'TRUE', '1']) {
        state.switch = off
        for (const init of [{}, { token: UNKNOWN_TOKEN }, { token: null }, { version: '9' }, { version: null }]) {
          const res = await handlers[method]!(request({ ...init, method }), { params: Promise.resolve({ id: 'x' }) })
          assert.equal(res.status, 404, `${method} ${file} ${off}`)
          // The provider's notification answers one word, whatever happened.
          const notification = apiRoutePathFromFile(file) === '/api/shop/v1/payments/dummy/notify'
          assert.equal(await res.text(), notification ? 'done' : '{"error":{"code":"not_found","message":"Not found."}}')
          assert.equal(res.headers.get('cache-control'), 'no-store')
          calls += 1
        }
      }
    }
  }
  assert.ok(calls >= 20)
  assert.deepEqual(state.dbCalls, [], 'no lookup while the switch is off')
})

test('a missing, unknown or revoked credential is 401', async () => {
  let reached = 0
  const { route } = await modules()
  const handler = route.shopRoute({}, async () => ({ reached: ++reached }))
  for (const token of [null, UNKNOWN_TOKEN, REVOKED_TOKEN]) {
    const res = await handler(request({ token }), noParams)
    assert.equal(res.status, 401, String(token))
    assert.equal((await errorOf(res)).code, 'unauthorized')
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  assert.equal(reached, 0)
})

test('an ill-formed Authorization header is 401 without a database lookup', async () => {
  const handler = await okHandler()
  for (const authorization of ['', TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${'a'.repeat(72)}`, `Bearer ${TOKEN.toUpperCase()}`, `Bearer ${TOKEN}, Bearer ${TOKEN}`]) {
    assert.equal((await handler(request({ authorization }), noParams)).status, 401, authorization)
  }
  assert.deepEqual(state.dbCalls, [])
})

test('a valid credential reaches the handler with its client, looked up by the hash', async () => {
  const handler = await okHandler()
  const res = await handler(request(), noParams)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { client: { clientId: 'client-1', name: 'Webshop' } })
  assert.ok(state.clients[0]!.lastSeenAt)
})

test('lastSeenAt is updated at most once a minute, and only for an accepted credential', async () => {
  const { auth } = await modules()
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, seconds))
  await auth.authenticateShopClient(`Bearer ${TOKEN}`, at(0))
  assert.deepEqual(state.clients[0]!.lastSeenAt, at(0))
  state.dbCalls = []
  await auth.authenticateShopClient(`Bearer ${TOKEN}`, at(59))
  assert.deepEqual(state.clients[0]!.lastSeenAt, at(0))
  assert.deepEqual(state.dbCalls, ['client.find'], 'no write statement while none is due')
  await auth.authenticateShopClient(`Bearer ${TOKEN}`, at(60))
  assert.deepEqual(state.clients[0]!.lastSeenAt, at(60))
  assert.equal(await auth.authenticateShopClient(`Bearer ${REVOKED_TOKEN}`, at(0)), null)
  assert.equal(state.clients[2]!.lastSeenAt, null)
})

test('a lastSeenAt write that fails does not refuse the request and logs no token', async () => {
  state.lastSeenFails = new Error(`cannot write for ${TOKEN}`)
  const res = await (await okHandler())(request(), noParams)
  assert.equal(res.status, 200)
  assert.equal(lines.length, 1)
  assert.ok(!lines[0]!.includes('o3dshop_'), lines[0])
})

test('a missing or wrong X-Api-Version is 426, before the credential is looked at', async () => {
  const handler = await okHandler()
  for (const version of [null, '2', '0', '1.0', '']) {
    const res = await handler(request({ version, token: UNKNOWN_TOKEN }), noParams)
    assert.equal(res.status, 426, String(version))
    assert.equal((await errorOf(res)).code, 'unsupported_version')
  }
  assert.deepEqual(state.dbCalls, [])
})

test('each credential has 1200 requests a minute, then 429 with Retry-After, before the body is read', async () => {
  const { route } = await modules()
  assert.equal(route.SHOP_RATE_LIMIT_PER_MINUTE, 1200)
  const handler = await bodyHandler()
  for (let i = 0; i < 1200; i++) assert.equal((await handler(request({ body: '{}' }), noParams)).status, 200)
  const refused = request({ body: 'not json' })
  const res = await handler(refused, noParams)
  assert.equal(res.status, 429)
  assert.equal((await errorOf(res)).code, 'rate_limited')
  assert.ok(Number(res.headers.get('retry-after')) >= 1 && Number(res.headers.get('retry-after')) <= 60)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(refused.bodyUsed, false)
  assert.equal((await handler(request({ token: OTHER_TOKEN, body: '{}' }), noParams)).status, 200, 'another credential has its own count')
})

test('requests go through while the limiter backend is down', async () => {
  const { limits } = await modules()
  process.env.RATE_LIMIT_BACKEND = 'redis'
  const url = process.env.REDIS_URL
  delete process.env.REDIS_URL
  limits.resetRateLimitBackendForTests()
  try {
    assert.equal((await (await okHandler())(request(), noParams)).status, 200)
  } finally {
    delete process.env.RATE_LIMIT_BACKEND
    if (url !== undefined) process.env.REDIS_URL = url
    limits.resetRateLimitBackendForTests()
  }
})

test('a body over the limit or not a JSON object is 400', async () => {
  const { route } = await modules()
  assert.equal(route.SHOP_MAX_BODY_BYTES, 128 * 1024)
  const handler = await bodyHandler()
  const sized = (bytes: number) => `{"a":"${'x'.repeat(bytes - 8)}"}`
  assert.equal((await handler(request({ body: sized(128 * 1024) }), noParams)).status, 200)
  const cases: Array<[Init, string]> = [
    [{ body: sized(128 * 1024 + 1) }, 'too_long'],
    [{ body: '{}', headers: { 'content-length': '999999' } }, 'too_long'],
    [{ body: '{}', headers: { 'content-length': 'many' } }, 'format'],
    [{ body: '{"a":' }, 'format'],
    [{ body: '[1]' }, 'format'],
    [{ body: '"text"' }, 'format'],
    [{ body: 'null' }, 'format'],
    [{ body: '' }, 'format'],
    [{ method: 'POST' }, 'format'],
  ]
  for (const [init, why] of cases) {
    const res = await handler(request(init), noParams)
    assert.equal(res.status, 400, JSON.stringify(init).slice(0, 80))
    assert.deepEqual(await errorOf(res), { code: 'invalid', message: 'The request body is not accepted.', details: { faults: [{ field: 'body', why }] } })
  }
})

test('a body that cannot be read is 400', async () => {
  const handler = await bodyHandler()
  const broken = new Request('https://ims.example.test/api/shop/v1/probe', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-api-version': '1' },
    body: new ReadableStream({ pull: (controller) => controller.error(new Error('socket text')) }),
    duplex: 'half',
  } as RequestInit)
  const res = await handler(broken, noParams)
  assert.equal(res.status, 400)
  assert.equal((await errorOf(res)).code, 'invalid')
  assert.ok(!lines.join('\n').includes('socket text'))
})

test('a body that stalls is given up after the time limit, as 400', async () => {
  const { route } = await modules()
  assert.equal(route.SHOP_BODY_TIMEOUT_MS, 10_000)
  const handler = await bodyHandler({ bodyTimeoutMs: 20 })
  const stalling = new Request('https://ims.example.test/api/shop/v1/probe', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-api-version': '1' },
    body: new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{')) }),
    duplex: 'half',
  } as RequestInit)
  // Our own limit: without it the handler would wait for ever and the test would only be cancelled.
  let guard: NodeJS.Timeout | undefined
  const res = await Promise.race([handler(stalling, noParams), new Promise<null>((resolve) => { guard = setTimeout(() => resolve(null), 2000) })])
  clearTimeout(guard)
  assert.ok(res, 'the read must be given up')
  assert.equal(res.status, 400)
  assert.deepEqual(await errorOf(res), { code: 'invalid', message: 'The request body is not accepted.', details: { faults: [{ field: 'body', why: 'format' }] } })
})

test('a body that is not valid UTF-8 is 400, not changed', async () => {
  const handler = await bodyHandler()
  const bytes = Buffer.concat([Buffer.from('{"name":"a'), Buffer.from([0xff]), Buffer.from('b"}')])
  const res = await handler(new Request('https://ims.example.test/api/shop/v1/probe', {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'x-api-version': '1' }, body: bytes,
  }), noParams)
  assert.equal(res.status, 400)
  assert.deepEqual((await errorOf(res)).details, { faults: [{ field: 'body', why: 'format' }] })
})

test('an accepted body reaches parse with the params; an empty one only where the route says so', async () => {
  const handler = await bodyHandler()
  const res = await handler(request({ body: '{"quantity":2}' }), { params: Promise.resolve({ id: 'cart-9' }) })
  assert.deepEqual(await res.json(), { body: { quantity: 2 }, params: { id: 'cart-9' } })
  const lenient = await bodyHandler({ allowEmptyBody: true })
  assert.deepEqual(await (await lenient(request({ body: '' }), noParams)).json(), { body: {}, params: {} })
  assert.equal((await lenient(request({ body: '[]' }), noParams)).status, 400)
})

test('nothing of the body is read without a parser or without a credential', async () => {
  const unread = request({ body: '{}' })
  assert.equal((await (await okHandler())(unread, noParams)).status, 200)
  assert.equal(unread.bodyUsed, false)
  const refused = request({ body: '{}', token: UNKNOWN_TOKEN })
  assert.equal((await (await bodyHandler())(refused, noParams)).status, 401)
  assert.equal(refused.bodyUsed, false)
})

test('an unexpected error is 500 with a fixed message; the thrown text is in neither the body nor the log line', async () => {
  const { route } = await modules()
  const secret = `secret detail of ${TOKEN}`
  const fail = () => { throw new TypeError(secret) }
  for (const handler of [route.shopRoute({}, async () => fail()), route.shopRoute({ parse: fail }, async () => ({}))]) {
    lines.length = 0
    const res = await handler(request({ body: '{}' }), noParams)
    assert.equal(res.status, 500)
    assert.equal(await res.text(), '{"error":{"code":"server_error","message":"Something went wrong on the server."}}')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(lines, ['[shop-api] unhandled error TypeError'])
  }
})

test('a ShopApiError is answered with its status, code, message and typed details', async () => {
  const { route } = await modules()
  const thrown = (error: Error) => route.shopRoute({}, async () => { throw error })(request(), noParams)
  const res = await thrown(new route.ShopApiError(503, 'not_configured', 'Payments are not set up.', { setting: 'cart_payment_provider' }))
  assert.equal(res.status, 503)
  assert.deepEqual(await errorOf(res), { code: 'not_configured', message: 'Payments are not set up.', details: { setting: 'cart_payment_provider' } })
  assert.equal(res.headers.get('cache-control'), 'no-store')
})

test('the scheme is taken in any case and the token stays strict; a 401 says which scheme is asked for', async () => {
  const handler = await okHandler()
  for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
    assert.equal((await handler(request({ authorization: `${scheme} ${TOKEN}` }), noParams)).status, 200, scheme)
  }
  state.dbCalls = []
  const upper = await handler(request({ authorization: `BEARER ${TOKEN.toUpperCase()}` }), noParams)
  assert.equal(upper.status, 401)
  assert.equal(upper.headers.get('www-authenticate'), 'Bearer')
  assert.deepEqual(state.dbCalls, [])
  assert.equal((await handler(request({ token: null }), noParams)).headers.get('www-authenticate'), 'Bearer')
  assert.equal((await handler(request({ token: UNKNOWN_TOKEN }), noParams)).headers.get('www-authenticate'), 'Bearer')
  assert.equal((await handler(request(), noParams)).headers.get('www-authenticate'), null)
})

test('a refusal is built from its code alone', async () => {
  const { route } = await modules()
  for (const [code, status] of Object.entries(route.SHOP_ERROR_STATUS)) {
    const error = route.refusal(code as keyof typeof route.SHOP_ERROR_STATUS, 'Why.')
    assert.ok(error instanceof route.ShopApiError)
    assert.deepEqual([error.status, error.code, error.message], [status, code, 'Why.'])
  }
})

test('a status without a body cannot be asked for', async () => {
  const { route } = await modules()
  // Checked by the type checker alone: these lines are never run.
  const refused = () => [
    // @ts-expect-error 204 has no body; a handler returns undefined for it
    route.shopReply(204, {}),
    // @ts-expect-error 304 has no body
    route.shopReply(304, {}),
  ]
  assert.equal(typeof refused, 'function')
})

test('every code of the API has one status', async () => {
  const { route } = await modules()
  assert.deepEqual(route.SHOP_ERROR_STATUS, {
    invalid: 400, unauthorized: 401, not_found: 404, conflict: 409, checkout_in_progress: 409, basket_changed: 409, total_changed: 409, incomplete: 409,
    out_of_stock: 409, payment_under_review: 409, stale: 409, expired: 409, already_paid: 409, not_paid: 409, order_gone: 409, cross_border_not_supported: 422, gift_card_unavailable: 422,
    store_credit_not_supported: 422, no_exchange_rate: 422, contact_missing: 422, address_incomplete: 422, kit_not_usable: 422, payment_not_configured: 503,
    provider_unreachable: 503, failed: 503, unsupported_version: 426, rate_limited: 429, server_error: 500, not_configured: 503,
  })
})

test('undefined is 204, shopReply sets the status, and anything else is 200, none of them stored', async () => {
  const { route } = await modules()
  const answer = async (result: unknown) => {
    const res = await route.shopRoute({}, async () => result)(request(), noParams)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return [res.status, await res.text()]
  }
  assert.deepEqual(await answer(undefined), [204, ''])
  assert.deepEqual(await answer(route.shopReply(201, { id: 'a' })), [201, '{"id":"a"}'])
  assert.deepEqual(await answer({ status: 'ACTIVE', body: 'kept' }), [200, '{"status":"ACTIVE","body":"kept"}'])
  assert.deepEqual(await answer({ status: 201, body: {} }), [200, '{"status":201,"body":{}}'])
})

test('the owner of a basket comes from exactly one well-formed header', async () => {
  const { route } = await modules()
  const owner = (headers: Record<string, string>) => route.cartOwnerFrom(request({ headers }))
  assert.deepEqual(owner({ 'x-cart-token': GUEST_TOKEN }), { kind: 'guest', token: GUEST_TOKEN })
  assert.deepEqual(owner({ 'x-cart-customer': 'cmcustomer_01-A' }), { kind: 'customer', customerId: 'cmcustomer_01-A' })
  for (const headers of [
    {},
    { 'x-cart-token': GUEST_TOKEN, 'x-cart-customer': 'c1' },
    { 'x-cart-token': GUEST_TOKEN, 'x-cart-customer': '' },
    { 'x-cart-token': '', 'x-cart-customer': 'c1' },
    { 'x-cart-token': '' },
    { 'x-cart-token': GUEST_TOKEN.slice(1) },
    { 'x-cart-token': `${GUEST_TOKEN}0` },
    { 'x-cart-token': 'E'.repeat(64) },
    { 'x-cart-token': `${GUEST_TOKEN}, ${GUEST_TOKEN}` },
    { 'x-cart-customer': '' },
    { 'x-cart-customer': 'c1, c2' },
    { 'x-cart-customer': 'c'.repeat(201) },
  ] as Record<string, string>[]) {
    assert.equal(owner(headers), null, JSON.stringify(headers))
  }
})

test('a failure of the basket service becomes its answer', async () => {
  const { route } = await modules()
  assert.equal(route.cartValue({ ok: true, value: 7 }), 7)
  const faults = [{ field: 'lines.0.quantity', why: 'out_of_range' as const }]
  const cases = [
    [{ ok: false, code: 'not_found', message: 'No such basket.' }, 404, { code: 'not_found', message: 'No such basket.' }],
    [{ ok: false, code: 'conflict', message: 'Changed.', currentVersion: 4 }, 409, { code: 'conflict', message: 'Changed.', details: { currentVersion: 4 } }],
    [{ ok: false, code: 'checkout_in_progress', message: 'Paying.', details: { status: 'PAID' } }, 409, { code: 'checkout_in_progress', message: 'Paying.', details: { status: 'PAID' } }],
    [{ ok: false, code: 'invalid', message: 'Refused.', details: faults }, 400, { code: 'invalid', message: 'Refused.', details: { faults } }],
  ] as const
  for (const [failure, status, error] of cases) {
    const res = await route.shopRoute({}, async () => route.cartValue(failure as never))(request(), noParams)
    assert.equal(res.status, status)
    assert.deepEqual(await errorOf(res), error)
  }
})

test('a guest basket asked for with a wrong token, with no token or by customerId is 404, byte-equal to a basket that does not exist', async () => {
  const { route, service } = await modules()
  state.carts = [{
    id: 'cart-guest', customerId: null, guestTokenHash: sha(GUEST_TOKEN), channel: 'web', currency: 'GBP', customerType: 'private', vatNumber: null,
    eori: null, contactName: 'Private Person', contactEmail: null, contactPhone: null, shipTo: null, billTo: null, codes: [], shippingOptionId: null,
    status: 'ACTIVE', version: 1, expiresAt: new Date(Date.now() + 86_400_000), lines: [],
  }]
  const handler = route.shopRoute<{ id: string }, undefined>({}, async (req, _ctx, params) => {
    const owner = route.cartOwnerFrom(req)
    if (!owner) throw route.noSuchBasket()
    return route.cartValue(await service.getCart(params.id, owner))
  })
  const ask = async (id: string, headers: Record<string, string>) => {
    const res = await handler(request({ headers }), { params: Promise.resolve({ id }) })
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()).toString('hex'), headers: [...res.headers] }
  }
  assert.equal((await ask('cart-guest', { 'x-cart-token': GUEST_TOKEN })).status, 200, 'the fixture is a basket its owner can read')
  const missing = await ask('cart-nowhere', { 'x-cart-token': GUEST_TOKEN })
  assert.equal(missing.status, 404)
  for (const headers of [{ 'x-cart-token': 'f'.repeat(64) }, {}, { 'x-cart-token': 'short' }, { 'x-cart-customer': 'cust-1' }] as Record<string, string>[]) {
    assert.deepEqual(await ask('cart-guest', headers), missing, JSON.stringify(headers))
  }
  assert.deepEqual(await ask('cart-nowhere', {}), missing)
})

test('GET /api/shop/v1/meta says the version, the enabled currencies and how long stock is held', async () => {
  const { GET } = await import('../../app/api/shop/v1/meta/route.ts')
  const res = await GET(request(), noParams)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { apiVersion: 1, currencies: ['GBP', 'EUR', 'USD'], holdMinutes: 15 })
  assert.equal((await GET(request({ token: null }), noParams)).status, 401)
})

test('the bearer token appears in no log line and no response', async () => {
  const { route } = await modules()
  const seen: string[] = []
  const boom = route.shopRoute({}, async (req) => { throw new Error(req.headers.get('authorization')!) })
  state.lastSeenFails = new Error(TOKEN)
  for (const [handler, init] of [
    [await okHandler(), {}],
    [await okHandler(), { token: UNKNOWN_TOKEN }],
    [await okHandler(), { token: REVOKED_TOKEN }],
    [await okHandler(), { version: '7' }],
    [await bodyHandler(), { body: TOKEN }],
    [boom, {}],
  ] as const) {
    const res = await handler(request(init), noParams)
    seen.push(await res.text(), JSON.stringify([...res.headers]))
  }
  assert.ok(lines.length > 0, 'something was logged, so the absence below says something')
  assert.ok(!`${seen.join('\n')}\n${lines.join('\n')}`.includes('o3dshop_'))
})
