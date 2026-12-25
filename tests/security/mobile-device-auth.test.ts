import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// ---------------------------------------------------------------------------
// The scanner's device principal and the mobileRoute wrapper (lib/mobile/*).
//
// The database is an in-memory fake with the same shape the code selects; the DB-backed behaviour of pairing and PIN
// sign-in is in tests/db/mobile-pairing.test.ts.
// ---------------------------------------------------------------------------

type FakeUser = { id: string; email: string; name: string; role: string; active: boolean; sessionVersion: number; supplierId: string | null; forceLogoutAt: Date | null }
type FakeDevice = {
  id: string; name: string; tokenHash: string; userId: string; revokedAt: Date | null; createdAt: Date; pairedSessionVersion: number | null; lastSeenAt: Date | null
  operatorUserId: string | null; operatorSessionVersion: number | null; operatorSeenAt: Date | null; requirePin: boolean
}

const state = {
  switchOn: true,
  users: new Map<string, FakeUser>(),
  devices: [] as FakeDevice[],
  activity: [] as Array<{ userId: string | null; action: string }>,
  written: [] as Array<Record<string, unknown>>,
  cookieSession: null as unknown,
}

mock.module('@/lib/auth', { namedExports: { auth: async () => state.cookieSession } })
mock.module('@/lib/settings-store', {
  namedExports: { getSettingValue: async (key: string) => (key === 'mobile_api_enabled' ? (state.switchOn ? 'true' : 'false') : null) },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      mobileDevice: {
        findUnique: async ({ where }: { where: { tokenHash: string } }) => {
          const device = state.devices.find((d) => d.tokenHash === where.tokenHash)
          if (!device) return null
          return {
            ...device,
            user: state.users.get(device.userId),
            operator: device.operatorUserId ? state.users.get(device.operatorUserId) ?? null : null,
          }
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<FakeDevice> }) => {
          const device = state.devices.find((d) => d.id === where.id)!
          Object.assign(device, data)
          return device
        },
      },
      activityLog: {
        create: async ({ data }: { data: { userId: string | null; action: string } }) => {
          state.activity.push({ userId: data.userId, action: data.action })
          state.written.push(data)
        },
      },
    },
  },
})

const TOKEN_A = 'tokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const TOKEN_B = 'tokenBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

async function modules() {
  const deviceAuth = await import('@/lib/mobile/device-auth')
  const route = await import('@/lib/mobile/route')
  const server = await import('@/lib/auth/server')
  const principal = await import('@/lib/mobile/principal')
  const activity = await import('@/lib/activity-log')
  return { deviceAuth, route, server, principal, activity }
}

function user(id: string, role: string, extra: Partial<FakeUser> = {}): FakeUser {
  return { id, email: `${id}@example.test`, name: `User ${id}`, role, active: true, sessionVersion: 1, supplierId: null, forceLogoutAt: null, ...extra }
}

function device(id: string, token: string, userId: string, extra: Partial<FakeDevice> = {}): FakeDevice {
  return {
    id, name: `Scanner ${id}`, tokenHash: '', userId, revokedAt: null, createdAt: new Date(Date.now() - 3600_000), pairedSessionVersion: 1, lastSeenAt: null,
    operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null, requirePin: true, ...extra,
    // filled in by seed()
    ...{ _token: token } as object,
  }
}

async function seed() {
  const { deviceAuth } = await modules()
  state.switchOn = true
  state.cookieSession = null
  state.activity = []
  state.written = []
  state.users = new Map([
    ['admin1', user('admin1', 'ADMIN')],
    ['admin2', user('admin2', 'ADMIN')],
  ])
  state.devices = [
    device('dev1', TOKEN_A, 'admin1'),
    device('dev2', TOKEN_B, 'admin2'),
  ]
  for (const d of state.devices) d.tokenHash = deviceAuth.hashMobileSecret((d as unknown as { _token: string })._token)
}

function request(token: string | null, headers: Record<string, string> = { 'x-api-version': '1' }, method = 'GET', body?: string): Request {
  return new Request('https://ims.example.test/api/mobile/v1/probe', {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
  })
}

const noParams = { params: Promise.resolve({}) }

test.beforeEach(seed)

test('answers 404 while mobile_api_enabled is off, even with a valid token', async () => {
  const { route } = await modules()
  state.switchOn = false
  const handler = route.mobileRoute({}, async () => ({ ok: true }))
  const res = await handler(request(TOKEN_A), noParams)
  assert.equal(res.status, 404)
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'not_found')
})

test('401 without a token, with an unknown token, with a revoked device, and with an inactive user', async () => {
  const { route } = await modules()
  const handler = route.mobileRoute({}, async () => ({ ok: true }))

  assert.equal((await handler(request(null), noParams)).status, 401)
  assert.equal((await handler(request('unknownunknownunknownunknownunknown'), noParams)).status, 401)

  state.devices[0].revokedAt = new Date()
  const revoked = await handler(request(TOKEN_A), noParams)
  assert.equal(revoked.status, 401)
  assert.equal(((await revoked.json()) as { error: { code: string } }).error.code, 'unauthorized')

  state.users.get('admin2')!.active = false
  assert.equal((await handler(request(TOKEN_B), noParams)).status, 401)
})

test('426 unsupported_version when X-Api-Version is missing or not 1', async () => {
  const { route } = await modules()
  const handler = route.mobileRoute({}, async () => ({ ok: true }))
  for (const headers of [{}, { 'x-api-version': '2' }, { 'x-api-version': 'abc' }] as Array<Record<string, string>>) {
    const res = await handler(request(TOKEN_A, headers), noParams)
    assert.equal(res.status, 426)
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'unsupported_version')
  }
})

test('acts as WAREHOUSE before PIN sign-in', async () => {
  const { route, server } = await modules()
  const seen: { id?: string; role?: string; purchasing?: string } = {}
  const handler = route.mobileRoute({}, async () => {
    const session = await server.requirePermission('stock_control.transfer')
    seen.id = session.user.id
    seen.role = session.user.role
    await server.requirePermission('purchasing.create')
    return { reached: true }
  })
  const res = await handler(request(TOKEN_A), noParams)
  assert.equal(seen.id, 'admin1')
  assert.equal(seen.role, 'WAREHOUSE')
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'forbidden')
})

test('acts as the operator\'s role after PIN sign-in', async () => {
  const { route, server } = await modules()
  Object.assign(state.devices[0], { operatorUserId: 'admin1', operatorSessionVersion: 1, operatorSeenAt: new Date() })
  const handler = route.mobileRoute({ operator: true }, async () => {
    const session = await server.requirePermission('purchasing.create')
    return { role: session.user.role }
  })
  const res = await handler(request(TOKEN_A), noParams)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { role: 'ADMIN' })
})

test('operator session ends after 30 minutes idle and when the operator\'s sessionVersion changes', async () => {
  const { deviceAuth, route } = await modules()
  const seenAt = new Date('2026-12-21T10:00:00Z')
  Object.assign(state.devices[0], { operatorUserId: 'admin1', operatorSessionVersion: 1, operatorSeenAt: seenAt })

  const inside = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, new Date(seenAt.getTime() + deviceAuth.OPERATOR_IDLE_MS))
  assert.ok(inside?.operator, 'exactly 30 minutes idle is still inside the window')

  state.devices[0].operatorSeenAt = seenAt
  const outside = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, new Date(seenAt.getTime() + deviceAuth.OPERATOR_IDLE_MS + 1000))
  assert.equal(outside?.operator, null)
  assert.equal(outside?.session.user.role, 'WAREHOUSE')

  state.devices[0].operatorSeenAt = new Date()
  state.users.get('admin1')!.sessionVersion = 2
  const bumped = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`)
  assert.equal(bumped, null, 'the paired user\'s own version moved on, so the whole device is refused')

  state.users.get('admin1')!.sessionVersion = 1
  Object.assign(state.devices[0], { operatorSessionVersion: 5, operatorSeenAt: new Date() }) // the stored operator version no longer matches
  const needsOperator = route.mobileRoute({ operator: true }, async () => ({ ok: true }))
  const res = await needsOperator(request(TOKEN_A), noParams)
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'pin_required')
})

test('a request inside the idle window moves operatorSeenAt forward', async () => {
  const { deviceAuth } = await modules()
  const seenAt = new Date('2026-12-21T10:00:00Z')
  Object.assign(state.devices[0], { operatorUserId: 'admin1', operatorSessionVersion: 1, operatorSeenAt: seenAt })
  const later = new Date(seenAt.getTime() + 10 * 60_000)
  const ctx = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, later)
  assert.equal(state.devices[0].operatorSeenAt?.getTime(), later.getTime())
  assert.equal(ctx?.operator?.expiresAt, new Date(later.getTime() + deviceAuth.OPERATOR_IDLE_MS).toISOString())
})

test('lastSeenAt is written at most once a minute', async () => {
  const { deviceAuth } = await modules()
  const t0 = new Date('2026-12-21T10:00:00Z')
  await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, t0)
  await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, new Date(t0.getTime() + 30_000))
  assert.equal(state.devices[0].lastSeenAt?.getTime(), t0.getTime())
  await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, new Date(t0.getTime() + 61_000))
  assert.equal(state.devices[0].lastSeenAt?.getTime(), t0.getTime() + 61_000)
})

test('requireFreshAuth refuses a device session, so step-up actions cannot be reached from a scanner', async () => {
  const { route, server } = await modules()
  const handler = route.mobileRoute({}, async () => {
    await server.requireFreshAuth()
    return { reached: true }
  })
  const res = await handler(request(TOKEN_A), noParams)
  assert.equal(res.status, 403)
  const fresh = route.mobileRoute({}, async () => { await server.requireFreshAdmin(); return {} })
  assert.equal((await fresh(request(TOKEN_A), noParams)).status, 403)
})

test('the principal does not leak between concurrent handlers or out of a handler', async () => {
  const { route, server, principal } = await modules()
  const handler = route.mobileRoute({}, async (_req, ctx) => {
    const before = (await server.requireAuth()).user.id
    await new Promise((resolve) => setTimeout(resolve, ctx.deviceId === 'dev1' ? 20 : 5))
    const after = (await server.getSession())?.user.id
    return { before, after }
  })
  const [a, b] = await Promise.all([handler(request(TOKEN_A), noParams), handler(request(TOKEN_B), noParams)])
  assert.deepEqual(await a.json(), { before: 'admin1', after: 'admin1' })
  assert.deepEqual(await b.json(), { before: 'admin2', after: 'admin2' })
  assert.equal(principal.currentMobileSession(), null)
})

test('a cookie session is untouched outside a handler and requireApiAuth stays cookie-only', async () => {
  const { route, server } = await modules()
  state.cookieSession = { user: { id: 'cookie-user', email: 'c@example.test', name: 'C', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } }
  assert.equal((await server.getSession())?.user.id, 'cookie-user')
  const handler = route.mobileRoute({}, async () => {
    const api = await server.requireApiAuth()
    return { viaCookie: 'user' in api ? api.user.id : 'denied' }
  })
  const res = await handler(request(TOKEN_A), noParams)
  assert.deepEqual(await res.json(), { viaCookie: 'cookie-user' })
})

test('logActivity inside a handler records the device\'s user id', async () => {
  const { route, activity } = await modules()
  const handler = route.mobileRoute({}, async () => {
    await activity.logActivity({ entityType: 'SYSTEM', action: 'probe', tag: 'system', description: 'probe' })
    return {}
  })
  await handler(request(TOKEN_B), noParams)
  assert.deepEqual(state.activity, [{ userId: 'admin2', action: 'probe' }])
})

test('an unexpected error answers 500 server_error without the error text', async () => {
  const { route } = await modules()
  const log = mock.method(console, 'error', () => {})
  try {
    const handler = route.mobileRoute({}, async () => { throw new Error('secret connection string postgres://u:p@h/db') })
    const res = await handler(request(TOKEN_A), noParams)
    assert.equal(res.status, 500)
    const text = await res.text()
    assert.equal(text.includes('postgres'), false)
    assert.equal(JSON.parse(text).error.code, 'server_error')
    assert.equal(log.mock.calls.some((call) => call.arguments.some((arg) => String(arg).includes('postgres'))), false, 'the error text is not logged either')
  } finally {
    log.mock.restore()
  }
})

test('handler results: undefined is 204, a Response passes through, MobileApiError keeps its status and code', async () => {
  const { route } = await modules()
  assert.equal((await route.mobileRoute({}, async () => undefined)(request(TOKEN_A), noParams)).status, 204)
  assert.equal((await route.mobileRoute({}, async () => new Response('x', { status: 201 }))(request(TOKEN_A), noParams)).status, 201)
  const res = await route.mobileRoute({}, async () => { throw new route.MobileApiError(409, 'conflict', 'nope') })(request(TOKEN_A), noParams)
  assert.equal(res.status, 409)
  assert.deepEqual(await res.json(), { error: { code: 'conflict', message: 'nope' } })
  assert.equal(res.headers.get('cache-control'), 'no-store')
})

test('a paired user whose sessionVersion moved on since pairing, or who was force-logged-out after pairing, is refused', async () => {
  const { deviceAuth } = await modules()
  assert.ok(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`))

  state.users.get('admin1')!.sessionVersion = 2 // password / role / email / active change
  assert.equal(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`), null)

  state.users.get('admin2')!.forceLogoutAt = new Date(Date.now() - 7200_000) // before pairing: irrelevant
  assert.ok(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_B}`))
  state.users.get('admin2')!.forceLogoutAt = new Date() // after pairing
  assert.equal(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_B}`), null)
})

test('a device with no recorded pairing version, or whose paired user is now a SUPPLIER, is refused', async () => {
  const { deviceAuth } = await modules()
  state.devices[0].pairedSessionVersion = null
  assert.equal(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`), null)
  state.users.get('admin2')!.role = 'SUPPLIER'
  assert.equal(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_B}`), null)
})

test('the device role is the lesser of WAREHOUSE and the paired user\'s current role', async () => {
  const { deviceAuth } = await modules()
  const roleFor = async (role: string) => {
    state.users.get('admin1')!.role = role
    return (await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`))?.session.user.role
  }
  assert.equal(await roleFor('ADMIN'), 'WAREHOUSE')
  assert.equal(await roleFor('MANAGER'), 'WAREHOUSE')
  assert.equal(await roleFor('WAREHOUSE'), 'WAREHOUSE')
  assert.equal(await roleFor('READONLY'), 'READONLY')
  assert.equal(await roleFor('FINANCE'), 'READONLY')
})

test('an operator session ends when the operator was force-logged-out after last use', async () => {
  const { deviceAuth } = await modules()
  const seenAt = new Date(Date.now() - 60_000)
  // admin2 signed in on admin1's device (the stored operator may differ from the pairer if the data says so)
  Object.assign(state.devices[0], { operatorUserId: 'admin2', operatorSessionVersion: 1, operatorSeenAt: seenAt })
  state.users.get('admin2')!.forceLogoutAt = new Date(seenAt.getTime() - 1000)
  assert.ok((await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`))?.operator, 'a force logout before the last use does not end it')
  state.devices[0].operatorSeenAt = seenAt
  state.users.get('admin2')!.forceLogoutAt = new Date(seenAt.getTime() + 1000)
  const ctx = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`)
  assert.ok(ctx, 'the device itself is still valid')
  assert.equal(ctx.operator, null)
})

/** A route that needs an operator session and the scrap permission. */
async function scrapRoute() {
  const { route, server } = await modules()
  return route.mobileRoute({ operator: true }, async (_req, ctx) => {
    const session = await server.requirePermission('stock_control.adjust')
    return { id: session.user.id, role: session.user.role, deviceId: ctx.deviceId, requirePin: ctx.requirePin, operator: ctx.operator }
  })
}

test('PIN off: an operator route runs without an operator session, as the paired user on that device; back on is pin_required at once', async () => {
  const handler = await scrapRoute()
  assert.equal((await handler(request(TOKEN_A), noParams)).status, 403, 'on by default')

  state.devices[0].requirePin = false
  const off = await handler(request(TOKEN_A), noParams)
  assert.equal(off.status, 200)
  assert.deepEqual(await off.json(), { id: 'admin1', role: 'WAREHOUSE', deviceId: 'dev1', requirePin: false, operator: null })
  assert.equal((await handler(request(TOKEN_B), noParams)).status, 403, 'the switch is per device')

  state.devices[0].requirePin = true
  const on = await handler(request(TOKEN_A), noParams)
  assert.equal(on.status, 403)
  assert.equal(((await on.json()) as { error: { code: string } }).error.code, 'pin_required')
})

test('PIN off: a leftover operator session is ignored and its idle clock is not moved', async () => {
  const { deviceAuth } = await modules()
  const seenAt = new Date(Date.now() - 60_000)
  Object.assign(state.devices[0], { requirePin: false, operatorUserId: 'admin2', operatorSessionVersion: 1, operatorSeenAt: seenAt })
  const ctx = await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`)
  assert.equal(ctx?.operator, null)
  assert.equal(ctx?.session.user.id, 'admin1')
  assert.equal(ctx?.session.user.role, 'WAREHOUSE', 'not the operator\'s ADMIN')
  assert.equal(state.devices[0].operatorSeenAt, seenAt)
})

test('PIN off: the role cap follows the paired user\'s current role, and deactivation, force logout and a version bump still refuse', async () => {
  const handler = await scrapRoute()
  state.devices[0].requirePin = false
  const paired = state.users.get('admin1')!

  for (const role of ['READONLY', 'FINANCE']) {
    paired.role = role
    const res = await handler(request(TOKEN_A), noParams)
    assert.equal(res.status, 403, role)
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'forbidden')
  }
  paired.role = 'SUPPLIER'
  assert.equal((await handler(request(TOKEN_A), noParams)).status, 401)

  paired.role = 'ADMIN'
  paired.active = false
  assert.equal((await handler(request(TOKEN_A), noParams)).status, 401)
  paired.active = true
  paired.forceLogoutAt = new Date()
  assert.equal((await handler(request(TOKEN_A), noParams)).status, 401)
  paired.forceLogoutAt = null
  paired.sessionVersion = 2
  assert.equal((await handler(request(TOKEN_A), noParams)).status, 401)
})

const DAY = 24 * 3600_000

test('a pairing expires after more than 30 days unused and more than 365 days paired, to the millisecond', async () => {
  const { deviceAuth } = await modules()
  const now = new Date('2026-12-23T12:00:00Z')
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const state_ = (createdAt: Date, lastSeenAt: Date | null) => deviceAuth.pairingAgeState({ createdAt, lastSeenAt }, now)
  assert.equal(state_(ago(100 * DAY), ago(30 * DAY)), 'active')
  assert.equal(state_(ago(100 * DAY), ago(30 * DAY + 1)), 'unused')
  // Never used: counted from the pairing.
  assert.equal(state_(ago(30 * DAY), null), 'active')
  assert.equal(state_(ago(30 * DAY + 1), null), 'unused')
  assert.equal(state_(ago(365 * DAY), ago(0)), 'active')
  assert.equal(state_(ago(365 * DAY + 1), ago(0)), 'too_old')
  assert.equal(state_(ago(400 * DAY), ago(40 * DAY)), 'too_old')
  assert.equal(deviceAuth.isPairingIdle({ createdAt: ago(100 * DAY), lastSeenAt: ago(7 * DAY) }, now), false)
  assert.equal(deviceAuth.isPairingIdle({ createdAt: ago(100 * DAY), lastSeenAt: ago(7 * DAY + 1) }, now), true)
})

test('an expired pairing is refused and lastSeenAt is not written; 29 days unused still works', async () => {
  const { deviceAuth } = await modules()
  const now = new Date()
  for (const extra of [
    { createdAt: new Date(now.getTime() - 100 * DAY), lastSeenAt: new Date(now.getTime() - 31 * DAY) },
    { createdAt: new Date(now.getTime() - 366 * DAY), lastSeenAt: new Date(now.getTime() - 3600_000) },
    { createdAt: new Date(now.getTime() - 31 * DAY), lastSeenAt: null },
  ]) {
    Object.assign(state.devices[0], extra)
    assert.equal(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, now), null)
    assert.equal(state.devices[0].lastSeenAt, extra.lastSeenAt)
  }
  Object.assign(state.devices[0], { createdAt: new Date(now.getTime() - 100 * DAY), lastSeenAt: new Date(now.getTime() - 29 * DAY) })
  assert.ok(await deviceAuth.authenticateDevice(`Bearer ${TOKEN_A}`, now))
  assert.equal(state.devices[0].lastSeenAt?.getTime(), now.getTime())
})

test('entries written in a scanner request say so in metadata, whatever shape the metadata has; others are unchanged', async () => {
  const { route, activity, principal } = await modules()
  const { actorLabel } = await import('@/lib/mobile/scanner-actor')
  const base = { entityType: 'SYSTEM', action: 'probe', tag: 'system', description: 'probe' } as const
  const handler = route.mobileRoute({}, async () => {
    await activity.logActivity(base)
    await activity.logActivity({ ...base, metadata: { kept: 1 } })
    await activity.logActivity({ ...base, metadata: ['a', 'b'] })
    for (const metadata of ['text', 0, false, null]) await (await import('@/lib/db')).db.activityLog.create({ data: principal.withScannerActivity({ ...base, metadata }) as never })
    return {}
  })
  await handler(request(TOKEN_A), noParams)
  const scanner = { deviceId: 'dev1', deviceName: 'Scanner dev1', operator: false }
  assert.deepEqual(state.written.map((w) => w.metadata), [
    { scanner }, { kept: 1, scanner }, { value: ['a', 'b'], scanner }, { value: 'text', scanner }, { value: 0, scanner }, { value: false, scanner }, { scanner },
  ])

  Object.assign(state.devices[0], { operatorUserId: 'admin1', operatorSessionVersion: 1, operatorSeenAt: new Date() })
  state.written = []
  await handler(request(TOKEN_A), noParams)
  assert.deepEqual(state.written[0].metadata, { scanner: { ...scanner, operator: true } })

  const data = { ...base, metadata: { kept: 1 } }
  assert.equal(principal.withScannerActivity(data), data, 'outside a scanner request the object itself')
  state.written = []
  await activity.logActivity({ ...base, userId: 'admin1' })
  assert.equal(state.written[0].metadata, undefined)

  assert.equal(actorLabel('Jan', { scanner }), 'Jan (scanner Scanner dev1, nobody signed in)')
  assert.equal(actorLabel('Jan', { scanner: { ...scanner, operator: true } }), 'Jan (scanner Scanner dev1)')
  assert.equal(actorLabel('Jan', ['a']), 'Jan')
  assert.equal(actorLabel(null, null), 'System')
})
