import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * AGAINST A REAL POSTGRES: a double-postage evaluation that fails after the MERGED repoint is retried by the recovery sweep.
 *
 *   failure after repoint -> the next sweep raises the flag exactly once, then stamps the check
 *   success               -> stamped, never evaluated again (an operator clear stays cleared)
 *   non-qualifying merge  -> stamped, no flag
 *   concurrent sweeps     -> one flag
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
}

test('a failed double-postage evaluation is retried until it completes', { skip }, async (t) => {
  loadEnv()
  const { db } = await import('../../lib/db/index.ts')
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await import('../../lib/domain/wms/double-postage.ts')
  const tag = randomUUID().slice(0, 8)
  const orderIds: string[] = []

  const makeOrder = async (name: string, shipping: string) => {
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `DR-${name}-${tag}`, externalOrderNumber: `DR${name}${tag}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: new Prisma.Decimal('1'),
        subtotalForeign: new Prisma.Decimal('20'), shippingForeign: new Prisma.Decimal(shipping), totalForeign: new Prisma.Decimal('20'),
        subtotalBase: new Prisma.Decimal('20'), shippingBase: new Prisma.Decimal(shipping), taxBase: new Prisma.Decimal('0'), totalBase: new Prisma.Decimal('20'),
      },
      select: { id: true },
    })
    orderIds.push(order.id)
    return order.id
  }
  const makeLink = (orderId: string, externalOrderId: string, state: 'SYNCED' | 'MERGED') =>
    db.wmsOrderPushLink.create({ data: { orderId, connector: 'mintsoft', state, externalOrderId, externalOrderNumber: `${externalOrderId}-NUM` }, select: { id: true } })
  t.after(async () => {
    await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
  })
  const state = (id: string) => db.wmsOrderPushLink.findUniqueOrThrow({ where: { id }, select: { doublePostageAt: true, doublePostageCheckedAt: true } })
  const sweep = () => retryDueDoublePostageChecks('mintsoft', 1000)

  // Merge 1 (qualifies): evaluation FAILS after the repoint.
  const a = await makeOrder('A', '4.95')
  const b = await makeOrder('B', '4.95')
  await makeLink(a, `R1-${tag}`, 'SYNCED')
  const linkB = await makeLink(b, `R1-${tag}`, 'MERGED')
  const failing = new Proxy(db, {
    get: (target, prop, receiver) => (prop === 'salesOrder' ? { findMany: async () => { throw new Error('transient') } } : Reflect.get(target, prop, receiver)),
  }) as unknown as typeof db
  await assert.rejects(raiseDoublePostageForMergedLink(failing, linkB.id))
  const originalError = console.error
  console.error = () => {}
  try { await flagDoublePostageForMergedLink(linkB.id + '-none') } finally { console.error = originalError }
  assert.deepEqual(await state(linkB.id), { doublePostageAt: null, doublePostageCheckedAt: null }, 'the failure left the check due')

  // Merge 2 (does not qualify) and merge 3 (qualifies, evaluated successfully the first time).
  const c = await makeOrder('C', '4.95')
  const d = await makeOrder('D', '0')
  await makeLink(c, `R2-${tag}`, 'SYNCED')
  const linkD = await makeLink(d, `R2-${tag}`, 'MERGED')
  const e = await makeOrder('E', '4.95')
  const f = await makeOrder('F', '4.95')
  await makeLink(e, `R3-${tag}`, 'SYNCED')
  const linkF = await makeLink(f, `R3-${tag}`, 'MERGED')
  assert.equal(await flagDoublePostageForMergedLink(linkF.id), true)
  const stampF = (await state(linkF.id)).doublePostageCheckedAt
  assert.ok(stampF, 'success stamps the check')

  // Two sweeps at once: one flag.
  const [one, two] = await Promise.all([sweep(), sweep()])
  assert.equal(one.raised + two.raised, 1, 'exactly one flag across concurrent sweeps')
  const afterB = await state(linkB.id)
  assert.ok(afterB.doublePostageAt && afterB.doublePostageCheckedAt, 'the failed merge is flagged and stamped')
  const afterD = await state(linkD.id)
  assert.equal(afterD.doublePostageAt, null)
  assert.ok(afterD.doublePostageCheckedAt, 'a non-qualifying merge is stamped with no flag')
  assert.equal((await state(linkF.id)).doublePostageCheckedAt?.getTime(), stampF?.getTime(), 'a completed check is not re-evaluated')

  // Nothing is due any more; an operator clear stays cleared.
  assert.deepEqual(await sweep(), { evaluated: 0, raised: 0, failed: 0 })
  await db.wmsOrderPushLink.updateMany({ where: { id: linkB.id }, data: { doublePostageAt: null, doublePostageDetail: null } })
  assert.equal((await sweep()).raised, 0)
  assert.equal((await state(linkB.id)).doublePostageAt, null)
  assert.equal(await db.wmsOrderPushLink.count({ where: { orderId: { in: orderIds }, doublePostageAt: { not: null } } }), 1, 'only the F flag stands')

  // An operator clears a flag whose check is somehow still due (the pre-fix partial state): clearing closes the check, and the sweep does not re-raise.
  const g = await makeOrder('G', '4.95')
  const h = await makeOrder('H', '4.95')
  await makeLink(g, `R4-${tag}`, 'SYNCED')
  const linkH = await makeLink(h, `R4-${tag}`, 'MERGED')
  await db.wmsOrderPushLink.update({ where: { id: linkH.id }, data: { doublePostageAt: new Date(), doublePostageDetail: 'standing' } }) // flag standing, stamp missing
  await db.wmsOrderPushLink.updateMany({ where: { orderId: h, doublePostageAt: { not: null } }, data: { doublePostageAt: null, doublePostageDetail: null } })
  await db.wmsOrderPushLink.updateMany({ where: { orderId: h, doublePostageCheckedAt: null }, data: { doublePostageCheckedAt: new Date() } }) // what clearDoublePostageFlag now also writes
  assert.equal((await sweep()).raised, 0)
  assert.equal((await state(linkH.id)).doublePostageAt, null, 'a cleared flag is not re-raised')

  // Stale evaluation: a link re-pointed to a non-MERGED state / another warehouse order is neither flagged nor stamped.
  const i = await makeOrder('I', '4.95')
  const j = await makeOrder('J', '4.95')
  await makeLink(i, `R5-${tag}`, 'SYNCED')
  const linkJ = await makeLink(j, `R5-${tag}`, 'MERGED')
  await db.wmsOrderPushLink.update({ where: { id: linkJ.id }, data: { state: 'PENDING_CREATE' } })
  assert.equal(await raiseDoublePostageForMergedLink(db, linkJ.id), false)
  assert.deepEqual(await state(linkJ.id), { doublePostageAt: null, doublePostageCheckedAt: null }, 'a non-MERGED link is left alone')
})
