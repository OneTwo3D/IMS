import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/** The top-bar search against PostgreSQL: exact barcode and number first, wildcards literal, the lists' own filters, and no e-mail address in an answer. */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('top-bar search on a real database', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { globalSearch } = await import('../../lib/shell/global-search.ts')
  const { buildSalesOrderListWhere, buildPurchaseOrderListWhere } = await import('../../lib/domain/lists/order-list-query.ts')
  const { customerListMatches } = await import('../../lib/domain/lists/directory-search.ts')
  const D = (v: string) => new Prisma.Decimal(v)
  // Unique to this run: CI runs every database test in one database.
  const tag = `GS${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const email = `${tag.toLowerCase()}@buyer.example.test`
  const orderIds: string[] = []
  const productIds: string[] = []
  const supplierIds: string[] = []
  const customerIds: string[] = []
  const poIds: string[] = []
  t.after(async () => {
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.supplier.deleteMany({ where: { id: { in: supplierIds } } })
    await db.customer.deleteMany({ where: { id: { in: customerIds } } })
  })

  const order = async (orderNumber: string, extra: { externalOrderNumber?: string; archived?: boolean; customerName?: string; createdAt?: Date } = {}) => {
    const row = await db.salesOrder.create({
      data: {
        orderNumber, status: 'COMPLETED', currency: 'GBP', fxRateToBase: D('1'), subtotalForeign: D('1'), totalForeign: D('1'), subtotalBase: D('1'), taxBase: D('0'), totalBase: D('1'),
        customerName: `${tag} Buyer`, customerEmail: email, ...extra,
      },
      select: { id: true },
    })
    orderIds.push(row.id)
    return row.id
  }
  const product = async (sku: string, name: string, barcode: string | null) => {
    const row = await db.product.create({ data: { sku, name, barcode }, select: { id: true } })
    productIds.push(row.id)
    return row.id
  }

  // The exact order is the oldest and archived: newer orders that merely contain its number must not push it down.
  const exactOrder = await order(`${tag}-T1`, { archived: true, createdAt: new Date('2001-01-01T00:00:00Z') })
  for (let i = 0; i < 6; i++) await order(`${tag}-T1${i}`)
  const shopOrder = await order(`${tag}-IMS`, { externalOrderNumber: `${tag}SHOP77`, customerName: `${tag} <${email}>` })
  const barcode = `${tag}5012345`
  const underscored = await product(`${tag}_A`, `${tag} zzz underscore`, null)
  await product(`${tag}XA`, `${tag} aaa not the underscore`, null)
  const scanned = await product(`${tag}-SCAN`, `${tag} zzz scanned`, barcode)
  await product(`${tag}-OTHER`, `${tag} aaa mentions ${barcode}`, null)
  const supplier = await db.supplier.create({ data: { name: `${tag} Supplies`, currency: 'GBP', email, addressLine1: `${tag} Road` }, select: { id: true } })
  supplierIds.push(supplier.id)
  const po = await db.purchaseOrder.create({
    data: { reference: `${tag}-PO1`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: D('1'), subtotalForeign: D('0'), totalForeign: D('0'), subtotalBase: D('0'), totalBase: D('0') },
    select: { id: true },
  })
  poIds.push(po.id)
  const customer = await db.customer.create({ data: { firstName: `${tag}Ann`, lastName: 'Leeward', company: 'Acme', email, billingAddress: { line1: `${tag} Lane` } }, select: { id: true } })
  customerIds.push(customer.id)

  const group = async (q: string, key: string) => (await globalSearch('ADMIN', q)).find((g) => g.key === key)

  await t.test('an exact order number comes first, archived or not', async () => {
    const found = await group(`${tag.toLowerCase()}-t1`, 'orders')
    assert.equal(found?.hits[0]?.id, exactOrder)
    assert.equal(found?.hits[0]?.exact, true)
    assert.equal(found?.hits.length, 5)
    assert.equal(found?.hits.filter((h) => h.exact).length, 1)
  })

  await t.test('the shop order number finds its order', async () => {
    const found = await group(`${tag}SHOP77`, 'orders')
    assert.deepEqual(found?.hits.map((h) => [h.id, h.exact]), [[shopOrder, true]])
  })

  await t.test('a scanned barcode puts its product first, ahead of a name that mentions it', async () => {
    const groups = await globalSearch('ADMIN', barcode)
    assert.equal(groups[0]?.key, 'products')
    assert.equal(groups[0]?.hits[0]?.id, scanned)
    assert.equal(groups[0]?.hits[0]?.exact, true)
    assert.equal(groups[0]?.hits.length, 2)
  })

  await t.test('an underscore in an exact SKU is a character, not a wildcard', async () => {
    const found = await group(`${tag.toLowerCase()}_a`, 'products')
    assert.deepEqual(found?.hits.filter((h) => h.exact).map((h) => h.id), [underscored])
  })

  await t.test('purchase orders and sales orders are what their lists find', async () => {
    const pos = await db.purchaseOrder.findMany({ where: buildPurchaseOrderListWhere({ q: tag }), select: { id: true } })
    assert.deepEqual((await group(tag, 'purchaseOrders'))?.hits.map((h) => h.id), pos.map((p) => p.id))
    const byEmail = await group(email, 'orders')
    const listed = new Set((await db.salesOrder.findMany({ where: buildSalesOrderListWhere({ q: email }), select: { id: true } })).map((o) => o.id))
    assert.equal(byEmail?.hits.length, 5)
    assert.ok(byEmail?.hits.every((h) => listed.has(h.id)))
  })

  await t.test('a full name finds the customer, as on the customers list', async () => {
    const q = `${tag}ann lee`
    assert.equal(customerListMatches({ fullName: `${tag}Ann Leeward`, email, company: 'Acme' }, q), true)
    assert.deepEqual((await group(q, 'customers'))?.hits.map((h) => h.id), [customer.id])
  })

  await t.test('no answer carries an e-mail address or a postal address', async () => {
    // Searching BY an e-mail address finds records; the answer still does not repeat it (the "see all" link holds what was typed).
    for (const q of [tag, email]) {
      const groups = await globalSearch('ADMIN', q)
      assert.ok(groups.length > 0)
      const shown = JSON.stringify(groups.map((g) => g.hits))
      assert.doesNotMatch(shown, /@|Road|Lane/)
    }
  })

  await t.test('a supplier account gets nothing', async () => {
    assert.deepEqual(await globalSearch('SUPPLIER', tag), [])
  })
})
