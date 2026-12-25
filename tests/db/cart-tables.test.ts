import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { Prisma } from '../../app/generated/prisma/client'

/**
 * WHAT THE DATABASE HOLDS OF A BASKET (the CHECKs and the cascade of the carts migration). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-tables.test.ts would have been skipped')
}

test('the basket tables in the database', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const RUN = `CART-${process.pid}-${randomUUID().slice(0, 8)}`
  const made: string[] = []
  t.after(async () => {
    await db.cart.deleteMany({ where: { id: { in: made } } })
  })

  let n = 0
  const cart = async (over: Partial<Prisma.CartUncheckedCreateInput> = {}) => {
    const id = `${RUN}-${++n}`
    made.push(id)
    return db.cart.create({ data: { id, guestTokenHash: `${id}-token`, currency: 'GBP', expiresAt: new Date('2027-01-31T00:00:00Z'), ...over } })
  }
  const line = (cartId: string, position: number, over: Partial<Prisma.CartLineUncheckedCreateInput> = {}) =>
    db.cartLine.create({ data: { cartId, productId: 'no-such-product', quantity: 1, position, ...over } })

  await t.test('a new basket is an active, private web basket at version 1, owned by a guest or by a customer', async () => {
    const guest = await cart()
    assert.deepEqual([guest.status, guest.customerType, guest.channel, guest.version, guest.codes], ['ACTIVE', 'private', 'web', 1, []])
    const owned = await cart({ customerId: 'no-such-customer', guestTokenHash: null, channel: 'agent_1-x' })
    assert.deepEqual([owned.customerId, owned.guestTokenHash, owned.channel], ['no-such-customer', null, 'agent_1-x'])
  })

  await t.test('a basket has exactly one owner', async () => {
    await assert.rejects(cart({ guestTokenHash: null }), /carts_one_owner_check/, 'no owner')
    await assert.rejects(cart({ customerId: 'no-such-customer' }), /carts_one_owner_check/, 'two owners')
  })

  await t.test('a customer type is private or business', async () => {
    assert.equal((await cart({ customerType: 'business' })).customerType, 'business')
    for (const customerType of ['', 'Private', 'trade']) await assert.rejects(cart({ customerType }), /carts_customer_type_check/, JSON.stringify(customerType))
  })

  await t.test('the codes of a basket are a list, also where a row is written without them', async () => {
    const id = `${RUN}-raw`
    made.push(id)
    await db.$executeRaw`INSERT INTO "carts" ("id", "guest_token_hash", "currency", "expires_at", "updated_at") VALUES (${id}, ${`${id}-token`}, 'GBP', now(), now())`
    const stored = await db.$queryRaw<{ codes: string[] | null }[]>`SELECT "codes" FROM "carts" WHERE "id" = ${id}`
    assert.deepEqual(stored, [{ codes: [] }])
    await assert.rejects(db.$executeRaw`UPDATE "carts" SET "codes" = NULL WHERE "id" = ${id}`, /codes/)
  })

  await t.test('a channel is a short lower-case word', async () => {
    for (const channel of ['', 'Web', '1web', 'web shop', 'w'.repeat(33), 'web\n']) await assert.rejects(cart({ channel }), /carts_channel_check/, JSON.stringify(channel))
    assert.equal((await cart({ channel: 'w'.repeat(32) })).channel.length, 32)
  })

  await t.test('a quantity is 1 to 9999 and a position is not negative and not taken twice', async () => {
    const { id } = await cart()
    await assert.rejects(line(id, 0, { quantity: 0 }), /cart_lines_quantity_check/)
    await assert.rejects(line(id, 0, { quantity: 10000 }), /cart_lines_quantity_check/)
    await assert.rejects(line(id, -1), /cart_lines_position_check/)
    await line(id, 0, { quantity: 1 })
    await line(id, 1, { quantity: 9999 })
    await assert.rejects(line(id, 1), { code: 'P2002' })
  })

  await t.test('two lines may name one product, one that does not exist, and they go with their basket', async () => {
    const { id } = await cart()
    await line(id, 1, { quantity: 2 })
    await line(id, 0, { quantity: 3 })
    const lines = await db.cartLine.findMany({ where: { cartId: id }, orderBy: { position: 'asc' } })
    assert.deepEqual(lines.map((row) => [row.productId, row.quantity, row.position]), [['no-such-product', 3, 0], ['no-such-product', 2, 1]])
    await db.cart.delete({ where: { id } })
    assert.equal(await db.cartLine.count({ where: { cartId: id } }), 0)
  })
})
