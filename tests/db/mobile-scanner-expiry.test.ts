/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import bcrypt from 'bcryptjs'

/**
 * SCANNER PAIRING EXPIRY AND THE AUDIT TRAIL, through the real routes against a real database.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const web = { session: null as null | { user: Record<string, unknown> } }
mock.module('@/lib/auth', { namedExports: { auth: async () => web.session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const DAY = 24 * 60 * 60_000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

test('scanner API: a pairing ends by itself, and the activity log names the scanner', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, signIn } = fx
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const adjustments = await import('../../app/api/mobile/v1/adjustments/route.ts')
  const operator = await import('../../app/api/mobile/v1/operator/route.ts')
  const actions = await import('../../app/actions/mobile-devices.ts')
  const { getActivityLogs } = await import('../../app/actions/activity-log.ts')
  const { logActivity } = await import('../../lib/activity-log.ts')

  const startedAt = new Date()
  const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged`, direction: 'BOTH' } })
  const from = await mkWarehouse('from')
  const to = await mkWarehouse('to')
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { createdAt: { gte: startedAt } } })
    await fx.restore()
  })

  const webAdmin = (user: { id: string; email: string; name: string }) => {
    web.session = {
      user: { id: user.id, email: user.email, name: user.name, role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: Math.floor(Date.now() / 1000) },
    }
  }
  const age = (deviceId: string, createdAt: Date, lastSeenAt: Date | null) => db.mobileDevice.update({ where: { id: deviceId }, data: { createdAt, lastSeenAt } })
  const seen = async (deviceId: string) => (await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).lastSeenAt
  const entries = (deviceId: string) => db.activityLog.findMany({
    where: { metadata: { path: ['scanner', 'deviceId'], equals: deviceId } }, orderBy: { createdAt: 'asc' },
  })

  await t.test('expired: 401 and lastSeenAt stays; 29 days unused works; the page says why and can still revoke', async () => {
    const unused = await mkDevice()
    const old = await mkDevice()
    const fine = await mkDevice()
    const lastSeen = daysAgo(31)
    await age(unused.deviceId, daysAgo(100), lastSeen)
    await age(old.deviceId, daysAgo(366), daysAgo(1))
    await age(fine.deviceId, daysAgo(100), daysAgo(29))

    for (const device of [unused, old]) {
      const before = await seen(device.deviceId)
      const res = await call(meta.GET, device.token)
      assert.deepEqual([res.status, res.body.error.code], [401, 'unauthorized'])
      assert.equal((await seen(device.deviceId))?.getTime(), before?.getTime())
    }
    // A write, which could otherwise be acknowledged as committed, is refused alike.
    const write = await call(moves.POST, unused.token, { body: { requestId: randomUUID(), productId: 'x', qty: 1, fromWarehouseId: from.id, toWarehouseId: to.id } })
    assert.equal(write.status, 401)
    assert.equal((await seen(unused.deviceId))?.getTime(), lastSeen.getTime())

    webAdmin(unused.user)
    try {
      const listed = async () => new Map((await actions.listMobileDevices()).map((d) => [d.id, d]))
      let rows = await listed()
      assert.deepEqual([rows.get(unused.deviceId)!.expiry, rows.get(old.deviceId)!.expiry], ['unused', 'too_old'])
      assert.deepEqual([rows.get(fine.deviceId)!.expiry, rows.get(fine.deviceId)!.idle], ['active', true])

      assert.equal((await call(meta.GET, fine.token)).status, 200)
      assert.ok((await seen(fine.deviceId))!.getTime() > daysAgo(1).getTime())
      rows = await listed()
      assert.equal(rows.get(fine.deviceId)!.idle, false)

      assert.deepEqual(await actions.revokeMobileDevice(unused.deviceId), { ok: true })
      assert.ok((await db.mobileDevice.findUniqueOrThrow({ where: { id: unused.deviceId } })).revokedAt)
    } finally {
      web.session = null
    }
  })

  await t.test('every entry of a scanner request names the scanner and whether anybody was signed in', async () => {
    const device = await mkDevice({ suffix: 'Jan' })
    await db.user.update({ where: { id: device.user.id }, data: { mobilePinHash: await bcrypt.hash('274953', 4) } })
    const product = await mkProduct('audit', { warehouseId: from.id, qty: 5 })
    const scanner = (signedIn: boolean) => ({ deviceId: device.deviceId, deviceName: `${run}-zebra`, operator: signedIn })
    const written = async (since: Date) => db.activityLog.findMany({ where: { createdAt: { gte: since } } })
    const all = (rows: Array<{ metadata: unknown }>, signedIn: boolean) => {
      assert.ok(rows.length > 0)
      for (const row of rows) assert.deepEqual((row.metadata as any)?.scanner, scanner(signedIn), JSON.stringify(row))
    }

    let since = new Date()
    const move = await call(moves.POST, device.token, { body: { requestId: randomUUID(), productId: product.id, qty: 1, fromWarehouseId: from.id, toWarehouseId: to.id } })
    assert.equal(move.status, 200, JSON.stringify(move.body))
    all(await written(since), false)

    since = new Date()
    const signed = await call(operator.POST, device.token, { body: { pin: '274953' } })
    assert.equal(signed.status, 200, JSON.stringify(signed.body))
    all(await written(since), true)

    // A stock change writes its entry straight to the table inside its transaction, not through lib/activity-log.
    since = new Date()
    const change = await call(adjustments.POST, device.token, { body: { requestId: randomUUID(), productId: product.id, warehouseId: from.id, fromQty: 4, toQty: 3, reasonId: reason.id } })
    assert.equal(change.status, 200, JSON.stringify(change.body))
    const rows = await written(since)
    all(rows, true)
    const adjusted = rows.find((row) => row.action === 'adjusted')!
    assert.ok(rows.some((row) => Object.keys(row.metadata as object).length > 1), 'what the entry already carried is kept')

    const kiosk = await mkDevice({ requirePin: false })
    await signIn(kiosk.deviceId, kiosk.user.id)
    since = new Date()
    const scrap = await call(moves.POST, kiosk.token, { body: { requestId: randomUUID(), scrap: true, productId: product.id, qty: 1, fromWarehouseId: from.id, reasonId: reason.id } })
    assert.equal(scrap.status, 200, JSON.stringify(scrap.body))
    const scrapped = await entries(kiosk.deviceId)
    assert.ok(scrapped.some((row) => row.entityType === 'STOCK_ADJUSTMENT'))
    assert.ok(scrapped.every((row) => (row.metadata as any).scanner.operator === false))

    await logActivity({ entityType: 'SYSTEM', action: `${run}-ordinary`, tag: 'system', description: 'ordinary', userId: device.user.id })
    const ordinary = await db.activityLog.findFirstOrThrow({ where: { action: `${run}-ordinary` } })
    assert.equal(ordinary.metadata, null)

    webAdmin(device.user)
    try {
      const found = await getActivityLogs({ search: `${run}-ZEBRA`, pageSize: 200 })
      assert.ok(found.rows.some((row) => row.id === adjusted.id), 'found by the scanner name, whatever its case')
    } finally {
      web.session = null
    }
  })
})
