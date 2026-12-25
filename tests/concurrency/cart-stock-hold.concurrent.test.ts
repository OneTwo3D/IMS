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
 *   arm 5  an edit racing a start: afterwards no live checkout, or one of the basket's current version (20 times)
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

test('arm 5: an edit racing a start', { skip: !RUN }, async () => {
  const id = await stocked('raced', 1000)
  const outcomes = new Set<string>()
  for (let i = 0; i < TIMES; i += 1) {
    const cart = await shop.basket([{ productId: id, quantity: 1 }])
    const edit = () => shop.service.replaceCartLines(cart.id, cart.owner, cart.view.version, [{ productId: id, quantity: 2 }])
    // Either goes first: the edit waits a little in every other round, so that both orders happen.
    const [result, edited] = await Promise.all([start(cart), new Promise((resolve) => setTimeout(resolve, i % 2 === 0 ? 0 : i)).then(edit)])
    assert.ok(edited.ok, JSON.stringify(edited))
    const current = (await shop.db.cart.findUniqueOrThrow({ where: { id: cart.id } })).version
    const live = (await shop.checkouts(cart.id)).filter((row) => row.status === 'STARTED')
    for (const row of live) assert.equal(row.cartVersion, current, `round ${i}: ${JSON.stringify(result)}`)
    for (const row of await shop.checkouts(cart.id)) assert.equal(row.holds.length, row.status === 'STARTED' ? 1 : 0, `round ${i}`)
    outcomes.add(result.ok ? 'started' : result.code)
  }
  // An edit that came first leaves the start a basket of another total.
  for (const outcome of outcomes) assert.ok(['started', 'total_changed'].includes(outcome), outcome)
})
