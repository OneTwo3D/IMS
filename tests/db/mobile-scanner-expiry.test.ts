/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER PAIRING EXPIRY, through the real routes against a real database.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const web = { session: null as null | { user: Record<string, unknown> } }
mock.module('@/lib/auth', { namedExports: { auth: async () => web.session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const DAY = 24 * 60 * 60_000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

test('scanner API: a pairing ends by itself', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse } = fx
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const actions = await import('../../app/actions/mobile-devices.ts')

  const from = await mkWarehouse('from')
  const to = await mkWarehouse('to')
  t.after(() => fx.restore())

  const webAdmin = (user: { id: string; email: string; name: string }) => {
    web.session = {
      user: { id: user.id, email: user.email, name: user.name, role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: Math.floor(Date.now() / 1000) },
    }
  }
  const age = (deviceId: string, createdAt: Date, lastSeenAt: Date | null) => db.mobileDevice.update({ where: { id: deviceId }, data: { createdAt, lastSeenAt } })
  const seen = async (deviceId: string) => (await db.mobileDevice.findUniqueOrThrow({ where: { id: deviceId } })).lastSeenAt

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
})
