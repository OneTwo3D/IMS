import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, chmodSync, rmSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE IMS READERS AND THE COMMAND, AGAINST A REAL, MIGRATED POSTGRESQL.
 *
 *   - every section's SQL runs and returns the seeded rows (so a wrong column name is red here, not in production);
 *   - the rig can fail: a write through the very connection the reader uses is REFUSED by the server;
 *   - ONE SNAPSHOT: a row committed by another connection after the read began is invisible to a later section;
 *   - a statement timeout is READ_INCOMPLETE; pg_control_system() answers an account that is not a superuser;
 *   - NO-WRITE PROOF: a whole run of the command (the real invariant report included) leaves every table's rows and
 *     statistics unchanged, and the only network connection it opens is to the database's own host and port.
 *
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const TAG = `RCPK${process.pid}`

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ db }, pgModule, readers, cli] = await Promise.all([
    import('@/lib/db'), import('pg'), import('../../lib/reconciliation-pack/ims-readers.ts'), import('../../scripts/reconciliation-pack.ts'),
  ])
  return { db, pg: pgModule.default, readers, cli }
}

async function withClient<T>(fn: (client: import('pg').Client, pg: typeof import('pg').default) => Promise<T>): Promise<T> {
  const { pg } = await load()
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try { return await fn(client, pg) } finally { await client.end() }
}

const orderIds: string[] = []
type Seed = { warehouseId: string; productId: string; feeId: string; orderId: string; taxRateId: string; ids: { link?: string } }
async function seed(): Promise<Seed> {
  const { db } = await load()
  const warehouse = await db.warehouse.create({ data: { code: `${TAG}W`, name: 'recon warehouse' } })
  const product = await db.product.create({ data: { sku: `${TAG}-A`, name: 'recon a' } })
  const fee = await db.product.create({ data: { sku: `${TAG}-FEE`, name: 'recon fee', type: 'NON_INVENTORY' } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: '5', reservedQty: '1' } })
  await db.stockLevel.create({ data: { productId: fee.id, warehouseId: warehouse.id, quantity: '0', reservedQty: '0' } })
  const order = await db.salesOrder.create({ data: { status: 'PROCESSING', currency: 'GBP', subtotalForeign: '10', totalForeign: '12', subtotalBase: '10', totalBase: '12', externalCreatedAt: new Date('2026-10-05T10:00:00Z') } })
  const shipped = await db.salesOrder.create({ data: { status: 'SHIPPED', currency: 'GBP', subtotalForeign: '1', totalForeign: '1', subtotalBase: '1', totalBase: '1' } })
  orderIds.push(order.id, shipped.id)
  await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `${TAG}101` } })
  const rate = await db.taxRate.create({ data: { name: `${TAG} rate`, rate: '0.2' } })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: `${TAG}t1`, externalName: 'x', externalRatePct: '20', taxRateId: rate.id } })
  for (const [id, status, basis] of [[`${TAG}-s1`, 'SYNCED', null], [`${TAG}-s2`, 'SYNCED', 'OPERATOR_ASSERTION'], [`${TAG}-s3`, 'FAILED', null]] as const) {
    await db.$executeRawUnsafe(`INSERT INTO accounting_sync_logs (id, connector, type, status, "referenceType", "referenceId", "externalTransactionId", settlement_basis, "createdAt") VALUES ($1, 'xero', 'SALES_INVOICE', $2::"AccountingSyncStatus", 'SalesOrder', $3, $4, $5, now())`, id, status, `${id}-ref`, `${id}-doc`, basis)
  }
  await db.$executeRawUnsafe(`INSERT INTO inventory_snapshot_runs (id, "snapshotDate", "stockLevelCount", "snapshotCount", "updatedAt") VALUES ($1, '2026-10-19', 1, 1, now())`, `${TAG}-run`)
  await db.$executeRawUnsafe(`INSERT INTO inventory_snapshots (id, "snapshotDate", "productId", "warehouseId", qty, "valueBase", "unitCostBase") VALUES ($1, '2026-10-19', $2, $3, 5, 12.5, 2.5)`, `${TAG}-snap`, product.id, warehouse.id)
  await db.$executeRawUnsafe(`INSERT INTO accounting_account_balance_snapshots (id, connector, "externalAccountId", "accountCode", "accountName", "balanceDate", currency, "amountForeign", "amountBase", "parserVersion", "updatedAt") VALUES ($1, 'xero', $2, '630', 'Inventory', '2026-10-19', 'GBP', 7, 7, 2, now())`, `${TAG}-bal`, `${TAG}-acct`)
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: TAG } })
  await db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `${TAG}ext`, stockSyncMode: 'NOTIFICATION_ONLY' } })
  await db.wmsProductLink.create({ data: { productId: product.id, connector: 'mintsoft', externalProductId: `${TAG}ext-product` } })
  return { warehouseId: warehouse.id, productId: product.id, feeId: fee.id, orderId: order.id, taxRateId: rate.id, ids: {} }
}

async function cleanup() {
  const { db } = await load()
  await db.$executeRawUnsafe(`DELETE FROM wms_product_links WHERE "externalProductId" LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM external_wms_bindings WHERE "externalWarehouseId" LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM wms_connections WHERE label = '${TAG}'`)
  await db.$executeRawUnsafe(`DELETE FROM accounting_account_balance_snapshots WHERE id LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM inventory_snapshots WHERE id LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM inventory_snapshot_runs WHERE id LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM accounting_sync_logs WHERE id LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM shopping_tax_rate_mappings WHERE "externalTaxRateId" LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM tax_rates WHERE name LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM shopping_order_links WHERE "externalOrderId" LIKE '${TAG}%'`)
  for (const id of orderIds.splice(0)) await db.$executeRawUnsafe(`DELETE FROM sales_orders WHERE id = $1`, id)
  await db.$executeRawUnsafe(`DELETE FROM stock_levels WHERE "productId" IN (SELECT id FROM products WHERE sku LIKE '${TAG}%')`)
  await db.$executeRawUnsafe(`DELETE FROM products WHERE sku LIKE '${TAG}%'`)
  await db.$executeRawUnsafe(`DELETE FROM warehouses WHERE code LIKE '${TAG}%'`)
}

test('[reconciliation pack] every section reads the seeded rows from a real database, in one read-only transaction', { skip: !RUN }, async () => {
  const { readers } = await load()
  try {
    const s = await seed()
    const read = await withClient((client) => readers.readImsSnapshot(client, { sections: [...readers.IMS_SECTIONS], asOf: '2026-10-19', vatWindow: { from: '2026-10-01', toExclusive: '2026-11-01' } }))
    assert.ok(read.ok, JSON.stringify(read))
    if (!read.ok) return
    for (const id of readers.IMS_SECTIONS) assert.ok(read.sections[id]?.ok, `${id}: ${JSON.stringify(read.sections[id])}`)
    const v = <K extends (typeof readers.IMS_SECTIONS)[number]>(id: K) => (read.sections[id] as { ok: true; value: import('../../lib/reconciliation-pack/ims-readers.ts').ImsSectionValues[K] }).value
    assert.match(v('identity').systemIdentifier, /^[0-9]{10,20}$/)
    const stock = v('stock')
    assert.deepEqual(stock.tracked.filter((p) => p.sku.startsWith(TAG)).map((p) => [p.sku, p.warehouseCode, p.quantity, p.reservedQty]), [[`${TAG}-A`, `${TAG}W`, '5.000000', '1.000000']])
    assert.deepEqual(stock.untracked.filter((p) => p.sku.startsWith(TAG)).map((p) => [p.sku, p.productType]), [[`${TAG}-FEE`, 'NON_INVENTORY']])
    assert.deepEqual(v('products').filter((p) => p.sku.startsWith(TAG)).map((p) => p.sku).sort(), [`${TAG}-A`, `${TAG}-FEE`])
    const orders = v('orders')
    assert.ok(orders.every((o) => o.status !== 'SHIPPED'), 'a shipped order is not open')
    const mine = orders.find((o) => o.id === s.orderId)!
    assert.deepEqual([mine.status, mine.currency, mine.totalForeign, mine.externalCreatedAt, mine.externalUpdatedAt, mine.links], ['PROCESSING', 'GBP', '12.0000', '2026-10-05T10:00:00.000Z', null, [{ connector: 'woocommerce', externalOrderId: `${TAG}101` }]])
    assert.ok(v('taxes').mappings.some((m) => m.externalTaxRateId === `${TAG}t1` && m.taxRateId === s.taxRateId))
    assert.ok(v('taxes').rates.some((r) => r.id === s.taxRateId))
    assert.deepEqual(v('xeroSyncLogs').filter((l) => l.id.startsWith(TAG)).map((l) => l.id), [`${TAG}-s1`], 'only connector-confirmed rows: not an operator assertion, not a failure')
    const snaps = v('snapshots')
    assert.deepEqual(snaps.run, { stockLevelCount: 1, snapshotCount: 1 }) // a shared scratch DB may hold others' runs for other dates, never this one
    assert.deepEqual(snaps.values.map((x) => [x.productId, x.qty, x.valueBase, x.valueReplayReliable]), [[s.productId, '5.000000', '12.500000', true]])
    assert.deepEqual(snaps.balances.filter((b) => b.externalAccountId.startsWith(TAG)).map((b) => [b.accountCode, b.currency, b.amountBase]), [['630', 'GBP', '7.000000']])
    assert.deepEqual(v('wmsProductLinks').filter((l) => l.externalProductId.startsWith(TAG)).map((l) => [l.connector, l.productId, l.externalProductId]), [['mintsoft', s.productId, `${TAG}ext-product`]], 'the product link section runs against the real table')
    const binding = v('wmsBindings').find((b) => b.externalWarehouseId === `${TAG}ext`)!
    assert.deepEqual([binding.stockSyncMode, binding.alignmentConfirmed, readers.alignmentState(binding)], ['NOTIFICATION_ONLY', false, 'unconfirmed'])
    assert.ok(['absent', 'unverified', 'verified'].includes(v('boundaries').firstLoad.state))
    // The storefront status section (R9): column names proven against the real tables. The migration seeds the built-in mapping rows.
    const statuses = v('storefrontStatus')
    assert.ok(statuses.configured.length >= 0 && statuses.configured.every((slug) => /^[a-z0-9][a-z0-9_-]*$/.test(slug)))
    assert.ok(/^[a-z0-9][a-z0-9_-]*$/.test(statuses.withdrawal.submitted) && /^[a-z0-9][a-z0-9_-]*$/.test(statuses.withdrawal.approved))
    assert.ok(statuses.mappings.some((m) => m.externalStatus === 'processing' && m.imsStatus === 'PROCESSING'), JSON.stringify(statuses.mappings))
  } finally { await cleanup() }
})

test('[reconciliation pack] the rig can fail: a write over the reader\'s own connection is refused by the server', { skip: !RUN }, async () => {
  const { readers } = await load()
  let refusal: { code?: string; message?: string } | null = null
  await withClient(async (client) => {
    const spy = { async query(sql: string, values?: unknown[]) {
      if (/pg_control_system/.test(sql) && refusal === null) {
        await client.query('SAVEPOINT rig')
        try { await client.query(`INSERT INTO settings (key, value, "updatedAt") VALUES ('${TAG}', 'x', now())`); refusal = {} } catch (error) { refusal = error as { code?: string } }
        await client.query('ROLLBACK TO SAVEPOINT rig')
      }
      return client.query(sql, values)
    } }
    const read = await readers.readImsSnapshot(spy, { sections: ['identity'] })
    assert.ok(read.ok)
  })
  assert.equal(refusal!.code, '25006', 'read-only transaction: the server refused the INSERT')
  const left = await withClient((client) => client.query(`SELECT 1 FROM settings WHERE key = '${TAG}'`))
  assert.equal(left.rowCount, 0)
})

test('[reconciliation pack] ONE snapshot: a row another connection commits after the read began is invisible to a later section', { skip: !RUN }, async () => {
  const { readers, db } = await load()
  try {
    let injected = false
    await withClient(async (client) => {
      const spy = { async query(sql: string, values?: unknown[]) {
        // After the stock section has been read, another connection commits a new product.
        if (!injected && /FROM products\b/.test(sql) && !/stock_levels/.test(sql)) {
          injected = true
          await db.product.create({ data: { sku: `${TAG}-LATE`, name: 'late' } })
        }
        return client.query(sql, values)
      } }
      const read = await readers.readImsSnapshot(spy, { sections: ['products'] })
      assert.ok(read.ok && read.sections.products!.ok)
      if (read.ok && read.sections.products!.ok) assert.ok(!read.sections.products!.value.some((p) => p.sku === `${TAG}-LATE`), 'the late row is outside the snapshot')
    })
    assert.ok(injected, 'precondition: the concurrent commit happened during the read')
    const after = await withClient((client) => readers.readImsSnapshot(client, { sections: ['products'] }))
    assert.ok(after.ok && after.sections.products!.ok && after.sections.products!.value.some((p) => p.sku === `${TAG}-LATE`), 'a read that begins afterwards sees it (the rig can fail)')
  } finally { await cleanup() }
})

test('[reconciliation pack] a real statement timeout is READ_INCOMPLETE and the transaction is gone', { skip: !RUN }, async () => {
  const { readers } = await load()
  await withClient(async (client) => {
    const slow = { query: (sql: string, values?: unknown[]) => client.query(/pg_control_system/.test(sql) ? 'SELECT pg_sleep(2)' : sql, values) }
    assert.deepEqual(await readers.readImsSnapshot(slow, { sections: ['identity'], statementTimeoutMs: 50 }), { ok: false, reason: 'READ_INCOMPLETE' })
    const state = await client.query(`SELECT current_setting('transaction_read_only') AS ro, now() = statement_timestamp() AS fresh`)
    assert.equal(state.rows[0].ro, 'off', 'rolled back: the connection is back to an ordinary session')
  })
})

test('[reconciliation pack] pg_control_system() answers an account that is not a superuser', { skip: !RUN }, async () => {
  const { readers } = await load()
  const role = `rcpk_probe_${process.pid}`
  await withClient(async (admin, pg) => {
    const sup = await admin.query(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`)
    if (sup.rows[0].rolsuper !== true) return // the account running the tier is already unprivileged: the other tests prove it
    const password = randomBytes(12).toString('hex') // random, used once, for a role dropped below
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER PASSWORD '${password}'`)
    try {
      const url = new URL(process.env.DATABASE_URL!)
      url.username = role; url.password = password
      const probe = new pg.Client({ connectionString: url.toString() })
      await probe.connect()
      try {
        const read = await readers.readImsSnapshot(probe, { sections: ['identity'] })
        assert.ok(read.ok && read.sections.identity!.ok, JSON.stringify(read))
      } finally { await probe.end() }
    } finally { await admin.query(`DROP ROLE ${role}`) }
  })
})

// Rows of this test carry their own prefix, so the sections test above (which counts only rows starting with TAG) is unaffected.
const XP = `RCXP${process.pid}`

const VP = `RCVR${process.pid}`
test('[reconciliation pack] the vat section reads the sales tax per month and rate from the real tables: invoice-instant bounds, cancelled and archived left out, the Xero report types, the shipping account and the foreign order rates (column names proven)', { skip: !RUN }, async () => {
  const { readers, db } = await load()
  const sql = (text: string, ...values: unknown[]) => db.$executeRawUnsafe(text, ...values)
  const savedShipping = await withClient((client) => client.query(`SELECT value FROM settings WHERE key = 'xero_shipping_account'`))
  const order = async (n: string, status: string, invoiced: string | null, tax: string, extra: { archived?: boolean; currency?: string; fx?: string } = {}) => {
    await sql(`INSERT INTO sales_orders (id, status, currency, "fxRateToBase", "subtotalForeign", "totalForeign", "subtotalBase", "totalBase", "invoicedAt", archived, "updatedAt") VALUES ($1, $2::"SalesOrderStatus", $3, $4::numeric, 1, 1, 1, 1, $5::timestamp, $6, now())`, `${VP}-o${n}`, status, extra.currency ?? 'GBP', extra.fx ?? '1', invoiced, extra.archived ?? false)
    await sql(`INSERT INTO sales_order_lines (id, "orderId", description, qty, "unitPriceForeign", "unitPriceBase", "taxRateId", "taxBase", "totalForeign", "totalBase") VALUES ($1, $2, 'x', 1, 1, 1, $3, $4::numeric, 1, 1)`, `${VP}-l${n}`, `${VP}-o${n}`, `${VP}-t`, tax)
  }
  try {
    await sql(`INSERT INTO tax_rates (id, name, rate, accounting_tax_type, "countryCode", reporting_category, "updatedAt") VALUES ($1, 'x', 0.2, 'OUTPUT2', 'GB', 'DOMESTIC', now())`, `${VP}-t`)
    // o3d-oe1b0: the month and the window are LONDON days (BST in September, UTC+1), so the boundary instants below are the London midnights written in UTC:
    // 2026-08-31 23:00:00Z is London 1 September 00:00 (in), 2026-09-30 22:59:59Z is London 30 September 23:59:59 (in), 2026-09-30 23:00:00Z is London 1 October 00:00 (out).
    await order('1', 'PROCESSING', '2026-09-30 22:59:59', '10.50')
    await order('2', 'COMPLETED', '2026-08-31 23:00:00', '4.25')
    await order('3', 'PROCESSING', '2026-09-30 23:00:00', '99')
    await order('4', 'PROCESSING', '2026-08-31 22:59:59.999', '98')
    await order('5', 'CANCELLED', '2026-09-10 10:00:00', '97')
    await order('6', 'PROCESSING', '2026-09-10 10:00:00', '96', { archived: true })
    await order('7', 'PROCESSING', null, '95')
    await order('9', 'PROCESSING', '2026-09-16 10:00:00', '-2.00')
    await order('10', 'PROCESSING', '2026-09-17 10:00:00', '0')
    await order('8', 'PROCESSING', '2026-09-15 10:00:00', '1.00', { currency: 'EUR', fx: '1.2500' })
    await sql(`INSERT INTO shopping_order_links (id, "orderId", connector, "externalOrderId", "updatedAt") VALUES ($1, $2, 'woocommerce', $3, now())`, `${VP}-k8`, `${VP}-o8`, `${VP}-ext8`)
    // The per-rate discount split on EVERY order that has a boundary or status to be judged on: 1 (last second of September, in), 2 (London midnight of 1 September, in), 3 (London midnight of 1 October, out),
    // 4 (the millisecond before London 1 September, out), 5 (CANCELLED, out), 6 (archived, out) and 7 (never invoiced, out). Order 1 also names its default rate, as the item reads it.
    const SPLIT = '[{"taxRateId":"t","accountingTaxType":null,"reverseCharge":false,"rate":0.2,"netForeign":20,"taxForeign":4,"netBase":20,"taxBase":4}]'
    await sql(`UPDATE sales_orders SET "discountAmount" = 26, discount_tax_split = $2::jsonb WHERE id = ANY($1::text[])`, [1, 2, 3, 4, 5, 6, 7].map((n) => `${VP}-o${n}`), SPLIT)
    await sql(`UPDATE sales_orders SET "taxRateName" = 'UK Standard Rate' WHERE id = $1`, `${VP}-o1`)
    await sql(`INSERT INTO settings (key, value, "updatedAt") VALUES ('xero_shipping_account', ' 260 ', now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
    await sql(`INSERT INTO accounting_accounts (id, connector, "externalAccountId", code, name, type, active) VALUES ($1, 'xero', $2, '260', 'Shipping', 'REVENUE', true)`, `${VP}-acc`, `${VP}-acc-ext`)
    const read = await withClient((client) => readers.readImsSnapshot(client, { sections: ['vat'], vatWindow: { from: '2026-09-01', toExclusive: '2026-10-01' } }))
    assert.ok(read.ok, JSON.stringify(read))
    const section = read.sections.vat
    assert.ok(section?.ok, JSON.stringify(section))
    const mine = section.value.sales.filter((row) => row.taxRateId === `${VP}-t`)
    // September, this rate: orders 1, 2, 8, 9 and 10 (10.50 + 4.25 + 1.00 - 2.00 + 0; the negative line is one of 4 non-zero lines, the zero line is not counted as one); the instant bounds are inclusive below and exclusive above, a cancelled, an archived and an un-invoiced order are not in it.
    assert.deepEqual(mine, [{ period: '2026-09', taxRateId: `${VP}-t`, taxBase: '13.7500', lines: 5, nonZeroLines: 4 }])
    // The split is read over the same population (invoice-instant bounds inclusive below and exclusive above, cancelled, archived and un-invoiced left out), as the stored JSON text.
    const splits = section.value.discountSplits.filter((row) => row.orderId.startsWith(VP))
    assert.deepEqual(splits.map((row) => ({ ...row, split: JSON.parse(row.split) })), [
      { period: '2026-09', orderId: `${VP}-o1`, discount: '26.0000', split: JSON.parse(SPLIT), fxRateToBase: '1.00000000', amountsIncludeVat: false, orderRateName: 'UK Standard Rate' },
      { period: '2026-09', orderId: `${VP}-o2`, discount: '26.0000', split: JSON.parse(SPLIT), fxRateToBase: '1.00000000', amountsIncludeVat: false, orderRateName: null },
    ])
    assert.equal(section.value.shippingAccount, '260')
    assert.equal(section.value.shippingAccountInChart, true)
    assert.equal(section.value.baseCurrency, 'GBP')
    assert.deepEqual(section.value.wooFx.filter((row) => row.externalOrderId === `${VP}-ext8`), [{ externalOrderId: `${VP}-ext8`, currency: 'EUR', fxRateToBase: '1.25000000' }])
    assert.ok(section.value.xeroReportTypes.every((row) => typeof row.taxType === 'string'))
  } finally {
    await sql(`DELETE FROM accounting_accounts WHERE id LIKE '${VP}%'`)
    await sql(`DELETE FROM shopping_order_links WHERE id LIKE '${VP}%'`)
    await sql(`DELETE FROM sales_order_lines WHERE id LIKE '${VP}%'`)
    await sql(`DELETE FROM sales_orders WHERE id LIKE '${VP}%'`)
    await sql(`DELETE FROM tax_rates WHERE id LIKE '${VP}%'`)
    if (savedShipping.rows[0]) await sql(`UPDATE settings SET value = $1 WHERE key = 'xero_shipping_account'`, savedShipping.rows[0].value)
    else await sql(`DELETE FROM settings WHERE key = 'xero_shipping_account'`)
  }
})

test('[reconciliation pack] xeroPostings reads the P0 record and every row that could be a write to Xero from the real tables (column names proven)', { skip: !RUN }, async () => {
  const { readers, db } = await load()
  const insert = (id: string, connector: string, type: string, status: string, doc: string | null, extra: { syncedAt?: string; processingStartedAt?: string; createdAt?: string } = {}) =>
    db.$executeRawUnsafe(`INSERT INTO accounting_sync_logs (id, connector, type, status, "referenceType", "referenceId", "externalTransactionId", "syncedAt", "processingStartedAt", "createdAt") VALUES ($1, $2, $3::"AccountingSyncType", $4::"AccountingSyncStatus", 'SalesOrder', $5, $6, $7::timestamp, $8::timestamp, COALESCE($9::timestamp, now()))`,
      id, connector, type, status, `${id}-ref`, doc, extra.syncedAt ?? null, extra.processingStartedAt ?? null, extra.createdAt ?? null)
  const existing = await withClient((client) => client.query(`SELECT count(*)::int AS n FROM first_load_apply_runs`))
  try {
    // The sync-log population: in = SYNCED, PROCESSING, or any row with a document id; out = other connector, nothing sent.
    await insert(`${XP}-synced`, 'xero', 'SALES_INVOICE', 'SYNCED', 'doc1', { syncedAt: '2026-10-05 10:00:00', createdAt: '2026-10-05 09:00:00' })
    await insert(`${XP}-asserted`, 'xero', 'SALES_INVOICE', 'SYNCED', 'doc2', { syncedAt: '2026-10-05 11:00:00', createdAt: '2026-10-05 10:30:00' })
    // Created after the others, but its sync time came from a host clock that was BEHIND: the later creation time is its instant.
    await insert(`${XP}-late-created`, 'xero', 'SALES_INVOICE', 'SYNCED', 'doc5', { syncedAt: '2026-09-15 08:00:00', createdAt: '2026-10-08 08:00:00' })
    await db.$executeRawUnsafe(`UPDATE accounting_sync_logs SET settlement_basis = 'OPERATOR_ASSERTION' WHERE id = $1`, `${XP}-asserted`)
    await insert(`${XP}-processing`, 'xero', 'INVOICE_PDF', 'PROCESSING', null, { processingStartedAt: '2026-10-06 12:00:00', createdAt: '2026-09-01 00:00:00' })
    await insert(`${XP}-failed-with-doc`, 'xero', 'TAX_RATE_SYNC', 'FAILED', 'doc3', { createdAt: '2026-10-07 13:00:00' })
    await insert(`${XP}-pending`, 'xero', 'COGS_JOURNAL', 'PENDING', null)
    await insert(`${XP}-cancelled`, 'xero', 'COGS_JOURNAL', 'CANCELLED', null)
    await insert(`${XP}-other-connector`, 'retired-ledger', 'SALES_INVOICE', 'SYNCED', 'doc4', { syncedAt: '2026-10-05 10:00:00' })

    const none = await withClient((client) => readers.readImsSnapshot(client, { sections: ['xeroPostings'] }))
    assert.ok(none.ok && none.sections.xeroPostings!.ok, JSON.stringify(none))
    if (!none.ok || !none.sections.xeroPostings!.ok) return
    const mine = <T extends { id: string }>(rows: T[]) => rows.filter((r) => r.id.startsWith(XP))
    const value = none.sections.xeroPostings!.value
    assert.deepEqual(mine(value.rows).map((r) => [r.id.slice(XP.length + 1), r.type, r.status, r.at]), [
      ['asserted', 'SALES_INVOICE', 'SYNCED', '2026-10-05T11:00:00.000Z'],
      ['failed-with-doc', 'TAX_RATE_SYNC', 'FAILED', '2026-10-07T13:00:00.000Z'],
      ['late-created', 'SALES_INVOICE', 'SYNCED', '2026-10-08T08:00:00.000Z'],
      ['processing', 'INVOICE_PDF', 'PROCESSING', '2026-10-06T12:00:00.000Z'],
      ['synced', 'SALES_INVOICE', 'SYNCED', '2026-10-05T10:00:00.000Z'],
    ], 'the latest of the sync time, the processing start and the creation time; an operator assertion, a failure with a document id and a PROCESSING row are all kept; other connectors and rows that sent nothing are not')

    if (existing.rows[0].n === 0) {
      // The P0 record: only a VERIFIED run is a recorded P0, and the instant is when the load STARTED (created_at), not when it last changed.
      for (const [status, expected] of [['APPLIED', 'unverified'], ['VERIFIED', 'verified']] as const) {
        await db.$executeRawUnsafe(`DELETE FROM first_load_apply_runs`)
        await db.$executeRawUnsafe(`INSERT INTO first_load_apply_runs (id, singleton, version, manifest_digest, run_id, status, steps, facts, created_at, updated_at) VALUES ($1, true, 1, 'digest', 'run', $2, '{}', '{}', '2026-10-01 09:00:00', '2026-10-02 18:30:00')`, `${XP}-run`, status)
        const read = await withClient((client) => readers.readImsSnapshot(client, { sections: ['xeroPostings'] }))
        assert.ok(read.ok && read.sections.xeroPostings!.ok, JSON.stringify(read))
        if (read.ok && read.sections.xeroPostings!.ok) {
          const p0 = read.sections.xeroPostings!.value.p0
          assert.equal(p0.state, expected)
          if (p0.state === 'verified') assert.equal(p0.startedAt, '2026-10-01T09:00:00.000Z', 'created_at, not updated_at')
        }
      }
    }
  } finally {
    await db.$executeRawUnsafe(`DELETE FROM accounting_sync_logs WHERE id LIKE '${XP}%'`)
    await db.$executeRawUnsafe(`DELETE FROM first_load_apply_runs WHERE id LIKE '${XP}%'`)
  }
})

// [mutation: any branch of the live query widened or narrowed: the live-from split, the SYNCED-without-id rule, the PROCESSING age]
const XL = `RCXL${process.pid}`
test('[reconciliation pack] xeroPostings with a live-from instant reads ONLY the rows that break R10 (Xero live)', { skip: !RUN }, async () => {
  const { readers, db } = await load()
  const insert = (id: string, type: string, status: string, doc: string | null, createdAt: string, extra: { connector?: string; syncedAt?: string; processingStartedAt?: string; payload?: string } = {}) =>
    db.$executeRawUnsafe(`INSERT INTO accounting_sync_logs (id, connector, type, status, "referenceType", "referenceId", "externalTransactionId", "createdAt", "syncedAt", "processingStartedAt", payload) VALUES ($1, $2, $3::"AccountingSyncType", $4::"AccountingSyncStatus", 'SalesOrder', $5, $6, $7::timestamp, $8::timestamp, $9::timestamp, $10::jsonb)`,
      `${XL}-${id}`, extra.connector ?? 'xero', type, status, `${XL}-${id}-ref`, doc, createdAt, extra.syncedAt ?? null, extra.processingStartedAt ?? null, extra.payload ?? null)
  try {
    // The first load started 1 October 09:00, Xero is live from 10 October 00:00, the cycle date is 19 October.
    await db.$executeRawUnsafe(`DELETE FROM first_load_apply_runs`)
    await db.$executeRawUnsafe(`INSERT INTO first_load_apply_runs (id, singleton, version, manifest_digest, run_id, status, steps, facts, created_at, updated_at) VALUES ($1, true, 1, 'digest', 'run', 'VERIFIED', '{}', '{}', '2026-10-01 09:00:00', '2026-10-02 18:30:00')`, `${XL}-run`)
    // Before the live-from instant.
    await insert('held-write', 'SALES_INVOICE', 'SYNCED', 'doc', '2026-10-05 10:00:00')
    await insert('held-row-sent-later', 'SALES_INVOICE', 'SYNCED', 'doc', '2026-10-09 23:00:00', { syncedAt: '2026-10-11 10:00:00' })
    await insert('before-load', 'SALES_INVOICE', 'SYNCED', 'doc', '2026-09-01 10:00:00')
    await insert('held-pending', 'SALES_INVOICE', 'PENDING', null, '2026-10-05 10:00:00')
    // Since it: confirmed.
    await insert('ok-at-boundary', 'SALES_INVOICE', 'SYNCED', 'doc', '2026-10-10 00:00:00')
    await insert('ok-email', 'INVOICE_EMAIL', 'SYNCED', null, '2026-10-12 10:00:00')
    await insert('ok-tax-rate', 'TAX_RATE_SYNC', 'SYNCED', null, '2026-10-12 10:00:00')
    await insert('ok-allocation', 'CREDIT_NOTE_ALLOCATION', 'SYNCED', null, '2026-10-12 10:00:00', { payload: '{"operation":"ALLOCATE"}' })
    await insert('ok-recent-processing', 'SALES_INVOICE', 'PROCESSING', null, '2026-10-12 10:00:00', { processingStartedAt: '2026-10-20 00:00:00' })
    await insert('ok-failed', 'SALES_INVOICE', 'FAILED', null, '2026-10-12 10:00:00')
    await insert('ok-pending', 'SALES_INVOICE', 'PENDING', null, '2026-10-12 10:00:00')
    await insert('ok-other-connector', 'SALES_INVOICE', 'SYNCED', null, '2026-10-12 10:00:00', { connector: 'retired-ledger' })
    // Since it: not confirmed.
    await insert('no-id', 'SALES_INVOICE', 'SYNCED', null, '2026-10-12 10:00:00')
    await insert('blank-id', 'COGS_JOURNAL', 'SYNCED', '  ', '2026-10-12 10:00:00')
    await insert('refund-no-id', 'CREDIT_NOTE_ALLOCATION', 'SYNCED', null, '2026-10-12 10:00:00', { payload: '{"operation":"REFUND_PAYMENT"}' })
    await insert('stuck', 'INVOICE_PDF', 'PROCESSING', null, '2026-10-12 10:00:00', { processingStartedAt: '2026-10-19 23:59:59' })
    await insert('stuck-unclaimed', 'SALES_INVOICE', 'PROCESSING', null, '2026-10-12 10:00:00')
    // The processing start comes from the application's clock, which can lag the database's: the later of the two instants is the row's age.
    await insert('ok-lagging-claim', 'SALES_INVOICE', 'PROCESSING', null, '2026-10-20 00:00:00', { processingStartedAt: '2026-10-19 23:59:00' })
    await insert('stuck-lagging-claim', 'SALES_INVOICE', 'PROCESSING', null, '2026-10-19 23:00:00', { processingStartedAt: '2026-10-19 22:59:00' })

    const read = await withClient((client) => readers.readImsSnapshot(client, { sections: ['xeroPostings'], asOf: '2026-10-19', xeroLiveFrom: '2026-10-10T00:00:00.000Z' }))
    assert.ok(read.ok && read.sections.xeroPostings!.ok, JSON.stringify(read))
    if (!read.ok || !read.sections.xeroPostings!.ok) return
    const value = read.sections.xeroPostings!.value
    assert.equal(value.p0.state, 'verified')
    assert.deepEqual(value.rows.filter((r) => r.id.startsWith(XL)).map((r) => r.id.slice(XL.length + 1)).sort(),
      ['blank-id', 'held-row-sent-later', 'held-write', 'no-id', 'refund-no-id', 'stuck', 'stuck-lagging-claim', 'stuck-unclaimed'])
  } finally {
    await db.$executeRawUnsafe(`DELETE FROM accounting_sync_logs WHERE id LIKE '${XL}%'`)
    await db.$executeRawUnsafe(`DELETE FROM first_load_apply_runs WHERE id LIKE '${XL}%'`)
  }
})
