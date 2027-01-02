import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The customer form's duplicate warning and email check, and the supplier page's order list, against a real database.
 * GATED like the other tests/db files (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/customer-supplier-records.test.ts would have been skipped')
}

let role = 'ADMIN'
mock.module('@/lib/auth', { namedExports: { auth: async () => ({ user: { id: null, role, name: 'Test', email: 'test@example.test' } }) } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('customer duplicates and email validation, supplier recent purchase orders', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { createCustomer, updateCustomer, findCustomerDuplicates } = await import('@/app/actions/customers')
  const { getSupplierRecentPurchaseOrders } = await import('@/app/actions/purchase-orders')

  const RUN = randomUUID().slice(0, 8)
  const customerIds: string[] = []
  let supplierId = ''
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { entityId: { in: customerIds } } })
    await db.customer.deleteMany({ where: { id: { in: customerIds } } })
    if (supplierId) {
      await db.purchaseOrder.deleteMany({ where: { supplierId } })
      await db.supplier.delete({ where: { id: supplierId } })
    }
  })
  const mk = async (data: Record<string, unknown>) => {
    const row = await db.customer.create({ data: { firstName: `Ada${RUN}`, lastName: 'Example', ...data }, select: { id: true } })
    customerIds.push(row.id)
    return row.id
  }
  const byEmail = await mk({ email: `Ada_${RUN}@Example.test`, firstName: `Grace${RUN}` })
  const byName = await mk({ billingAddress: { postcode: 'CB1 2AB' } })
  await mk({ email: `adaX${RUN}@example.test`, firstName: `Other${RUN}` }) // "_" must not act as a wildcard
  await mk({ email: `ada_${RUN}@example.test`, firstName: `Gone${RUN}`, gdprAnonymisedAt: new Date() })

  await t.test('finds the same email ignoring case, and the same name with the same postcode', async () => {
    const found = await findCustomerDuplicates({ firstName: ` ada${RUN} `, lastName: 'example', email: `ada_${RUN}@example.test`, shippingAddress: { postcode: 'cb12ab' } })
    assert.deepEqual(found.map((d) => [d.id, d.matchedOn]), [[byEmail, 'email'], [byName, 'name-and-postcode']])
  })

  await t.test('an inactive record is reported as one a new order cannot take', async () => {
    const inactive = await mk({ email: `off_${RUN}@example.test`, firstName: `Off${RUN}`, active: false })
    const found = await findCustomerDuplicates({ firstName: 'X', lastName: 'Y', email: `off_${RUN}@example.test` })
    assert.deepEqual(found.map((d) => [d.id, d.active]), [[inactive, false]])
  })

  await t.test('the same name without a shared postcode is not reported', async () => {
    assert.deepEqual(await findCustomerDuplicates({ firstName: `Ada${RUN}`, lastName: 'Example', billingAddress: { postcode: 'EC1A 1BB' } }), [])
    assert.deepEqual(await findCustomerDuplicates({ firstName: `Ada${RUN}`, lastName: 'Example' }), [])
  })

  await t.test('a supplier login cannot search customers', async () => {
    role = 'SUPPLIER'
    try {
      await assert.rejects(findCustomerDuplicates({ firstName: 'A', email: `ada_${RUN}@example.test` }))
    } finally {
      role = 'ADMIN'
    }
  })

  await t.test('a duplicate is a warning only: creating it still works', async () => {
    const made = await createCustomer({ firstName: `Grace${RUN}`, email: ` ada_${RUN}@example.test ` })
    assert.equal(made.success, true)
    customerIds.push(made.customer!.id)
    assert.equal(made.customer!.email, `ada_${RUN}@example.test`)
  })

  await t.test('create refuses an invalid email', async () => {
    const refused = await createCustomer({ firstName: `Bad${RUN}`, email: 'not-an-email' })
    if (refused.customer) customerIds.push(refused.customer.id)
    assert.equal(refused.success, false)
    assert.equal(await db.customer.count({ where: { firstName: `Bad${RUN}` } }), 0)
  })

  await t.test('update refuses a changed invalid email but saves a record whose stored one is unchanged', async () => {
    const legacy = await mk({ email: 'legacy-not-an-email', firstName: `Legacy${RUN}` })
    assert.equal((await updateCustomer(legacy, { email: 'still@wrong' })).success, false)
    assert.equal((await updateCustomer(legacy, { email: 'legacy-not-an-email', phone: '0123' })).success, true)
    const row = await db.customer.findUniqueOrThrow({ where: { id: legacy }, select: { email: true, phone: true } })
    assert.deepEqual(row, { email: 'legacy-not-an-email', phone: '0123' })
    assert.equal((await updateCustomer(legacy, { email: '' })).success, true)
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: legacy }, select: { email: true } })).email, null)
  })

  await t.test('the supplier page lists only that supplier\'s orders, without costs for a role that may not see them', async () => {
    const supplier = await db.supplier.create({ data: { name: `Records ${RUN}` }, select: { id: true } })
    supplierId = supplier.id
    await db.purchaseOrder.create({ data: { reference: `REC-${RUN}`, supplierId, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 12, subtotalBase: 12, totalForeign: 12, totalBase: 12 } })
    const full = await getSupplierRecentPurchaseOrders(supplierId)
    assert.deepEqual(full.map((po) => [po.reference, po.totalForeign]), [[`REC-${RUN}`, 12]])
    role = 'WAREHOUSE'
    try {
      assert.deepEqual((await getSupplierRecentPurchaseOrders(supplierId)).map((po) => po.totalForeign), [0])
      role = 'SUPPLIER'
      await assert.rejects(getSupplierRecentPurchaseOrders(supplierId))
    } finally {
      role = 'ADMIN'
    }
  })
})
