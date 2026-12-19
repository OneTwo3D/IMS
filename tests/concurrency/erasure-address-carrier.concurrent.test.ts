import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * liveCarrierOutside: is an address that the storefront step is about to send also carried by a LIVE customer outside the erasure (as its email, or as the email of one of its orders)?
 * Matched with lower(btrim(...)) so padded or differently capitalised stored values are found; a guest order, a customer inside the erasure set and an anonymised customer are not hits.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

let mocked = false
async function loadDb() {
  if (!mocked) {
    mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
    mocked = true
  }
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}

test('[erasure address check] padded or differently capitalised carriers outside the erasure are found; guest orders, members and anonymised customers are not', { skip }, async (t) => {
  const db = await loadDb()
  const tag = randomUUID().slice(0, 8)
  const addr = `shared.${tag}@example.test`
  const mkCustomer = (email: string | null, extra: Record<string, unknown> = {}) => db.customer.create({ data: { firstName: 'Carrier', lastName: 'Tester', email, ...extra } as never })
  const mkOrder = (customerId: string | null, customerEmail: string) =>
    db.salesOrder.create({ data: { orderNumber: `CAR-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId, customerName: 'X', customerEmail, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  const member = await mkCustomer(addr)
  const outsiderByEmail = await mkCustomer(`  ${addr.toUpperCase()}  `)
  const outsiderByOrder = await mkCustomer(`other.${tag}@example.test`)
  const orderOfOutsider = await mkOrder(outsiderByOrder.id, ` ${addr.toUpperCase()} `)
  const guestOrder = await mkOrder(null, addr)
  const anonymised = await mkCustomer(null, { gdprAnonymisedAt: new Date() })
  const anonOrder = await mkOrder(anonymised.id, addr)
  const customerIds = [member.id, outsiderByEmail.id, outsiderByOrder.id, anonymised.id]
  t.after(async () => {
    await db.salesOrder.deleteMany({ where: { id: { in: [orderOfOutsider.id, guestOrder.id, anonOrder.id] } } })
    await db.customer.deleteMany({ where: { id: { in: customerIds } } })
  })
  const { liveCarrierOutside } = await import('@/lib/domain/erasure/storefront-erasure')

  // an outside live customer whose stored EMAIL is padded and in other capitals
  assert.deepEqual(await liveCarrierOutside(addr, [member.id]), { found: true, id: outsiderByEmail.id })
  // the same customer inside the erasure set no longer counts; the outside customer's ORDER (padded, other capitals) then does
  assert.deepEqual(await liveCarrierOutside(addr, [member.id, outsiderByEmail.id]), { found: true, id: outsiderByOrder.id })
  // both outsiders inside the set: the guest order (no customer) and the anonymised customer's order are not hits
  assert.deepEqual(await liveCarrierOutside(addr, [member.id, outsiderByEmail.id, outsiderByOrder.id]), { found: false })
  // an unrelated address, and an address padded the other way
  assert.deepEqual(await liveCarrierOutside(`nobody.${tag}@example.test`, []), { found: false })
  assert.deepEqual(await liveCarrierOutside(`  ${addr}  `, [member.id, outsiderByEmail.id, outsiderByOrder.id]), { found: false })
})
