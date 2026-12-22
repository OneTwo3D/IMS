import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { after, mock } from 'node:test'
import { randomUUID } from 'node:crypto'
import { config } from 'dotenv'
import * as realRegistryNs from '@/lib/connectors/wms/registry'
import { normalizeMintsoftStockLevels } from '@/lib/connectors/mintsoft/api/normalizers'

/**
 * The stock difference alert, end to end on a real PostgreSQL: the real `runStockSyncForBinding` and the real email outbox drain. Only the
 * Mintsoft transport and the SMTP sender are doubles.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const sent: Array<{ to: string; subject: string; html: string }> = []
let failNextSend = false
mock.module('@/lib/mailer', {
  namedExports: {
    sendEmail: async (mail: { to: string; subject: string; html: string }) => {
      if (failNextSend) {
        failNextSend = false
        return { success: false, error: 'connection refused' }
      }
      sent.push(mail)
      return { success: true }
    },
  },
})

let responseBody: unknown = []
// A leftover user row makes the scratch guard refuse every later test file on this database.
const createdUserIds: string[] = []
after(async () => {
  if (createdUserIds.length === 0) return
  const { db } = await import('@/lib/db')
  await db.emailOutbox.deleteMany({ where: { referenceType: 'WmsStockAlert' } })
  await db.user.deleteMany({ where: { id: { in: createdUserIds } } })
})
mock.module('@/lib/connectors/wms/registry', {
  namedExports: { ...realRegistryNs, getWmsConnector: () => ({ id: 'mintsoft', fetchStockLevels: async () => normalizeMintsoftStockLevels(responseBody) }) },
})

async function seed(recipients: (email: string) => string[]) {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { runStockSyncForBinding } = await import('@/lib/connectors/mintsoft/sync/stock-sync')
  const uid = randomUUID().replace(/-/g, '').slice(0, 12)
  const email = `alerts-${uid}@example.test`
  const user = await db.user.create({ data: { email, name: 'Stock', passwordHash: 'x' }, select: { id: true } })
  createdUserIds.push(user.id)
  const warehouse = await db.warehouse.create({ data: { code: `AL-${uid}`, name: 'alert wh', type: 'STANDARD' }, select: { id: true } })
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: uid, active: true }, select: { id: true } })
  const binding = await db.externalWmsBinding.create({
    data: {
      connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `ext-${uid}`,
      active: true, stockSyncMode: 'NOTIFICATION_ONLY', reportRecipients: recipients(email),
    },
    select: { id: true },
  })
  const productIds: Record<string, string> = {}
  async function product(sku: string, type: 'SIMPLE' | 'KIT' | 'NON_INVENTORY', quantity: number | null) {
    const row = await db.product.create({ data: { sku: `${uid}-${sku}`, name: `product ${sku}`, type, countryOfOrigin: 'CN' }, select: { id: true } })
    productIds[sku] = row.id
    if (quantity != null) await db.stockLevel.create({ data: { productId: row.id, warehouseId: warehouse.id, quantity: String(quantity), reservedQty: '0' } })
  }
  const feed = (rows: Record<string, number>, bundles: string[] = []) => {
    responseBody = Object.entries(rows).map(([sku, qty]) => ({ SKU: `${uid}-${sku}`, Level: qty, TotalStockLevel: qty, Bundle: bundles.includes(sku) }))
  }
  const run = async (status: 'SUCCEEDED' | 'PARTIAL' = 'SUCCEEDED') => {
    const result = await runStockSyncForBinding(binding.id, 'test')
    assert.equal(result.status, status, String(result.skippedReason))
    return result
  }
  const notifications = () => db.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } })
  const mails = () => db.emailOutbox.findMany({ where: { toEmail: email }, orderBy: { createdAt: 'asc' } })
  return { db, uid, email, warehouseId: warehouse.id, bindingId: binding.id, productIds, product, feed, run, notifications, mails }
}

test('one alert for new differences; bundles and untracked products are ignored; unchanged is silent; grown and returned alert again', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('SHORT', 'SIMPLE', 10)
  await t.product('OVER', 'SIMPLE', 0)
  await t.product('KITB', 'KIT', null)
  await t.product('FEE', 'NON_INVENTORY', null)
  const orderId = `${t.uid}-so`
  await t.db.salesOrder.create({
    data: {
      id: orderId, orderNumber: `IMSTEST-${t.uid}`, status: 'PACKING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ id: `${orderId}L`, productId: t.productIds.SHORT, sku: `${t.uid}-SHORT`, description: 'x', qty: 2, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 2, totalBase: 2, cogsBase: 0 }] },
    },
  })
  await t.db.orderAllocation.create({ data: { orderId, lineId: `${orderId}L`, productId: t.productIds.SHORT, warehouseId: t.warehouseId, qty: '2' } })
  const base = { SHORT: 0, OVER: 10, KITB: 7, UNKNOWNBUNDLE: 3, FEE: 99, NEWSKU: 4 }
  const bundles = ['KITB', 'UNKNOWNBUNDLE']

  t.feed(base, bundles)
  await t.run()
  assert.equal((await t.notifications()).length, 0, 'first sighting is silent')
  assert.equal((await t.mails()).length, 0)
  const open = await t.db.wmsStockDiscrepancy.findMany({ where: { warehouseId: t.warehouseId, status: 'OPEN' } })
  assert.deepEqual(open.map((row) => row.sku?.replace(`${t.uid}-`, '')).sort(), ['NEWSKU', 'OVER', 'SHORT'], 'no bundle or non-inventory discrepancy')

  const second = await t.run()
  assert.equal(second.notifiedUsers, 1)
  const [first] = await t.notifications()
  for (const sku of ['SHORT', 'OVER', 'NEWSKU']) assert.ok(first.message.includes(`${t.uid}-${sku} `), sku)
  for (const sku of ['KITB', 'UNKNOWNBUNDLE', 'FEE']) assert.ok(!first.message.includes(sku), sku)
  assert.match(first.message, new RegExp(`IMS 10, Mintsoft 0, difference -10, .*open orders: IMSTEST-${t.uid} x2\\.`))
  assert.match(first.message, /Possible mis-booking/)
  assert.equal((await t.mails()).length, 1)

  await t.run()
  assert.equal((await t.notifications()).length, 1, 'unchanged')
  assert.equal((await t.mails()).length, 1)

  t.feed({ ...base, OVER: 12 }, bundles)
  await t.run()
  const grown = (await t.notifications())[1]
  assert.match(grown.message, /difference \+12 \(was \+10\)/)
  assert.ok(!grown.message.includes(`${t.uid}-SHORT `), 'only what changed is listed')

  t.feed({ ...base, OVER: 12, NEWSKU: 0 }, bundles)
  await t.run()
  t.feed({ ...base, OVER: 12 }, bundles)
  await t.run()
  assert.equal((await t.notifications()).length, 2)
  await t.run()
  assert.ok((await t.notifications())[2].message.includes(`${t.uid}-NEWSKU `), 'resolved, then returned')
})

test('noise rows already open are closed with a note, and the backlog of real differences goes out as ONE alert', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('KITB', 'KIT', null)
  await t.product('R1', 'SIMPLE', 5)
  await t.product('R2', 'SIMPLE', 8)
  const firstSeenAt = new Date('2026-01-02T03:00:00Z')
  const row = (sku: string, category: 'MISSING_IN_IMS' | 'QTY_MISMATCH', productId: string | null) => ({
    connector: 'mintsoft', warehouseId: t.warehouseId, productId, sku: `${t.uid}-${sku}`, category, firstSeenAt,
  })
  await t.db.wmsStockDiscrepancy.createMany({
    data: [row('OLD', 'MISSING_IN_IMS', null), row('KITB', 'QTY_MISMATCH', t.productIds.KITB), row('R1', 'QTY_MISMATCH', t.productIds.R1)],
  })
  const feed = { OLD: 0, NEVERSEEN: 0, HELD: 2, KITB: 7, R1: 4, R2: 6 }

  t.feed(feed, ['KITB'])
  await t.run()
  const rows = await t.db.wmsStockDiscrepancy.findMany({ where: { warehouseId: t.warehouseId } })
  const of = (sku: string) => rows.filter((r) => r.sku === `${t.uid}-${sku}`)
  assert.equal(of('OLD')[0].status, 'RESOLVED')
  assert.match(of('OLD')[0].resolvedNote ?? '', /not in IMS and Mintsoft holds none/)
  assert.equal(of('KITB')[0].status, 'RESOLVED')
  assert.match(of('KITB')[0].resolvedNote ?? '', /bundle/)
  assert.equal(of('NEVERSEEN').length, 0)
  assert.equal(of('HELD')[0].status, 'OPEN')
  assert.equal(of('R1')[0].status, 'OPEN')

  await t.run()
  const notifications = await t.notifications()
  assert.equal(notifications.length, 1, 'one alert, not one per SKU')
  assert.equal((await t.mails()).length, 1)
  assert.match(notifications[0].title, /3 SKUs/)
  for (const sku of ['HELD', 'R1', 'R2']) assert.ok(notifications[0].message.includes(`${t.uid}-${sku} `), sku)
  const state = await t.db.wmsStockAlertState.findFirstOrThrow({ where: { warehouseId: t.warehouseId, subjectKey: t.productIds.R1 } })
  assert.deepEqual(state.firstSeenAt, firstSeenAt, 'keeps the date the discrepancy was first seen')
})

test('with no recipients nothing is marked as alerted, and adding one sends it', SKIP, async () => {
  const t = await seed(() => [])
  await t.product('A', 'SIMPLE', 5)
  t.feed({ A: 4 })
  await t.run()
  await t.run()
  const state = await t.db.wmsStockAlertState.findFirstOrThrow({ where: { warehouseId: t.warehouseId } })
  assert.equal(state.consecutiveRuns, 2)
  assert.equal(state.alertedDelta, null)
  assert.equal((await t.mails()).length, 0)
  await t.db.externalWmsBinding.update({ where: { id: t.bindingId }, data: { reportRecipients: [t.email] } })
  await t.run()
  assert.equal((await t.notifications()).length, 1)
  assert.equal((await t.mails()).length, 1)
})

test('a failed write leaves nothing behind and a failed send is retried once, never duplicated', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('A', 'SIMPLE', 5)
  t.feed({ A: 4 })
  await t.run()

  // The outbox insert fails: the notification and the "alerted" mark must roll back with it.
  const name = `alert_fail_${t.uid}`
  await t.db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."toEmail" = '${t.email}' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$`)
  await t.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION ${name}()`)
  try {
    await t.run('PARTIAL') // the run says the alert failed
  } finally {
    await t.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON email_outbox`)
    await t.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
  }
  assert.equal((await t.notifications()).length, 0)
  assert.equal((await t.db.wmsStockAlertState.findFirstOrThrow({ where: { warehouseId: t.warehouseId } })).alertedDelta, null)

  await t.run()
  assert.equal((await t.mails()).length, 1)

  const { processPendingEmailOutbox } = await import('@/lib/email-outbox')
  const mine = () => sent.filter((mail) => mail.to === t.email)
  // Only this row is due: other tests' rows stay out of the drain's way.
  await t.db.emailOutbox.updateMany({ where: { status: 'PENDING', toEmail: { not: t.email } }, data: { availableAt: new Date(Date.now() + 86_400_000) } })
  failNextSend = true
  await processPendingEmailOutbox()
  assert.equal(mine().length, 0)
  assert.equal((await t.mails())[0].status, 'PENDING')
  await t.run()
  assert.equal((await t.mails()).length, 1, 'a later run does not queue it again')
  await t.db.emailOutbox.updateMany({ where: { toEmail: t.email }, data: { availableAt: new Date(0) } })
  await processPendingEmailOutbox()
  await processPendingEmailOutbox()
  assert.equal(mine().length, 1)
  assert.equal((await t.mails())[0].status, 'SENT')
})
