import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

import type { Prisma } from '@/app/generated/prisma/client'
import { checkoutShop } from '../helpers/cart-checkout-fixtures'

/**
 * BASKET WRITES AGAINST ERASURE AND EXPIRY ON A REAL POSTGRES. A third transaction holds the basket's row, the two contenders are started one after the
 * other and are both seen waiting before the row is let go, so the order in which they get it is the order in which they were started.
 *
 *   arm 1  erasure first: replaceCartLines, updateCart and startCheckout answer not_found
 *   arm 2  the write first: it succeeds, and the erasure then removes what it wrote, a started checkout and its hold included
 *   arm 3  a basket written while the expiry waits for it is judged again and stays
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

type Shop = Awaited<ReturnType<typeof checkoutShop>>
let shop: Shop
let service: typeof import('@/lib/domain/cart/basket/service')
let startCheckout: typeof import('@/lib/domain/cart/checkout/start').startCheckout
let eraseCartsInTx: typeof import('@/lib/domain/erasure/cart-erasure').eraseCartsInTx
let expireCarts: typeof import('@/lib/domain/cart/basket/expiry').expireCarts
let item = ''

before(async () => {
  if (!RUN) return
  shop = await checkoutShop()
  service = shop.service
  ;({ startCheckout } = await import('@/lib/domain/cart/checkout/start'))
  ;({ eraseCartsInTx } = await import('@/lib/domain/erasure/cart-erasure'))
  ;({ expireCarts } = await import('@/lib/domain/cart/basket/expiry'))
  item = await shop.product('erased', { salesPriceBase: '13.24', oversellAllowed: false })
  await shop.stock(item, 100)
})
after(async () => {
  if (!RUN) return
  await shop.cleanUp()
  await shop.db.$disconnect()
})

function gate() {
  let open!: () => void
  const passed = new Promise<void>((resolve) => { open = resolve })
  return { open, passed }
}

/** How many sessions of this database are waiting for a lock. */
async function waiting() {
  const [row] = await shop.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
  return Number(row!.n)
}
async function until(count: number) {
  for (let i = 0; i < 1000; i += 1) {
    if ((await waiting()) >= count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`never saw ${count} sessions waiting for a lock`)
}

/** Holds the basket's row while `first` and then `second` come to wait for it, then lets it go. */
async function inOrder<A, B>(cartId: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const held = gate()
  const release = gate()
  const holder = shop.db.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${cartId} FOR UPDATE`
    held.open()
    await release.passed
  }, { timeout: 30_000 })
  await held.passed
  const a = first()
  await until(1)
  const b = second()
  await until(2)
  release.open()
  await holder
  return Promise.all([a, b])
}

async function basketWithEmail() {
  const address = `quillfeather.${randomUUID().slice(0, 12)}@example.test`
  const cart = await shop.basket([{ productId: item, quantity: 1 }], { contact: { name: 'Zebediah Quillfeather', email: address, phone: null } })
  return { cart, address }
}
const erase = (address: string) => shop.db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [address] }), { timeout: 30_000 })

type Basket = Awaited<ReturnType<Shop['basket']>>
const WRITES: [string, (cart: Basket) => Promise<{ ok: boolean; code?: string }>][] = [
  ['replaceCartLines', (cart) => service.replaceCartLines(cart.id, cart.owner, cart.view.version, [{ productId: item, quantity: 2 }])],
  ['updateCart', (cart) => service.updateCart(cart.id, cart.owner, cart.view.version, { codes: ['SAVE10'] })],
  ['startCheckout', async (cart) => {
    const priced = await service.quoteCart(cart.id, cart.owner, shop.deps(), new Date())
    // Priced before the row is contended for: the start itself prices again and then waits at the lock.
    const total = priced.ok && 'amountDue' in priced.value.quote ? priced.value.quote.amountDue : '20.63'
    return startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: total, expectedCurrency: 'GBP', deps: shop.deps(), now: new Date() })
  }],
]

for (const [name, write] of WRITES) {
  test(`erasure first: ${name} waiting on the basket answers not_found`, { skip: !RUN }, async () => {
    const { cart, address } = await basketWithEmail()
    const [erasure, result] = await inOrder(cart.id, () => erase(address), () => write(cart))
    assert.deepEqual(erasure, { refused: null, code: null, cartsErased: 1 })
    assert.deepEqual([result.ok, result.code], [false, 'not_found'])
    assert.equal(await shop.db.cart.findUnique({ where: { id: cart.id } }), null)
    assert.equal(await shop.db.cartCheckout.count({ where: { cartId: cart.id } }), 0)
    assert.equal(await shop.db.cartStockHold.count({ where: { productId: item } }), 0)
  })

  test(`${name} first: it succeeds and the erasure then removes the basket and what was written`, { skip: !RUN }, async () => {
    const { cart, address } = await basketWithEmail()
    const [result, erasure] = await inOrder(cart.id, () => write(cart), () => erase(address))
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(erasure, { refused: null, code: null, cartsErased: 1 })
    assert.equal(await shop.db.cart.findUnique({ where: { id: cart.id } }), null)
    assert.equal(await shop.db.cartStockHold.count({ where: { productId: item } }), 0)
  })
}

test('a basket written while the expiry waits for it is judged again and stays', { skip: !RUN }, async () => {
  const then = new Date('2001-06-01T12:00:00.000Z')
  const { cart } = await basketWithEmail()
  await shop.db.cart.update({ where: { id: cart.id }, data: { expiresAt: new Date('2001-05-01T00:00:00.000Z') } })
  const held = gate()
  const release = gate()
  const writer = shop.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${cart.id} FOR UPDATE`
    await tx.cart.update({ where: { id: cart.id }, data: { expiresAt: new Date('2001-07-01T00:00:00.000Z') } })
    held.open()
    await release.passed
  }, { timeout: 30_000 })
  await held.passed
  const run = expireCarts(then)
  await until(1)
  release.open()
  await writer
  assert.deepEqual(await run, { expired: 0, deleted: 0, failed: 0, more: false })
  const row = await shop.db.cart.findUniqueOrThrow({ where: { id: cart.id } })
  assert.deepEqual([row.status, row.contactName], ['ACTIVE', 'Zebediah Quillfeather'])
})
