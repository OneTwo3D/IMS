import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE NEW ORDER FORM'S SERVER SIDE against a real Postgres: the customer search (permission, fields, limit) and who can be the sales
 * representative. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/sales-order-form-inputs.test.ts would have been skipped.')
}

const asked: string[] = []
let refuse = false
const session = { user: { id: null, role: 'ADMIN' } }
const gate = async (permission?: string) => {
  asked.push(permission ?? 'internal')
  if (refuse) throw new Error('Forbidden')
  return session
}
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: gate, requireFreshPermission: gate, freshAuthFailureResult: () => null, requireInternalUser: gate, requireAuth: gate, requireRole: gate, requireApiAuth: gate,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  return (await import('../../lib/db')).db
}

test('the customer search needs sales.create, matches name, company, email and postcode, and is capped', { skip }, async () => {
  const db = await load()
  const { searchOrderFormCustomers, getOrderFormCustomer } = await import('../../app/actions/customers')
  const run = randomUUID().slice(0, 8)
  const ada = await db.customer.create({ data: { firstName: `Ada${run}`, lastName: 'Lovelace', company: `Engines ${run}`, email: `ada-${run}@example.test`, shippingAddress: { postcode: `ZZ9 ${run}`, line1: '1 Road' } } })
  const uk = await db.customer.create({ data: { firstName: `Uk${run}`, lastName: 'Post', billingAddress: { postcode: 'XY9 8ZW' } } })
  const gone = await db.customer.create({ data: { firstName: `Ada${run}`, lastName: 'Inactive', active: false } })
  const erased = await db.customer.create({ data: { firstName: `Ada${run}`, lastName: 'Erased', gdprAnonymisedAt: new Date() } })
  await db.customer.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ firstName: `Many${run}`, lastName: `N${i}` })) })
  try {
    refuse = true
    await assert.rejects(searchOrderFormCustomers(run), /Forbidden/)
    await assert.rejects(getOrderFormCustomer(ada.id), /Forbidden/)
    refuse = false
    asked.length = 0
    const ids = async (q: string) => (await searchOrderFormCustomers(q)).map((c) => c.id)
    for (const q of [`ada${run}`, `ada${run} love`, `engines ${run}`, `ada-${run}@`, `zz9 ${run}`]) assert.deepEqual(await ids(q), [ada.id], q)
    assert.deepEqual([...new Set(asked)], ['sales.create'])
    assert.ok((await ids('xy98zw')).includes(uk.id), 'a postcode typed without its space')
    assert.deepEqual(await ids(`%${run}%`), [], 'wildcards are text')
    assert.equal((await ids(`many${run}`)).length, 20)
    assert.ok((await searchOrderFormCustomers('')).length <= 20)
    assert.deepEqual(Object.keys((await searchOrderFormCustomers(`ada${run}`))[0]!).sort(), ['billingAddress', 'company', 'email', 'fullName', 'id', 'orderCount', 'shippingAddress'])
    assert.equal((await getOrderFormCustomer(ada.id))?.id, ada.id)
    assert.equal(await getOrderFormCustomer(gone.id), null)
    assert.equal(await getOrderFormCustomer(erased.id), null)
  } finally {
    await db.customer.updateMany({ where: { OR: [{ firstName: { contains: run } }, { id: uk.id }] }, data: { archived: true } })
  }
})

test('only an active internal user can be named as representative; an order keeps the one it has', { skip }, async () => {
  const db = await load()
  const { getUsers } = await import('../../app/actions/settings')
  const { createSalesOrder, updateSalesOrder, checkSalesOrderDraft } = await import('../../app/actions/sales')
  const { asSalesImport } = await import('../../lib/domain/sales/sales-rep')
  const run = randomUUID().slice(0, 8)
  const user = (name: string, role: 'MANAGER' | 'SUPPLIER', active = true) =>
    db.user.create({ data: { name: `${name} ${run}`, email: `${name}-${run}@example.test`, passwordHash: 'x', role, active } })
  const staff = await user('staff', 'MANAGER')
  const supplier = await user('supplier', 'SUPPLIER')
  const left = await user('left', 'MANAGER', false)
  const product = await db.product.create({ data: { sku: `REP-${run}`, name: `Rep ${run}`, type: 'NON_INVENTORY' } })
  const input = (salesRep: string) => ({ customerName: `Rep ${run}`, currency: 'GBP', shippingForeign: 0, isDraft: true, salesRep, lines: [{ productId: product.id, sku: product.sku, description: 'x', qty: 1, unitPriceForeign: 10 }] })
  const made: string[] = []
  try {
    const offered = (await getUsers()).map((u) => u.id)
    assert.ok(offered.includes(staff.id))
    assert.ok(!offered.includes(supplier.id) && !offered.includes(left.id))

    for (const rep of [supplier.name, left.name, `Nobody ${run}`]) {
      const refused = await createSalesOrder(input(rep) as never)
      assert.equal(refused.success, false, rep)
      assert.match(String(refused.error), /active internal user/)
    }
    const saved = await createSalesOrder(input(staff.name) as never)
    assert.equal(saved.success, true, saved.error)
    made.push(saved.order!.id)

    // The order's rep leaves: the order still saves with them, and cannot be moved to a supplier.
    await db.salesOrder.update({ where: { id: saved.order!.id }, data: { salesRep: left.name } })
    const stamp = async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: saved.order!.id } })).updatedAt.toISOString()
    const kept = await updateSalesOrder(saved.order!.id, input(left.name) as never, await stamp())
    assert.equal(kept.success, true, kept.error)
    const moved = await updateSalesOrder(saved.order!.id, input(supplier.name) as never, await stamp())
    assert.equal(moved.success, false)
    assert.match(String(moved.error), /active internal user/)

    // A CSV import carries history, but never a supplier-portal user.
    assert.equal((await asSalesImport(() => checkSalesOrderDraft(input(left.name) as never))).error, undefined)
    assert.equal((await asSalesImport(() => checkSalesOrderDraft(input(`Nobody ${run}`) as never))).error, undefined)
    assert.match(String((await asSalesImport(() => checkSalesOrderDraft(input(supplier.name) as never))).error), /active internal user/)
  } finally {
    await db.salesOrder.updateMany({ where: { id: { in: made } }, data: { status: 'CANCELLED' } })
    await db.user.updateMany({ where: { id: { in: [staff.id, supplier.id, left.id] } }, data: { active: false } })
  }
})
