import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'

import { checkoutShop } from '../helpers/cart-checkout-fixtures'

/**
 * CHECKOUT STARTS AT THE SAME MOMENT ON A REAL POSTGRES (lib/domain/cart/checkout).
 *
 *   arm 1  two baskets race for the last unit: one starts, one is out_of_stock, one hold (20 times)
 *   arm 2  ten baskets and three units: exactly three start
 *   arm 3  two starts of one basket: one checkout, and both calls answer it (20 times)
 *   arm 4  baskets with the products A,B and B,A at once: no deadlock (20 times)
 *   arm 5  an edit racing a start, the order forced, each in half of the rounds: afterwards no live checkout (20 times)
 *
 * The providers are stand-ins: nothing here reaches a network.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const TIMES = 20
const ONE = '20.63' // one at 13.24 and 3.95 shipping, both with 20% VAT
const BOTH = '36.52' // one of each of two products at 13.24

type Shop = Awaited<ReturnType<typeof checkoutShop>>
let shop: Shop
let startCheckout: typeof import('@/lib/domain/cart/checkout/start').startCheckout

before(async () => {
  if (!RUN) return
  shop = await checkoutShop()
  ;({ startCheckout } = await import('@/lib/domain/cart/checkout/start'))
})
after(async () => {
  if (!RUN) return
  await shop.cleanUp()
  await shop.db.$disconnect()
})

type Basket = Awaited<ReturnType<Shop['basket']>>
const start = (cart: Basket, total = ONE) => startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: total, expectedCurrency: 'GBP', deps: shop.deps(), now: new Date() })
const codes = (results: Awaited<ReturnType<typeof start>>[]) => results.map((result) => (result.ok ? 'ok' : result.code)).sort()
const holds = (productId: string) => shop.db.cartStockHold.findMany({ where: { productId } })
const stocked = async (name: string, quantity: number) => {
  const id = await shop.product(name, { salesPriceBase: '13.24', oversellAllowed: false })
  await shop.stock(id, quantity)
  return id
}

test('arm 1: two baskets racing for the last unit', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const id = await stocked(`last-${i}`, 1)
    const carts = [await shop.basket([{ productId: id, quantity: 1 }]), await shop.basket([{ productId: id, quantity: 1 }])]
    assert.deepEqual(codes(await Promise.all(carts.map((cart) => start(cart)))), ['ok', 'out_of_stock'], `round ${i}`)
    assert.equal((await holds(id)).length, 1, `round ${i}`)
  }
})

test('arm 2: ten baskets, stock three', { skip: !RUN }, async () => {
  const id = await stocked('three', 3)
  const carts = []
  for (let i = 0; i < 10; i += 1) carts.push(await shop.basket([{ productId: id, quantity: 1 }]))
  const results = await Promise.all(carts.map((cart) => start(cart)))
  assert.deepEqual(codes(results), [...Array(3).fill('ok'), ...Array(7).fill('out_of_stock')])
  assert.equal((await holds(id)).length, 3)
})

test('arm 3: two starts on one basket at once', { skip: !RUN }, async () => {
  const id = await stocked('one-basket', 1)
  for (let i = 0; i < TIMES; i += 1) {
    const cart = await shop.basket([{ productId: id, quantity: 1 }])
    const [first, second] = await Promise.all([start(cart), start(cart)])
    assert.ok(first!.ok && second!.ok, `round ${i}: ${JSON.stringify([first, second])}`)
    assert.equal(first.checkout.id, second.checkout.id)
    assert.deepEqual([first.resumed, second.resumed].sort(), [false, true])
    const rows = await shop.checkouts(cart.id)
    assert.deepEqual([rows.length, rows[0]!.holds.length], [1, 1])
    await shop.db.cartCheckout.deleteMany({ where: { cartId: cart.id } })
  }
})

test('arm 4: two baskets with the same two products in opposite order', { skip: !RUN }, async () => {
  const a = await stocked('a', 100)
  const b = await stocked('b', 100)
  for (let i = 0; i < TIMES; i += 1) {
    const carts = [
      await shop.basket([{ productId: a, quantity: 1 }, { productId: b, quantity: 1 }]),
      await shop.basket([{ productId: b, quantity: 1 }, { productId: a, quantity: 1 }]),
    ]
    assert.deepEqual(codes(await Promise.all(carts.map((cart) => start(cart, BOTH)))), ['ok', 'ok'], `round ${i}`)
  }
  assert.equal((await holds(a)).length, 2 * TIMES)
})

/** How many sessions of this database wait for a lock. */
const lockWaiters = async () => Number((await shop.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!.n)

async function waitersReach(count: number) {
  for (let i = 0; i < 500; i += 1) {
    if (await lockWaiters() >= count) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`never ${count} sessions waiting for a lock`)
}

/**
 * Runs both while a third transaction holds the basket's row: `first` is queued for the row before `second` is started, and Postgres serves them in
 * that order, so the order is chosen and both are still in flight together.
 */
async function queuedOnTheBasket<A, B>(cartId: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const held = new Promise<void>((resolve) => { locked = resolve })
  const holder = shop.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${cartId} FOR UPDATE`
    locked()
    await released
  }, { maxWait: 10_000, timeout: 20_000 })
  await held
  let both: Promise<[A, B]>
  try {
    const a = first()
    await waitersReach(1)
    const b = second()
    await waitersReach(2)
    both = Promise.all([a, b])
  } finally {
    release()
    await holder
  }
  return both
}

test('arm 5: an edit racing a start, each order in half of the rounds', { skip: !RUN }, async () => {
  const id = await stocked('raced', 1000)
  for (let i = 0; i < TIMES; i += 1) {
    const cart = await shop.basket([{ productId: id, quantity: 1 }])
    const edit = () => shop.service.replaceCartLines(cart.id, cart.owner, cart.view.version, [{ productId: id, quantity: 2 }])
    const editFirst = i % 2 === 0
    // The start is priced outside the lock either way: with the edit first it has priced the old basket and must notice under the lock.
    const [result, edited] = editFirst
      ? await queuedOnTheBasket(cart.id, edit, () => start(cart)).then(([e, s]) => [s, e] as const)
      : await queuedOnTheBasket(cart.id, () => start(cart), edit)
    assert.ok(edited.ok, `round ${i}: ${JSON.stringify(edited)}`)
    // An edit that came first leaves the start a basket of another total; a start that came first is cancelled by the edit.
    assert.equal(result.ok ? 'started' : result.code, editFirst ? 'total_changed' : 'started', `round ${i}`)
    assert.deepEqual((await shop.checkouts(cart.id)).map((row) => [row.status, row.holds.length]), editFirst ? [] : [['CANCELLED', 0]], `round ${i}`)
  }
})
