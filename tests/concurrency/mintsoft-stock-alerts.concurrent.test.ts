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

async function seed(recipients: (email: string) => string[], stockSyncMode: 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS' = 'NOTIFICATION_ONLY') {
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
      active: true, stockSyncMode, reportRecipients: recipients(email),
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
  const run = async (status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED' = 'SUCCEEDED') => {
    const result = await runStockSyncForBinding(binding.id, 'test')
    assert.equal(result.status, status, String(result.skippedReason))
    return result
  }
  const notifications = () => db.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } })
  const mails = () => db.emailOutbox.findMany({ where: { toEmail: email }, orderBy: { createdAt: 'asc' } })
  /** Runs `during` with a trigger that runs `body` on every matching row of `table`. */
  const withTrigger = async (table: string, when: string, body: string, during: () => Promise<unknown>) => {
    const name = `alert_fail_${uid}`
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN ${body}; END IF; RETURN NEW; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      await during()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON ${table}`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
  }
  const completing = `NEW."warehouseId" = '${warehouse.id}' AND NEW.status::text IN ('SUCCEEDED', 'PARTIAL')`
  const states = () => db.wmsStockAlertState.findMany({ where: { warehouseId: warehouse.id } })
  return { withTrigger, completing, states, db, uid, email, warehouseId: warehouse.id, bindingId: binding.id, productIds, product, feed, run, notifications, mails }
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

test('the mis-booking hint names the variant of the same product among several equal matches, largest difference first', SKIP, async () => {
  const t = await seed((email) => [email])
  for (const [sku, quantity] of [['V', 1], ['V-01', 0], ['LOOSE', 0], ['BIG', 5]] as const) await t.product(sku, 'SIMPLE', quantity)
  const parent = await t.db.product.create({ data: { sku: `${t.uid}-PARENT`, name: 'parent', type: 'VARIABLE' }, select: { id: true } })
  await t.db.product.updateMany({ where: { id: { in: [t.productIds.V, t.productIds['V-01']] } }, data: { type: 'VARIANT', parentId: parent.id } })

  t.feed({ V: 0, 'V-01': 1, LOOSE: 1, BIG: 0 })
  await t.run()
  await t.run()
  const [alert] = await t.notifications()
  const lines = alert.message.split('\n')
  assert.deepEqual(lines.map((line) => line.split(' ')[0].replace(`${t.uid}-`, '')), ['BIG', 'LOOSE', 'V', 'V-01'])
  assert.ok(lines[2].includes(`and ${t.uid}-V-01 is over by the same quantity`), lines[2])
  assert.ok(lines[3].includes(`and ${t.uid}-V is short by the same quantity`), lines[3])
  for (const line of lines.slice(0, 2)) assert.doesNotMatch(line, /Possible mis-booking/)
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
  await t.withTrigger('email_outbox', `NEW."toEmail" = '${t.email}'`, `RAISE EXCEPTION 'boom'`, async () => {
    const result = await t.run('PARTIAL') // the run says the alert failed
    const job = await t.db.wmsSyncJob.findUniqueOrThrow({ where: { id: result.jobId! } })
    assert.deepEqual([job.status, job.errors], ['PARTIAL', 1])
  })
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

// The completion is the last write of the alert transaction, so refusing it is a failure AFTER every alert row has been written.
for (const [failure, body] of [
  ['the lease is lost', 'RETURN NULL'], // the completion matches no row
  ['the completion write errors', `RAISE EXCEPTION 'boom'`],
] as const) {
  test(`a run that ends FAILED because ${failure} records neither a sighting nor an alert, and the next runs send it once`, SKIP, async () => {
    const t = await seed((email) => [email])
    await t.product('A', 'SIMPLE', 5)
    t.feed({ A: 4 })
    const failRun = () => t.withTrigger('wms_sync_jobs', t.completing, body, async () => {
      const result = await t.run('FAILED')
      const job = await t.db.wmsSyncJob.findUniqueOrThrow({ where: { id: result.jobId! } })
      assert.equal(job.status, 'FAILED')
    })

    await failRun()
    assert.equal((await t.states()).length, 0, 'a failed run is not a sighting')
    await t.run()
    assert.equal((await t.mails()).length, 0, 'still the first completed sighting')

    await failRun()
    assert.deepEqual((await t.states()).map((row) => [row.consecutiveRuns, row.alertedDelta]), [[1, null]])
    assert.equal((await t.notifications()).length, 0)
    assert.equal((await t.mails()).length, 0)

    await t.run()
    await t.run()
    assert.equal((await t.notifications()).length, 1)
    assert.equal((await t.mails()).length, 1)
  })
}

test('a failure after the run and its alert have committed does not report the run FAILED, and nothing is sent twice', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('A', 'SIMPLE', 5)
  t.feed({ A: 4 })
  await t.run()
  await t.withTrigger('external_wms_bindings', `NEW.id = '${t.bindingId}' AND NEW."lastStockSyncStatus" IS NOT NULL`, `RAISE EXCEPTION 'boom'`, async () => {
    await t.run()
  })
  assert.equal((await t.mails()).length, 1)
  await t.run()
  assert.equal((await t.mails()).length, 1)
  assert.equal((await t.notifications()).length, 1)
})

test('a commit whose acknowledgement is lost is re-read and the run is not reported FAILED', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('SHORT', 'SIMPLE', 10)
  t.feed({ SHORT: 0 })
  await t.run()

  const real = t.db.$transaction.bind(t.db) as (...args: unknown[]) => Promise<unknown>
  const original = t.db.$transaction
  let lost = 0
  Object.assign(t.db, {
    $transaction: async (...args: unknown[]) => {
      const result = await real(...args)
      if (lost === 0 && await t.db.wmsStockAlertState.count({ where: { warehouseId: t.warehouseId, alertedAt: { not: null } } }) > 0) {
        lost += 1
        throw new Error('Connection terminated unexpectedly')
      }
      return result
    },
  })
  let result: Awaited<ReturnType<typeof t.run>>
  try {
    result = await t.run('SUCCEEDED')
  } finally {
    Object.assign(t.db, { $transaction: original })
  }
  assert.equal(lost, 1, 'the acknowledgement was dropped')
  assert.equal(result.errors, 0)
  assert.equal(result.notifiedUsers, 1)
  const job = await t.db.wmsSyncJob.findUniqueOrThrow({ where: { id: result.jobId! } })
  assert.deepEqual([job.status, job.errors], ['SUCCEEDED', 0])
  const binding = await t.db.externalWmsBinding.findUniqueOrThrow({ where: { id: t.bindingId } })
  assert.equal(binding.lastStockSyncStatus, 'SUCCEEDED')
  assert.equal((await t.notifications()).length, 1, 'sent once')
  await t.run()
  assert.equal((await t.notifications()).length, 1)
})

test('a failed alert whose PARTIAL completion loses its acknowledgement is still reported PARTIAL', SKIP, async () => {
  const t = await seed((email) => [email])
  await t.product('A', 'SIMPLE', 5)
  t.feed({ A: 4 })
  await t.run()

  const delegate = t.db.wmsSyncJob
  const real = delegate.updateMany
  let lost = 0
  Object.assign(delegate, {
    updateMany: async (args: Parameters<typeof real>[0]) => {
      const result = await real.call(delegate, args)
      if (lost === 0 && args.data.status === 'PARTIAL') {
        lost += 1
        throw new Error('Connection terminated unexpectedly')
      }
      return result
    },
  })
  try {
    await t.withTrigger('email_outbox', `NEW."toEmail" = '${t.email}'`, `RAISE EXCEPTION 'boom'`, async () => {
      const result = await t.run('PARTIAL')
      assert.equal(result.errors, 1)
    })
  } finally {
    Object.assign(delegate, { updateMany: real })
  }
  assert.equal(lost, 1, 'the acknowledgement was dropped')
  const binding = await t.db.externalWmsBinding.findUniqueOrThrow({ where: { id: t.bindingId } })
  assert.equal(binding.lastStockSyncStatus, 'PARTIAL')
})

test('a surplus in an unconfirmed Align To WMS preview that fits an open ASN waits out the receipt grace', SKIP, async () => {
  const t = await seed((email) => [email], 'ALIGN_TO_WMS')
  await t.product('A', 'SIMPLE', 0)
  const sku = `${t.uid}-A`
  const supplier = await t.db.supplier.create({ data: { name: `${t.uid} supplier`, currency: 'GBP' }, select: { id: true } })
  const po = await t.db.purchaseOrder.create({
    data: {
      reference: `PO-${t.uid}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: '1',
      destinationWarehouseId: t.warehouseId, subtotalForeign: 5, subtotalBase: 5, totalForeign: 5, totalBase: 5,
      lines: { create: [{ productId: t.productIds.A, qty: '5', unitCostForeign: '1', unitCostBase: '1', totalForeign: '5', totalBase: '5' }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  await t.db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', externalAsnId: `ASN-${t.uid}`, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: t.warehouseId, status: 'OPEN', lastCallbackAt: new Date(),
      lines: {
        create: [{
          externalAsnLineId: `ASN-${t.uid}-1`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lines[0]!.id, productId: t.productIds.A, sku, expectedQty: '5',
        }],
      },
    },
  })
  t.feed({ A: 5 })

  const first = await t.run()
  assert.equal(first.alignmentPreviews, 1, 'precondition: the difference is a dry-run preview')
  await t.run()
  assert.deepEqual((await t.states()).map((row) => row.consecutiveRuns), [2])
  assert.equal((await t.mails()).length, 0, 'held: the receipt is still expected')

  await t.db.wmsStockAlertState.updateMany({ where: { warehouseId: t.warehouseId }, data: { firstSeenAt: new Date(Date.now() - 25 * 60 * 60_000) } })
  await t.run()
  assert.equal((await t.mails()).length, 1)
  assert.match((await t.notifications())[0].message, new RegExp(`Open ASN ASN-${t.uid} still has 5 pending receipt`))
})
