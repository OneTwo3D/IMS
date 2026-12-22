import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * SCANNER PAIRING, PIN SIGN-IN AND THE DEVICES ACTIONS, AGAINST A REAL POSTGRES.
 *
 *   * a pairing code pairs one device once; a code older than 10 minutes is refused
 *   * only the SHA-256 of the token is stored
 *   * pairing is rate limited per IP (6th attempt in 5 minutes is 429)
 *   * createPairingCode / revokeMobileDevice need a fresh ADMIN session, setMobilePin a fresh session and changes only the caller's PIN
 *   * every internal role sets its own PIN and nothing else about scanners; a SUPPLIER cannot
 *   * without a client IP, codes stop being looked up after the hard cap (a good code is then 429 and not consumed)
 *   * PIN policy; PIN sign-in only for the user who paired the device; the 6th wrong PIN is 429 and locks out a correct one
 *   * revoking clears the operator session; createPairingCode refuses without an https public URL
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const state = {
  session: null as { user: Record<string, unknown> } | null,
  publicUrl: 'https://ims.example.test' as string | null,
  switchOn: true,
}

mock.module('@/lib/auth', { namedExports: { auth: async () => state.session } })
mock.module('@/lib/public-app-url', { namedExports: { getPublicAppUrl: async () => state.publicUrl } })
mock.module('@/lib/settings-store', {
  namedExports: { getSettingValue: async (key: string) => (key === 'mobile_api_enabled' ? (state.switchOn ? 'true' : 'false') : null) },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
}

test('scanner pairing and PIN sign-in against a real database', { skip }, async (t) => {
  loadEnv()
  const { db } = await import('../../lib/db/index.ts')
  const bcrypt = (await import('bcryptjs')).default
  const actions = await import('../../app/actions/mobile-devices.ts')
  const pairRoute = await import('../../app/api/mobile/v1/pair/route.ts')
  const operatorRoute = await import('../../app/api/mobile/v1/operator/route.ts')
  const { hashMobileSecret } = await import('../../lib/mobile/device-auth.ts')
  const { clearRateLimit } = await import('../../lib/security/rate-limit.ts')
  const { pairRateLimitKey, pairCodeRateLimitKey, PAIR_GLOBAL_RATE_LIMIT_KEY, PAIR_NOIP_RATE_LIMIT_KEY, PAIR_GLOBAL_RATE_LIMIT, PAIR_NOIP_ATTEMPT_LIMIT, PAIR_NOIP_ATTEMPT_LIMIT_KEY, encodePairingGrant, pairingTokenKey, PAIRING_CODE_ALPHABET } = await import('../../lib/mobile/pairing.ts')
  const { pinRateLimitKey } = await import('../../lib/mobile/operator.ts')

  const tag = randomUUID().slice(0, 8)
  const mkUser = (suffix: string, role: 'ADMIN' | 'MANAGER' | 'WAREHOUSE', extra: { active?: boolean } = {}) =>
    db.user.create({ data: { email: `mob-${tag}-${suffix}@example.test`, name: `Mob ${suffix}`, passwordHash: 'x', role, active: extra.active ?? true } })
  const admin = await mkUser('admin', 'ADMIN')
  const other = await mkUser('other', 'ADMIN')
  const manager = await mkUser('manager', 'MANAGER')

  t.after(async () => {
    await db.mobileDevice.deleteMany({ where: { userId: { in: [admin.id, other.id, manager.id] } } })
    await db.oneTimeToken.deleteMany({ where: { key: { startsWith: 'mobile-pair:' }, OR: [admin.id, other.id, manager.id].map((id) => ({ value: { contains: id } })) } })
    await db.activityLog.deleteMany({ where: { userId: { in: [admin.id, other.id, manager.id] } } })
    await db.user.deleteMany({ where: { id: { in: [admin.id, other.id, manager.id] } } })
  })

  const nowSec = () => Math.floor(Date.now() / 1000)
  const as = (user: { id: string; email: string; name: string; role: string }, fresh = true) => {
    state.session = {
      user: {
        id: user.id, email: user.email, name: user.name, role: user.role, supplierId: null,
        totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: fresh ? nowSec() : nowSec() - 24 * 3600,
      },
    }
  }
  const post = (route: { POST: (req: Request, ctx: { params: Promise<Record<string, never>> }) => Promise<Response> }, body: unknown, headers: Record<string, string> = {}) =>
    route.POST(new Request('https://ims.example.test/api/mobile/v1/x', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': '1', ...headers }, body: JSON.stringify(body),
    }), { params: Promise.resolve({}) })
  const newCode = async (user = admin) => {
    as(user)
    const result = await actions.createPairingCode()
    assert.ok(result.ok, JSON.stringify(result))
    return result as { ok: true; code: string; qrDataUrl: string; expiresAt: string }
  }
  const pair = async (code: string, deviceName = 'Zebra TC52', headers: Record<string, string> = {}) => {
    const res = await post(pairRoute, { code, deviceName }, headers)
    return { res, body: (await res.json()) as Record<string, unknown> }
  }
  const pairedDevice = async (user = admin) => {
    // Only an ADMIN can mint a code; a code bound to another role (as if the user had since been demoted) is minted directly.
    let code: string
    if (user.role === 'ADMIN') code = (await newCode(user)).code
    else {
      code = 'KMNPQRSTUV'
      const grant = encodePairingGrant({ u: user.id, v: (await db.user.findUniqueOrThrow({ where: { id: user.id } })).sessionVersion, t: Date.now() })
      await db.oneTimeToken.upsert({ where: { key: pairingTokenKey(code) }, create: { key: pairingTokenKey(code), value: grant, expiresAt: new Date(Date.now() + 600_000) }, update: { value: grant, expiresAt: new Date(Date.now() + 600_000) } })
    }
    const { res, body } = await pair(code)
    assert.equal(res.status, 201)
    return { token: body.token as string, deviceId: body.deviceId as string }
  }
  const withDevice = (token: string, route: typeof operatorRoute, method: 'POST' | 'DELETE', body?: unknown) =>
    route[method](new Request('https://ims.example.test/api/mobile/v1/operator', {
      method, headers: { authorization: `Bearer ${token}`, 'x-api-version': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), { params: Promise.resolve({}) })

  t.beforeEach(async () => {
    state.switchOn = true
    state.publicUrl = 'https://ims.example.test'
    await clearRateLimit(PAIR_GLOBAL_RATE_LIMIT_KEY)
    await clearRateLimit(PAIR_NOIP_RATE_LIMIT_KEY)
    await clearRateLimit(PAIR_NOIP_ATTEMPT_LIMIT_KEY)
    await clearRateLimit(pairRateLimitKey('203.0.113.9'))
    await clearRateLimit(pairCodeRateLimitKey('ABCDEFGHJK'))
    delete process.env.LEGACY_UNTRUSTED_FORWARDED_FOR
  })

  await t.test('createPairingCode: 10 characters from the alphabet, QR content exact, https required', async () => {
    const result = await newCode()
    assert.equal(result.code.length, 10)
    assert.ok([...result.code].every((ch) => PAIRING_CODE_ALPHABET.includes(ch)))
    assert.match(result.qrDataUrl, /^data:image\/png;base64,/)
    assert.ok(new Date(result.expiresAt).getTime() - Date.now() <= 600_000)

    state.publicUrl = 'http://ims.example.test'
    assert.equal((await actions.createPairingCode()).ok, false)
    state.publicUrl = null
    assert.equal((await actions.createPairingCode()).ok, false)
  })

  await t.test('the QR payload is exactly {"v":1,"url":"<url>","code":"<code>"}', async () => {
    const mod = await import('qrcode')
    const spy = mock.method(mod.default, 'toDataURL', async (text: string) => `data:text/plain,${text}`)
    try {
      as(admin)
      const result = await actions.createPairingCode()
      assert.ok(result.ok)
      assert.equal(decodeURIComponent((result as { qrDataUrl: string }).qrDataUrl.slice('data:text/plain,'.length)), `{"v":1,"url":"https://ims.example.test","code":"${(result as { code: string }).code}"}`)
    } finally {
      spy.mock.restore()
    }
  })

  await t.test('a code pairs one device once; only the token hash is stored', async () => {
    const { code } = await newCode()
    const first = await pair(code, 'Zebra A')
    assert.equal(first.res.status, 201)
    assert.deepEqual(Object.keys(first.body).sort(), ['apiVersion', 'deviceId', 'deviceName', 'token'])
    assert.equal(first.body.apiVersion, 1)
    assert.equal(first.body.deviceName, 'Zebra A')
    const token = first.body.token as string

    const second = await pair(code, 'Zebra B')
    assert.equal(second.res.status, 401)
    assert.equal((second.body.error as { code: string }).code, 'unauthorized')

    const [row] = await db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM mobile_devices WHERE id = ${first.body.deviceId as string}`
    assert.equal(row.token_hash, hashMobileSecret(token))
    assert.equal(row.user_id, admin.id)
    for (const value of Object.values(row)) assert.notEqual(value, token, 'no column holds the token itself')
    const logs = await db.activityLog.findMany({ where: { userId: admin.id } })
    assert.equal(JSON.stringify(logs).includes(token), false)
    assert.equal(JSON.stringify(logs).includes(code), false)
  })

  await t.test('a code older than 10 minutes is refused', async () => {
    const { code } = await newCode()
    await db.oneTimeToken.update({ where: { key: pairingTokenKey(code) }, data: { expiresAt: new Date(Date.now() - 1000) } })
    assert.equal((await pair(code)).res.status, 401)
  })

  await t.test('the code is normalised (case, spaces, dashes) and a junk body is 400', async () => {
    const { code } = await newCode()
    const spaced = `${code.slice(0, 5).toLowerCase()} - ${code.slice(5)}`
    assert.equal((await pair(spaced)).res.status, 201)
    const bad = await pairRoute.POST(new Request('https://ims.example.test/api/mobile/v1/pair', { method: 'POST', body: 'not json' }))
    assert.equal(bad.status, 400)
  })

  await t.test('pair answers 404 while the switch is off and 426 for a wrong version header', async () => {
    const { code } = await newCode()
    state.switchOn = false
    assert.equal((await pair(code)).res.status, 404)
    state.switchOn = true
    const res = await post(pairRoute, { code, deviceName: 'x' }, { 'x-api-version': '2' })
    assert.equal(res.status, 426)
    assert.equal((await pair(code)).res.status, 201, 'the refused calls did not consume the code')
  })

  await t.test('pair is rate limited per client IP: the 6th wrong code from one IP within 5 minutes is 429', async () => {
    process.env.LEGACY_UNTRUSTED_FORWARDED_FOR = '1'
    const fromIp = { 'x-forwarded-for': '203.0.113.9' }
    const wrong = ['ABCDEFGHJK', 'BCDEFGHJKL', 'CDEFGHJKLM', 'DEFGHJKLMN', 'EFGHJKLMNP']
    for (const code of wrong) assert.equal((await pair(code, 'x', fromIp)).res.status, 401)
    const sixth = await pair('FGHJKLMNPQ', 'x', fromIp)
    assert.equal(sixth.res.status, 429)
    assert.equal((sixth.body.error as { code: string }).code, 'rate_limited')
    const { code } = await newCode()
    assert.equal((await pair(code, 'x', fromIp)).res.status, 429, 'a valid code is refused too until the window ends')
    assert.equal((await pair(code, 'x', { 'x-forwarded-for': '203.0.113.77' })).res.status, 201, 'another IP is unaffected')
  })

  await t.test('only failed attempts count: a success clears the caller\'s streak', async () => {
    process.env.LEGACY_UNTRUSTED_FORWARDED_FOR = '1'
    const fromIp = { 'x-forwarded-for': '203.0.113.9' }
    for (const code of ['ABCDEFGHJK', 'BCDEFGHJKL', 'CDEFGHJKLM', 'DEFGHJKLMN']) assert.equal((await pair(code, 'x', fromIp)).res.status, 401)
    const { code } = await newCode()
    assert.equal((await pair(code, 'x', fromIp)).res.status, 201)
    for (const wrong of ['EFGHJKLMNP', 'FGHJKLMNPQ', 'GHJKLMNPQR', 'HJKLMNPQRS', 'JKLMNPQRST']) assert.equal((await pair(wrong, 'x', fromIp)).res.status, 401)
  })

  await t.test('an unknown IP does not share one bucket: other codes keep pairing, the same wrong code is throttled', async () => {
    // no forwarded header and no trusted proxy: getClientIp is null
    for (let i = 0; i < 5; i += 1) assert.equal((await pair('ABCDEFGHJK')).res.status, 401)
    assert.equal((await pair('ABCDEFGHJK')).res.status, 429, 'the same code over and over')
    for (const wrong of ['BCDEFGHJKL', 'CDEFGHJKLM', 'DEFGHJKLMN', 'EFGHJKLMNP', 'FGHJKLMNPQ', 'GHJKLMNPQR', 'HJKLMNPQRS']) {
      assert.equal((await pair(wrong)).res.status, 401, 'different codes are not pooled into the exhausted bucket')
    }
    const { code } = await newCode()
    assert.equal((await pair(code)).res.status, 201)
  })

  await t.test('createPairingCode and revokeMobileDevice need a fresh ADMIN session', async () => {
    as(admin, false)
    const stale = await actions.createPairingCode()
    assert.equal(stale.ok, false)
    assert.equal((stale as { code?: string }).code, 'fresh_auth_required')

    as(manager)
    await assert.rejects(actions.createPairingCode())
    await assert.rejects(actions.listMobileDevices())

    const { deviceId } = await pairedDevice()
    as(admin, false)
    const staleRevoke = await actions.revokeMobileDevice(deviceId)
    assert.equal(staleRevoke.ok, false)
    assert.equal((staleRevoke as { code?: string }).code, 'fresh_auth_required')
    as(manager)
    await assert.rejects(actions.revokeMobileDevice(deviceId))
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).revokedAt, null)
  })

  await t.test('listMobileDevices names who paired and revocation shows', async () => {
    const { deviceId } = await pairedDevice()
    as(admin)
    assert.deepEqual(await actions.revokeMobileDevice(deviceId), { ok: true })
    const list = await actions.listMobileDevices()
    const row = list.find((d) => d.id === deviceId)
    assert.equal(row?.pairedBy, admin.name)
    assert.ok(row?.revokedAt)
    assert.deepEqual(await actions.revokeMobileDevice(deviceId), { ok: true }, 'revoking twice is harmless')
  })

  await t.test('setMobilePin needs a fresh session and changes only the caller\'s PIN', async () => {
    as(admin, false)
    const stale = await actions.setMobilePin('482915')
    assert.equal(stale.ok, false)
    assert.equal((stale as { code?: string }).code, 'fresh_auth_required')
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).mobilePinHash, null)

    as(admin)
    assert.deepEqual(await actions.setMobilePin('482915'), { ok: true })
    const [a, o] = await Promise.all([db.user.findUniqueOrThrow({ where: { id: admin.id } }), db.user.findUniqueOrThrow({ where: { id: other.id } })])
    assert.ok(a.mobilePinHash && await bcrypt.compare('482915', a.mobilePinHash))
    assert.notEqual(a.mobilePinHash, '482915')
    assert.equal(o.mobilePinHash, null)
  })

  await t.test('a non-administrator sets only their own PIN, is logged, and gains nothing else about scanners', async () => {
    const { token, deviceId } = await pairedDevice(admin)
    as(manager, false)
    assert.equal(((await actions.setMobilePin('582913')) as { code?: string }).code, 'fresh_auth_required')
    const before = await db.user.findUniqueOrThrow({ where: { id: admin.id } })
    for (const role of ['MANAGER', 'WAREHOUSE', 'FINANCE', 'READONLY']) {
      as({ ...manager, role })
      assert.deepEqual(await actions.setMobilePin('582913'), { ok: true }, role)
      await assert.rejects(actions.listMobileDevices(), role)
      await assert.rejects(actions.createPairingCode(), role)
      await assert.rejects(actions.revokeMobileDevice(deviceId), role)
      await assert.rejects(actions.setMobileDeviceRequirePin(deviceId, false), role)
    }
    const own = await db.user.findUniqueOrThrow({ where: { id: manager.id } })
    assert.ok(own.mobilePinHash && await bcrypt.compare('582913', own.mobilePinHash))
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).mobilePinHash, before.mobilePinHash)
    assert.equal(await db.activityLog.count({ where: { userId: manager.id, action: 'mobile_pin_set', entityId: manager.id } }), 4)
    // Unchanged: only the person who paired a scanner can sign in on it.
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '582913' })).status, 401)

    as({ ...manager, role: 'SUPPLIER' })
    await assert.rejects(actions.setMobilePin('640193'))
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: manager.id } })).mobilePinHash, own.mobilePinHash)
  })

  await t.test('without a client IP, codes stop being looked up after the hard cap; a good code is then not consumed', async () => {
    const { code } = await newCode()
    const wrongCode = (i: number) => `AAAAAAAA${PAIRING_CODE_ALPHABET[Math.floor(i / 32)]}${PAIRING_CODE_ALPHABET[i % 32]}`
    for (let i = 0; i < PAIR_NOIP_ATTEMPT_LIMIT.max; i += 1) {
      await clearRateLimit(pairCodeRateLimitKey(wrongCode(i)))
      const { status } = (await pair(wrongCode(i))).res
      assert.equal(status, i < 30 ? 401 : 429, `attempt ${i + 1}`)
    }
    assert.equal((await pair(code)).res.status, 429)
    assert.ok(await db.oneTimeToken.findUnique({ where: { key: pairingTokenKey(code) } }), 'the code was not looked up')

    // A caller with a known IP is not affected.
    process.env.LEGACY_UNTRUSTED_FORWARDED_FOR = '1'
    assert.equal((await pair(code, 'x', { 'x-forwarded-for': '203.0.113.9' })).res.status, 201)
  })

  await t.test('setMobilePin refuses short, non-digit, repeated and straight-run PINs', async () => {
    as(admin)
    for (const pin of ['48291', 'abcdef', '12345a', '111111', '000000', '123456', '654321', '234567', '1234567890123', '']) {
      const result = await actions.setMobilePin(pin)
      assert.equal(result.ok, false, `${pin} should be refused`)
      assert.ok((result as { message?: string }).message)
    }
    assert.equal((await actions.setMobilePin('135790')).ok, true)
  })

  await t.test('PIN sign-in: correct PIN signs in, response shape, DELETE signs out; another user\'s PIN is 401', async () => {
    as(admin)
    await actions.setMobilePin('482915')
    as(other)
    await actions.setMobilePin('907316')
    const { token, deviceId } = await pairedDevice(admin)

    const wrongUser = await withDevice(token, operatorRoute, 'POST', { pin: '907316' })
    assert.equal(wrongUser.status, 401)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).operatorUserId, null)

    const ok = await withDevice(token, operatorRoute, 'POST', { pin: '482915' })
    assert.equal(ok.status, 200)
    const body = (await ok.json()) as { operator: { name: string; role: string; expiresAt: string } }
    assert.deepEqual(Object.keys(body), ['operator'])
    assert.equal(body.operator.name, admin.name)
    assert.equal(body.operator.role, 'ADMIN')
    assert.ok(Math.abs(new Date(body.operator.expiresAt).getTime() - (Date.now() + 30 * 60_000)) < 10_000)
    assert.equal(JSON.stringify(await db.activityLog.findMany({ where: { userId: admin.id } })).includes('482915'), false)

    const out = await withDevice(token, operatorRoute, 'DELETE')
    assert.equal(out.status, 204)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).operatorUserId, null)
  })

  await t.test('PIN sign-in without a PIN set is 401, and a malformed body is 400', async () => {
    const { token } = await pairedDevice(manager)
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 401, 'no PIN set')
    assert.equal((await withDevice(token, operatorRoute, 'POST', { nope: 1 })).status, 401)
    const res = await operatorRoute.POST(new Request('https://ims.example.test/api/mobile/v1/operator', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-api-version': '1' }, body: 'junk',
    }), { params: Promise.resolve({}) })
    assert.equal(res.status, 400)
  })

  await t.test('the 6th wrong PIN on a device is 429, and a correct PIN is refused until the window ends', async () => {
    as(admin)
    await actions.setMobilePin('482915')
    const { token, deviceId } = await pairedDevice(admin)
    for (let i = 0; i < 5; i += 1) assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '000111' })).status, 401)
    const sixth = await withDevice(token, operatorRoute, 'POST', { pin: '000111' })
    assert.equal(sixth.status, 429)
    assert.equal(((await sixth.json()) as { error: { code: string } }).error.code, 'rate_limited')
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 429)
    await clearRateLimit(pinRateLimitKey(deviceId)) // the window ending
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 200)
  })

  await t.test('revoking clears the operator session, and the device token stops working', async () => {
    as(admin)
    await actions.setMobilePin('482915')
    const { token, deviceId } = await pairedDevice(admin)
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 200)
    assert.ok((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).operatorUserId)
    as(admin)
    assert.deepEqual(await actions.revokeMobileDevice(deviceId), { ok: true })
    const row = await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })
    assert.deepEqual([row.operatorUserId, row.operatorSessionVersion, row.operatorSeenAt], [null, null, null])
    assert.ok(row.revokedAt)
    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 401)
  })

  await t.test('requirePin: defaults on; only a fresh ADMIN changes it; each change is logged and ends the operator session', async () => {
    as(admin)
    await actions.setMobilePin('482915')
    const { token, deviceId } = await pairedDevice(admin)
    const row = () => db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })
    const changes = () => db.activityLog.findMany({ where: { action: 'mobile_device_require_pin_changed', userId: admin.id }, orderBy: { createdAt: 'asc' } })
    assert.equal((await row()).requirePin, true)

    as(admin, false)
    const stale = await actions.setMobileDeviceRequirePin(deviceId, false)
    assert.equal((stale as { code?: string }).code, 'fresh_auth_required')
    as(manager)
    await assert.rejects(actions.setMobileDeviceRequirePin(deviceId, false))
    assert.equal((await row()).requirePin, true)
    assert.equal((await changes()).length, 0)

    assert.equal((await withDevice(token, operatorRoute, 'POST', { pin: '482915' })).status, 200)
    as(admin)
    assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, false), { ok: true })
    assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, false), { ok: true }, 'no change, no second log entry')
    let current = await row()
    assert.deepEqual([current.requirePin, current.operatorUserId, current.operatorSeenAt], [false, null, null])
    assert.equal((await actions.listMobileDevices()).find((d) => d.id === deviceId)?.requirePin, false)

    // No sign-in can be started while the switch is off, so none carries over when it is switched back on.
    const whileOff = await withDevice(token, operatorRoute, 'POST', { pin: '482915' })
    assert.equal(whileOff.status, 409)
    assert.equal(((await whileOff.json()) as { error: { code: string } }).error.code, 'pin_not_required')
    assert.equal((await row()).operatorUserId, null)
    as(admin)
    assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, true), { ok: true })
    current = await row()
    assert.deepEqual([current.requirePin, current.operatorUserId, current.operatorSeenAt], [true, null, null])

    const logged = await changes()
    assert.deepEqual(logged.map((entry) => (entry.metadata as { requirePin: unknown }).requirePin), [{ from: true, to: false }, { from: false, to: true }])
    assert.equal((logged[0].metadata as { deviceId: string }).deviceId, deviceId)

    await actions.revokeMobileDevice(deviceId)
    assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, false), { ok: false }, 'a revoked scanner is left alone')
  })

  await t.test('a deactivated paired user: the next request is 401', async () => {
    const { token } = await pairedDevice(other)
    await db.user.update({ where: { id: other.id }, data: { active: false } })
    assert.equal((await withDevice(token, operatorRoute, 'DELETE')).status, 401)
    await db.user.update({ where: { id: other.id }, data: { active: true } })
  })

  await t.test('setting a new PIN ends the operator session on the caller\'s scanners', async () => {
    as(admin)
    await actions.setMobilePin('482915')
    const { token, deviceId } = await pairedDevice(admin)
    await withDevice(token, operatorRoute, 'POST', { pin: '482915' })
    as(admin)
    await actions.setMobilePin('864209')
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).operatorUserId, null)
  })

  await t.test('a password / role change after pairing ends the device (sessionVersion), as does a force logout', async () => {
    const { token, deviceId } = await pairedDevice(other)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).pairedSessionVersion, (await db.user.findUniqueOrThrow({ where: { id: other.id } })).sessionVersion)
    assert.equal((await withDevice(token, operatorRoute, 'DELETE')).status, 204)

    await db.user.update({ where: { id: other.id }, data: { sessionVersion: { increment: 1 } } })
    assert.equal((await withDevice(token, operatorRoute, 'DELETE')).status, 401)

    const fresh = await pairedDevice(other)
    assert.equal((await withDevice(fresh.token, operatorRoute, 'DELETE')).status, 204)
    await db.user.update({ where: { id: other.id }, data: { forceLogoutAt: new Date(Date.now() + 1000) } })
    assert.equal((await withDevice(fresh.token, operatorRoute, 'DELETE')).status, 401)
    await db.user.update({ where: { id: other.id }, data: { forceLogoutAt: null } })
  })

  await t.test('a pairing code issued before a sessionVersion bump or a force logout cannot pair afterwards', async () => {
    const bumped = await newCode(other)
    await db.user.update({ where: { id: other.id }, data: { sessionVersion: { increment: 1 } } })
    assert.equal((await pair(bumped.code)).res.status, 401)

    const forced = await newCode(other) // issued at the new version
    await db.user.update({ where: { id: other.id }, data: { forceLogoutAt: new Date(Date.now() + 1000) } })
    assert.equal((await pair(forced.code)).res.status, 401)

    await db.user.update({ where: { id: other.id }, data: { forceLogoutAt: null } })
    const ok = await newCode(other)
    const { res, body } = await pair(ok.code)
    assert.equal(res.status, 201)
    const row = await db.mobileDevice.findUniqueOrThrow({ where: { id: body.deviceId as string } })
    const user = await db.user.findUniqueOrThrow({ where: { id: other.id } })
    assert.equal(row.pairedSessionVersion, user.sessionVersion)
    assert.ok(Math.abs(row.createdAt.getTime() - Date.now()) < 60_000, 'baseline is the issue time')
  })

  await t.test('the shared failure caps never refuse a valid code: with them spent, a wrong code is 429 and a good one pairs', async () => {
    const { checkRateLimit } = await import('../../lib/security/rate-limit.ts')
    for (let i = 0; i < PAIR_GLOBAL_RATE_LIMIT.max; i += 1) await checkRateLimit(PAIR_GLOBAL_RATE_LIMIT_KEY, PAIR_GLOBAL_RATE_LIMIT.max, PAIR_GLOBAL_RATE_LIMIT.windowMs)
    for (let i = 0; i < 30; i += 1) await checkRateLimit(PAIR_NOIP_RATE_LIMIT_KEY, 30, 300_000)
    const { code } = await newCode()
    assert.equal((await pair('ABCDEFGHJK')).res.status, 429)
    assert.equal((await pair(code)).res.status, 201)
  })

  await t.test('a successful pairing does not count toward the shared caps', async () => {
    const { code } = await newCode()
    assert.equal((await pair(code)).res.status, 201)
    const { checkRateLimit } = await import('../../lib/security/rate-limit.ts')
    const probe = await checkRateLimit(PAIR_NOIP_RATE_LIMIT_KEY, 30, 300_000)
    assert.equal(probe.remaining, 29, 'the probe is the first count in the no-IP bucket')
  })
})
