/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import test, { mock } from 'node:test'

/**
 * SCANNER PIN SIGN-IN BY ANY INTERNAL USER, against a real database (app/api/mobile/v1/operator).
 *
 *   * the list carries id and name of active, non-Supplier users with a PIN; empty while the scanner asks for none
 *   * `userId` picks the one hash the PIN is checked against; without it, the person who paired the scanner
 *   * unknown, inactive, Supplier, no PIN and wrong PIN: one answer, one hash comparison
 *   * 5 wrong PINs per scanner (all users), 10 per user (all scanners); success does not reset
 *   * 20 wrong PINs for a user since their last success or PIN set lock that PIN until a new one is set
 *   * the operator's own current role and name; every change to the operator ends the session
 *   * a repeated write answers the first result whoever is signed in by then
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const state = { session: null as { user: Record<string, unknown> } | null }
mock.module('@/lib/auth', { namedExports: { auth: async () => state.session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const PIN = '482915'
const OTHER_PIN = '907316'
const WRONG = '000111'

test('scanner PIN sign-in by any internal user', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, signIn } = fx
  const bcrypt = (await import('bcryptjs')).default
  const operator = await import('../../app/api/mobile/v1/operator/route.ts')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const barcode = await import('../../app/api/mobile/v1/products/[id]/barcode/route.ts')
  const receive = await import('../../app/api/mobile/v1/pos/[id]/receive/route.ts')
  const actions = await import('../../app/actions/mobile-devices.ts')
  const users = await import('../../app/actions/users.ts')
  const { pinRateLimitKey, pinUserRateLimitKey } = await import('../../lib/mobile/operator.ts')
  const { clearRateLimit } = await import('../../lib/security/rate-limit.ts')

  const created: string[] = []
  const pinHash = await bcrypt.hash(PIN, 12)
  const mkUser = async (suffix: string, role: 'ADMIN' | 'MANAGER' | 'WAREHOUSE' | 'FINANCE' | 'READONLY' | 'SUPPLIER', extra: { active?: boolean; mobilePinHash?: string | null } = {}) => {
    const user = await db.user.create({
      data: { email: `${run}-${suffix}@example.test`.toLowerCase(), name: `${run} ${suffix}`, passwordHash: 'x', role, mobilePinHash: pinHash, ...extra },
    })
    created.push(user.id)
    return user
  }
  const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
  const from = await mkWarehouse('from')
  const to = await mkWarehouse('to')

  t.after(async () => {
    await db.mobileDevice.updateMany({ where: { operatorUserId: { in: created } }, data: { operatorUserId: null } })
    await fx.restore()
    await db.activityLog.deleteMany({ where: { userId: { in: created } } })
    await db.user.deleteMany({ where: { id: { in: created } } })
  })
  t.beforeEach(async () => {
    state.session = null
    for (const id of created) await clearRateLimit(pinUserRateLimitKey(id))
  })

  const worker = await mkUser('worker', 'WAREHOUSE')
  const manager = await mkUser('manager', 'MANAGER')
  const reader = await mkUser('reader', 'READONLY')
  const finance = await mkUser('finance', 'FINANCE')
  const inactive = await mkUser('inactive', 'WAREHOUSE', { active: false })
  const supplier = await mkUser('supplier', 'SUPPLIER')
  const noPin = await mkUser('nopin', 'WAREHOUSE', { mobilePinHash: null })

  /** A scanner paired by an administrator who has a PIN of their own. */
  const mkScanner = async (options: { requirePin?: boolean } = {}) => {
    const scanner = await mkDevice(options)
    await db.user.update({ where: { id: scanner.user.id }, data: { mobilePinHash: await bcrypt.hash(OTHER_PIN, 12) } })
    created.push(scanner.user.id)
    return scanner
  }
  const pinSignIn = (token: string, body: unknown) => call(operator.POST, token, { body })
  const signOut = async (token: string) => {
    const res = await (operator.DELETE as any)(new Request('https://ims.example.test/api/mobile/v1/operator', { method: 'DELETE', headers: { authorization: `Bearer ${token}`, 'x-api-version': '1' } }), { params: Promise.resolve({}) })
    assert.equal(res.status, 204)
  }
  const operatorOf = async (token: string) => (await call(meta.GET, token)).body.operator
  const asWeb = (user: { id: string; email: string; name: string; role: string }) => {
    state.session = {
      user: { id: user.id, email: user.email, name: user.name, role: user.role, supplierId: null, totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: Math.floor(Date.now() / 1000) },
    }
  }
  const moveBody = async (suffix: string) => {
    const product = await mkProduct(suffix, { warehouseId: from.id, qty: 2 })
    return { requestId: randomUUID(), productId: product.id, qty: 1, fromWarehouseId: from.id, toWarehouseId: to.id }
  }
  const scrapBody = async (suffix: string) => {
    const product = await mkProduct(suffix, { warehouseId: from.id, qty: 2 })
    return { requestId: randomUUID(), scrap: true, productId: product.id, qty: 1, fromWarehouseId: from.id, reasonId: reason.id }
  }

  await t.test('the list: id and name of active internal users with a PIN, nothing else; empty while no PIN is asked', async () => {
    const d = await mkScanner()
    const res = await call(operator.GET, d.token)
    assert.equal(res.status, 200)
    assert.deepEqual(Object.keys(res.body), ['operators'])
    for (const entry of res.body.operators) assert.deepEqual(Object.keys(entry).sort(), ['id', 'name'])
    const mine = res.body.operators.filter((u: any) => created.includes(u.id)).map((u: any) => u.id)
    for (const user of [worker, manager, reader, finance, d.user]) assert.ok(mine.includes(user.id), user.name)
    for (const user of [inactive, supplier, noPin]) assert.ok(!mine.includes(user.id), user.name)

    const off = await mkScanner({ requirePin: false })
    assert.deepEqual((await call(operator.GET, off.token)).body, { operators: [] })
    const refused = await pinSignIn(off.token, { userId: worker.id, pin: PIN })
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'pin_not_required'])
    assert.equal((await call(operator.GET, null)).status, 401)
  })

  await t.test('userId picks the user; without it only the pairing person\'s PIN is checked', async () => {
    const d = await mkScanner()
    const legacy = await pinSignIn(d.token, { pin: PIN }) // other users' PIN, no userId
    assert.equal(legacy.status, 401)
    const own = await pinSignIn(d.token, { pin: OTHER_PIN })
    assert.deepEqual([own.status, own.body.operator.name, own.body.operator.role], [200, d.user.name, 'ADMIN'])

    for (const user of [worker, manager, reader, finance]) {
      const res = await pinSignIn(d.token, { userId: user.id, pin: PIN })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.deepEqual([res.body.operator.name, res.body.operator.role], [user.name, user.role])
      const current = await operatorOf(d.token)
      assert.deepEqual([current.name, current.role], [user.name, user.role], 'also for someone who did not pair it')
    }
    for (const userId of [null, '', 5, ['x'], 'x'.repeat(65)]) {
      const res = await pinSignIn(d.token, { userId, pin: PIN })
      assert.deepEqual([res.status, res.body.error.code], [400, 'invalid'], JSON.stringify(userId))
    }
  })

  await t.test('the operator\'s own role applies, also below the scanner default, and actions are in their name', async () => {
    const d = await mkScanner()
    const body = await moveBody('role')
    for (const user of [reader, finance]) {
      assert.equal((await pinSignIn(d.token, { userId: user.id, pin: PIN })).status, 200)
      const refused = await call(moves.POST, d.token, { body })
      assert.deepEqual([refused.status, refused.body.error.code], [403, 'forbidden'], user.role)
    }
    assert.equal(await qtyAt(body.productId, to.id), 0)
    assert.equal((await pinSignIn(d.token, { userId: worker.id, pin: PIN })).status, 200)
    const scrap = await scrapBody('in-name')
    assert.equal((await call(moves.POST, d.token, { body: scrap })).status, 200)
    const entry = await db.activityLog.findFirstOrThrow({ where: { entityId: scrap.productId, action: 'adjusted' } })
    assert.equal(entry.userId, worker.id)
  })

  await t.test('unknown, inactive, Supplier, no PIN and wrong PIN: one answer and one hash comparison each, logged without the PIN', async () => {
    const d = await mkScanner()
    // The copy lib/ loads (the CommonJS build), which is not the object the import above returns.
    const loaded = createRequire(import.meta.url)('bcryptjs') as typeof bcrypt
    const compare = mock.method(loaded, 'compare')
    const answers: string[] = []
    try {
      const cases = [
        { userId: `${run}-nobody`, pin: PIN }, { userId: inactive.id, pin: PIN }, { userId: supplier.id, pin: PIN },
        { userId: noPin.id, pin: PIN }, { userId: worker.id, pin: WRONG },
      ]
      for (const body of cases) {
        await clearRateLimit(pinRateLimitKey(d.deviceId))
        const before = compare.mock.callCount()
        const res = await pinSignIn(d.token, body)
        assert.equal(compare.mock.callCount() - before, 1, body.userId)
        assert.match(String(compare.mock.calls.at(-1)!.arguments[1]), /^\$2b\$12\$/, 'the same cost every time')
        answers.push(`${res.status} ${JSON.stringify(res.body)}`)
      }
    } finally {
      compare.mock.restore()
    }
    assert.deepEqual([...new Set(answers)], ['401 {"error":{"code":"unauthorized","message":"Incorrect PIN."}}'])

    assert.equal((await pinSignIn(d.token, { userId: manager.id, pin: PIN })).status, 200)
    const entries = await db.activityLog.findMany({ where: { metadata: { path: ['deviceId'], equals: d.deviceId } } })
    const failed = entries.filter((e) => e.action === 'mobile_pin_failed')
    assert.equal(failed.length, 5)
    for (const entry of failed) {
      assert.match(entry.description, new RegExp(`on device ${run}-zebra$`))
      assert.equal(entry.userId, null, 'nobody is signed in by a wrong PIN')
    }
    const named = failed.find((e) => e.entityId === worker.id)!
    assert.ok(named.description.includes(worker.name), named.description)
    assert.equal(failed.filter((e) => e.entityId === null).length, 1, 'the unknown user')
    const ok = entries.find((e) => e.action === 'mobile_operator_signed_in')!
    assert.deepEqual([ok.userId, ok.entityId], [manager.id, manager.id])
    assert.ok(ok.description.includes(manager.name) && ok.description.includes(`${run}-zebra`))
    for (const pin of [PIN, WRONG]) assert.ok(!JSON.stringify(entries).includes(pin))
  })

  await t.test('5 wrong PINs on a scanner lock it for all users; a success does not reset the count', async () => {
    const d = await mkScanner()
    for (const user of [worker, manager, reader, finance]) assert.equal((await pinSignIn(d.token, { userId: user.id, pin: WRONG })).status, 401)
    // Someone with a PIN of their own cannot clear the others' guesses, however often they sign in.
    for (let i = 0; i < 3; i += 1) assert.equal((await pinSignIn(d.token, { userId: worker.id, pin: PIN })).status, 200)
    assert.equal((await pinSignIn(d.token, { userId: manager.id, pin: WRONG })).status, 401)
    for (const body of [{ userId: worker.id, pin: PIN }, { pin: OTHER_PIN }]) {
      const res = await pinSignIn(d.token, body)
      assert.deepEqual([res.status, res.body.error.code], [429, 'rate_limited'])
    }
  })

  await t.test('10 wrong PINs for one user, spread over scanners, lock that user everywhere and nobody else', async () => {
    const scanners = [await mkScanner(), await mkScanner(), await mkScanner()]
    for (const d of scanners.slice(0, 2)) {
      for (let i = 0; i < 5; i += 1) assert.equal((await pinSignIn(d.token, { userId: worker.id, pin: WRONG })).status, 401)
    }
    const third = scanners[2]
    for (let i = 0; i < 6; i += 1) assert.equal((await pinSignIn(third.token, { userId: worker.id, pin: PIN })).status, 429)
    // Refused without checking a PIN: the scanner's own count is untouched.
    for (let i = 0; i < 5; i += 1) assert.equal((await pinSignIn(third.token, { userId: manager.id, pin: WRONG })).status, 401)
    await clearRateLimit(pinRateLimitKey(third.deviceId))
    assert.equal((await pinSignIn(third.token, { userId: manager.id, pin: PIN })).status, 200)
  })

  /** One sign-in attempt with both sliding limits out of the way. */
  const attempt = async (scanner: { token: string; deviceId: string }, userId: string, pin: string) => {
    await clearRateLimit(pinRateLimitKey(scanner.deviceId))
    await clearRateLimit(pinUserRateLimitKey(userId))
    return pinSignIn(scanner.token, { userId, pin })
  }
  const rowOf = (id: string) => db.user.findUniqueOrThrow({ where: { id } })
  const lockEntries = (id: string) => db.activityLog.findMany({ where: { entityId: id, action: 'mobile_pin_locked' } })

  await t.test('20 wrong PINs since the last success lock the PIN until a new one is set', async () => {
    const d = await mkScanner()
    const user = await mkUser('locked', 'WAREHOUSE')

    for (let i = 0; i < 19; i += 1) assert.equal((await attempt(d, user.id, WRONG)).status, 401)
    assert.equal((await attempt(d, user.id, PIN)).status, 200, '19 wrong tries do not lock')
    assert.equal((await rowOf(user.id)).mobilePinFailures, 0, 'a success starts the count again')
    await signOut(d.token)

    const answers = []
    for (let i = 0; i < 20; i += 1) answers.push(await attempt(d, user.id, WRONG))
    assert.deepEqual(answers.map((res) => res.status), [...Array(19).fill(401), 422])
    for (const pin of [PIN, WRONG]) {
      const res = await attempt(d, user.id, pin)
      assert.deepEqual([res.status, res.body.error.code], [422, 'refused'], 'right and wrong PIN alike')
      assert.match(res.body.error.message, /locked.*Set a new one/)
    }
    assert.equal(await operatorOf(d.token), null)

    const locked = await rowOf(user.id)
    assert.equal(locked.mobilePinFailures, 20)
    assert.deepEqual([locked.sessionVersion, locked.updatedAt.getTime()], [user.sessionVersion, user.updatedAt.getTime()], 'counting changes nothing else')
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: d.deviceId } })).revokedAt, null)
    const entries = await lockEntries(user.id)
    assert.equal(entries.length, 1, 'written once')
    assert.equal(entries[0].level, 'WARNING')
    assert.ok(entries[0].description.includes(user.name))
    assert.ok(![PIN, WRONG].some((pin) => JSON.stringify(entries[0]).includes(pin)))

    asWeb(user)
    assert.equal(await actions.isOwnMobilePinLocked(), true)
    assert.equal((await actions.setMobilePin('135790')).ok, true)
    assert.equal(await actions.isOwnMobilePinLocked(), false)
    state.session = null
    assert.equal((await rowOf(user.id)).mobilePinFailures, 0)
    assert.equal((await attempt(d, user.id, PIN)).status, 401, 'the old PIN is gone')
    assert.equal((await attempt(d, user.id, '135790')).status, 200)
  })

  await t.test('the pairing person\'s PIN locks too; users who cannot sign in are not counted', async () => {
    const d = await mkScanner()
    await db.user.update({ where: { id: d.user.id }, data: { mobilePinFailures: 19 } })
    await clearRateLimit(pinUserRateLimitKey(d.user.id))
    assert.equal((await pinSignIn(d.token, { pin: WRONG })).status, 422)
    assert.equal((await pinSignIn(d.token, { pin: OTHER_PIN })).status, 422)

    for (const user of [inactive, supplier]) {
      assert.equal((await attempt(d, user.id, WRONG)).status, 401)
      assert.equal((await rowOf(user.id)).mobilePinFailures, 0)
    }
  })

  await t.test('wrong PINs sent in parallel are each counted, none past the lock, and the lock is logged once', async () => {
    const d = await mkScanner()
    const user = await mkUser('parallel', 'WAREHOUSE', {})
    await db.user.update({ where: { id: user.id }, data: { mobilePinFailures: 18 } })
    await clearRateLimit(pinRateLimitKey(d.deviceId))
    // 5 is what the scanner's sliding limit lets through at once.
    const results = await Promise.all(Array.from({ length: 5 }, () => pinSignIn(d.token, { userId: user.id, pin: WRONG })))
    assert.deepEqual(results.map((res) => res.status).sort(), [401, 422, 422, 422, 422])
    assert.equal((await rowOf(user.id)).mobilePinFailures, 20)
    assert.equal((await lockEntries(user.id)).length, 1)
  })

  await t.test('a correct PIN checked while the 20th wrong one is being recorded is refused', async () => {
    const d = await mkScanner()
    const user = await mkUser('lockrace', 'WAREHOUSE')
    await db.user.update({ where: { id: user.id }, data: { mobilePinFailures: 19 } })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let written!: () => void
    const wrote = new Promise<void>((resolve) => { written = resolve })
    const twentieth = db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { mobilePinFailures: 20 } })
      written()
      await held
    }, { timeout: 30_000 })
    try {
      await wrote
      const right = attempt(d, user.id, PIN) // the lock is not committed yet
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      release()
      await twentieth
      assert.equal((await right).status, 422)
    } finally {
      release()
      await twentieth.catch(() => undefined)
    }
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: d.deviceId } })).operatorUserId, null)
  })

  await t.test('a PIN changed while it is being checked does not sign in', async () => {
    const d = await mkScanner()
    const user = await mkUser('racing', 'WAREHOUSE')
    const newHash = await bcrypt.hash(OTHER_PIN, 12)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let written!: () => void
    const wrote = new Promise<void>((resolve) => { written = resolve })
    const change = db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { mobilePinHash: newHash } })
      written()
      await held
    }, { timeout: 30_000 })
    try {
      await wrote
      const attempt = pinSignIn(d.token, { userId: user.id, pin: PIN }) // reads the old hash: the change is not committed
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      release()
      await change
      assert.equal((await attempt).status, 401)
    } finally {
      release()
      await change.catch(() => undefined)
    }
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: d.deviceId } })).operatorUserId, null)
  })

  await t.test('every change to an operator who did not pair the scanner ends or voids the session', async () => {
    const admin = await mkUser('admin', 'ADMIN')
    const cases: [string, (user: Awaited<ReturnType<typeof mkUser>>, deviceId: string) => Promise<unknown>][] = [
      ['deactivated', async (u) => { asWeb(admin); assert.ok((await users.updateUser(u.id, { active: false })).success) }],
      ['role changed', async (u) => { asWeb(admin); assert.ok((await users.updateUser(u.id, { role: 'MANAGER' })).success) }],
      ['password changed', async (u) => { asWeb(admin); assert.ok((await users.updateUser(u.id, { password: 'Correct-Horse-9-Battery!' })).success) }],
      ['PIN changed', async (u) => { asWeb(u); assert.equal((await actions.setMobilePin('135790')).ok, true) }],
      ['idle for more than 30 minutes', async (u, deviceId) => signIn(deviceId, u.id, 31 * 60_000)],
      ['"Ask for a PIN" switched off and on', async (_u, deviceId) => {
        asWeb(admin)
        assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, false), { ok: true })
        state.session = null
        assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).operatorUserId, null)
        asWeb(admin)
        assert.deepEqual(await actions.setMobileDeviceRequirePin(deviceId, true), { ok: true })
      }],
    ]
    for (const [index, [label, change]] of cases.entries()) {
      const d = await mkScanner()
      const user = await mkUser(`void${index}`, 'WAREHOUSE')
      assert.equal((await pinSignIn(d.token, { userId: user.id, pin: PIN })).status, 200, label)
      assert.equal((await operatorOf(d.token))?.name, user.name, label)
      await change(user, d.deviceId)
      state.session = null
      assert.equal(await operatorOf(d.token), null, label)
      const res = await call(moves.POST, d.token, { body: await scrapBody(`void${index}`) })
      assert.deepEqual([res.status, res.body.error.code], [403, 'pin_required'], label)
    }

    const d = await mkScanner()
    assert.equal((await pinSignIn(d.token, { userId: worker.id, pin: PIN })).status, 200)
    asWeb(admin)
    assert.deepEqual(await actions.revokeMobileDevice(d.deviceId), { ok: true })
    state.session = null
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: d.deviceId } })).operatorUserId, null)
    assert.equal((await call(meta.GET, d.token)).status, 401, 'revoked')

    const owned = await mkScanner()
    assert.equal((await pinSignIn(owned.token, { userId: worker.id, pin: PIN })).status, 200)
    await db.user.update({ where: { id: owned.user.id }, data: { active: false } })
    assert.equal((await call(meta.GET, owned.token)).status, 401, 'the pairing person is deactivated: the scanner stops for everyone')
    assert.equal((await pinSignIn(owned.token, { userId: worker.id, pin: PIN })).status, 401)
  })

  await t.test('a repeated write answers the first result after the operator changed or signed out, and books once', async () => {
    const d = await mkScanner()
    const move = await moveBody('replay-move')
    const scrap = await scrapBody('replay-scrap')
    const scanned = await mkProduct('replay-barcode')
    const supplierCompany = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
    const goods = await mkProduct('replay-receipt')
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO`, supplierId: supplierCompany.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: to.id,
        lines: { create: [{ productId: goods.id, qty: 5, unitCostForeign: 2, unitCostBase: 2, totalForeign: 10, totalBase: 10, sortOrder: 0 }] },
      },
      include: { lines: true },
    })
    const receipt = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 2 }] }
    const all = async () => [
      await call(moves.POST, d.token, { body: move }),
      await call(moves.POST, d.token, { body: scrap }),
      await call(barcode.PUT, d.token, { method: 'PUT', body: { barcode: `${run}-REPLAY` }, params: { id: scanned.id } }),
      await call(receive.POST, d.token, { body: receipt, params: { id: po.id } }),
    ]

    assert.equal((await pinSignIn(d.token, { userId: manager.id, pin: PIN })).status, 200)
    const first = await all()
    assert.deepEqual(first.map((r) => r.status), [200, 200, 200, 200], JSON.stringify(first.map((r) => r.body)))
    const expected = [{ ...first[0].body, replayed: true }, { ...first[1].body, replayed: true }, first[2].body, first[3].body]

    await signOut(d.token)
    assert.deepEqual((await all()).map((r) => r.body), expected, 'signed out')
    assert.equal((await pinSignIn(d.token, { userId: reader.id, pin: PIN })).status, 200)
    assert.deepEqual((await all()).map((r) => r.body), expected, 'another operator, who may not do any of it')

    assert.deepEqual([await qtyAt(move.productId, to.id), await qtyAt(scrap.productId, from.id), await qtyAt(goods.id, to.id)], [1, 1, 2])
    assert.equal(await db.purchaseReceipt.count({ where: { poId: po.id } }), 1)
  })
})
