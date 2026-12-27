import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

import type { Prisma } from '@/app/generated/prisma/client'
import type { PaymentState } from '@/lib/domain/cart/providers/payment'
import { checkoutShop } from '../helpers/cart-checkout-fixtures'
import { fakePaymentProvider } from '../helpers/cart-payment-fixtures'

/**
 * PAYMENTS AT THE SAME MOMENT AS SOMETHING ELSE, ON A REAL POSTGRES (lib/domain/cart/checkout/pay).
 *
 *   arm 1  two equal notifications at once: one state change (20 times)
 *   arm 2  authorised and failed at once, each order forced: PAID in the end (10 times each)
 *   arm 3  two calls to pay one checkout: both at the provider at once, one payment, one reference, PAID once (20 times); and one after the other
 *   arm 4  paying against the basket's expiry, each order forced
 *   arm 5  paying against the erasure of the person, each order forced
 *   arm 6  money for a failed checkout against a new start of the same basket: at most one live checkout (20 times)
 *   arm 7  the same, with the new start racing the transaction that applies the confirmed money, each order forced (20 times)
 *
 * A notification that contradicts the checkout is confirmed with the provider's `status` before it is applied, so in arms 2 and 6 the provider
 * holds the state it last notified of.
 *
 * The providers are stand-ins: nothing here reaches a network.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const TIMES = 20
const ONE = '20.63' // one at 13.24 and 3.95 shipping, both with 20% VAT

type Shop = Awaited<ReturnType<typeof checkoutShop>>
let shop: Shop
let startCheckout: typeof import('@/lib/domain/cart/checkout/start').startCheckout
let pay: typeof import('@/lib/domain/cart/checkout/pay')
let eraseCartsInTx: typeof import('@/lib/domain/erasure/cart-erasure').eraseCartsInTx
let expireCarts: typeof import('@/lib/domain/cart/basket/expiry').expireCarts
let item = ''

before(async () => {
  if (!RUN) return
  shop = await checkoutShop()
  ;({ startCheckout } = await import('@/lib/domain/cart/checkout/start'))
  pay = await import('@/lib/domain/cart/checkout/pay')
  ;({ eraseCartsInTx } = await import('@/lib/domain/erasure/cart-erasure'))
  ;({ expireCarts } = await import('@/lib/domain/cart/basket/expiry'))
  item = await shop.product('paid', { salesPriceBase: '13.24' })
  await shop.stock(item, 10_000)
})
after(async () => {
  if (!RUN) return
  await shop.cleanUp()
  await shop.db.$disconnect()
})

type Started = { cart: Awaited<ReturnType<Shop['basket']>>; address: string; id: string }
async function started(): Promise<Started> {
  const address = `quillfeather.${randomUUID().slice(0, 12)}@example.test`
  const cart = await shop.basket([{ productId: item, quantity: 1 }], { contact: { name: 'Zebediah Quillfeather', email: address, phone: null } })
  const result = await start(cart)
  assert.ok(result.ok, JSON.stringify(result))
  return { cart, address, id: result.checkout.id }
}
const start = (cart: Started['cart']) => startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: ONE, expectedCurrency: 'GBP', deps: shop.deps(), now: new Date() })
const payNow = (c: Started, provider: ReturnType<typeof fakePaymentProvider>, now = new Date()) => pay.payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now, provider })
const notify = (provider: ReturnType<typeof fakePaymentProvider>, id: string, state: PaymentState) =>
  pay.applyPaymentNotification(provider, { headers: new Headers({ 'x-fake-signature': 'good' }), rawBody: Buffer.from(JSON.stringify({ reference: `fake_${id}`, state, amount: ONE, currency: 'GBP' })) }, new Date())
const row = (id: string) => shop.db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { holds: true } })
async function pending() {
  const c = await started()
  const provider = fakePaymentProvider('pending')
  await payNow(c, provider)
  return { ...c, provider }
}

test('arm 1: the same notification twice at once', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const c = await pending()
    const stamps = () => shop.db.$queryRaw<{ xmin: string }[]>`SELECT xmin::text AS "xmin" FROM "cart_checkouts" WHERE "id" = ${c.id}`
    const send = () => notify(c.provider, c.id, 'authorised')
    assert.deepEqual(await inOrder(c.cart.id, send, send), [{ status: 200 }, { status: 200 }], `round ${i}`)
    const after = await row(c.id)
    assert.deepEqual([after.status, after.lastErrorCode, after.needsAttentionAt], ['PAID', null, null], `round ${i}`)
    // A further one writes nothing at all.
    const written = await stamps()
    await notify(c.provider, c.id, 'authorised')
    assert.deepEqual(await stamps(), written)
  }
})

test('arm 2: authorised and failed at once', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const c = await pending()
    const authorisedFirst = i % 2 === 0
    const [first, second]: PaymentState[] = authorisedFirst ? ['authorised', 'failed'] : ['failed', 'authorised']
    c.provider.set(`fake_${c.id}`, second!)
    await inOrder(c.cart.id, () => notify(c.provider, c.id, first!), () => notify(c.provider, c.id, second!))
    const after = await row(c.id)
    // Failed after paid is a reversal; authorised after failed is late money for an unchanged basket.
    assert.deepEqual([after.status, after.paidAt !== null, after.lastErrorCode], ['PAID', true, authorisedFirst ? 'payment_reversed' : null], `round ${i}`)
  }
})

test('arm 3: two calls to pay one checkout at once', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const c = await started()
    const provider = fakePaymentProvider()
    const at = [new Date(), new Date(Date.now() + 1)]
    // Neither is answered by the provider before both have asked it: so both passed the first transaction while nothing was applied yet. The order in
    // which two waiters get a row would not ensure that: the first can take the row again, to apply, before the second has had it at all.
    let asked = 0
    let open!: () => void
    const bothAsked = new Promise<void>((resolve) => { open = resolve })
    const start = provider.start
    provider.start = async (request) => {
      asked += 1
      if (asked === 2) open()
      await bothAsked
      return start(request)
    }
    // A call that ends without having asked opens the gate, so that the other is not left waiting and the assertions say what happened.
    const results = await Promise.all(at.map((instant) => payNow(c, provider, instant).finally(open)))
    const paid = { ok: true, status: 'PAID', redirectUrl: null }
    assert.deepEqual(results, [paid, paid], `round ${i}`)
    const after = await row(c.id)
    assert.deepEqual([provider.starts.length, provider.payments(), after.status, after.paymentReference, after.lastErrorCode], [2, 1, 'PAID', `fake_${c.id}`, null], `round ${i}`)
    // Set once, by whichever applied first, and left by everything after.
    assert.ok(at.some((instant) => instant.getTime() === after.paidAt?.getTime()), `round ${i}`)
    await notify(provider, c.id, 'authorised')
    assert.deepEqual((await row(c.id)).paidAt, after.paidAt, `round ${i}`)
  }
})

test('arm 3: a second call to pay after the first applied its result asks nobody', { skip: !RUN }, async () => {
  const c = await started()
  const provider = fakePaymentProvider()
  const at = new Date()
  assert.deepEqual(await payNow(c, provider, at), { ok: true, status: 'PAID', redirectUrl: null })
  const second = await payNow(c, provider, new Date(at.getTime() + 1))
  assert.deepEqual(second.ok ? second : [second.code, second.details], ['already_paid', { checkoutId: c.id }])
  const after = await row(c.id)
  assert.deepEqual([provider.starts.length, provider.asked.length, provider.payments(), after.status, after.paidAt?.getTime()], [1, 0, 1, 'PAID', at.getTime()])
})

/** How many sessions of this database are waiting for a lock. */
async function waiting() {
  const [counted] = await shop.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
  return Number(counted!.n)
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
  let held!: () => void
  const isHeld = new Promise<void>((resolve) => { held = resolve })
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  const holder = shop.db.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${cartId} FOR UPDATE`
    held()
    await released
  }, { timeout: 30_000 })
  await isHeld
  const a = first()
  await until(1)
  const b = second()
  await until(2)
  release()
  await holder
  return Promise.all([a, b])
}

for (const payFirst of [true, false]) {
  test(`arm 4: ${payFirst ? 'paying first, the expiry leaves the basket' : 'the expiry first, nothing is paid and nobody is asked'}`, { skip: !RUN }, async () => {
    const c = await started()
    const ends = new Date(Date.now() + 5 * 60_000)
    await shop.db.cart.update({ where: { id: c.cart.id }, data: { expiresAt: ends } })
    await shop.db.cartCheckout.update({ where: { id: c.id }, data: { holdExpiresAt: ends } })
    const provider = fakePaymentProvider()
    // The payment is a second before the end, the expiry job a second after it.
    const paying = () => payNow(c, provider, new Date(ends.getTime() - 1000))
    const expiring = () => expireCarts(new Date(ends.getTime() + 1000))
    const [result, expiry] = payFirst
      ? await inOrder(c.cart.id, paying, expiring)
      : await inOrder(c.cart.id, expiring, paying).then(([e, p]) => [p, e] as const)
    const cart = await shop.db.cart.findUniqueOrThrow({ where: { id: c.cart.id } })
    if (payFirst) {
      assert.deepEqual(result, { ok: true, status: 'PAID', redirectUrl: null })
      assert.deepEqual([cart.status, expiry.failed, (await row(c.id)).status], ['ACTIVE', 0, 'PAID'])
      assert.ok((await row(c.id)).frozenInput)
    } else {
      assert.deepEqual([result.ok, !result.ok && result.code], [false, 'expired'])
      assert.deepEqual([cart.status, (await row(c.id)).status, provider.calls()], ['EXPIRED', 'EXPIRED', 0])
    }
  })

  test(`arm 5: ${payFirst ? 'paying first, the erasure is refused' : 'the erasure first, nothing is paid and nobody is asked'}`, { skip: !RUN }, async () => {
    const c = await started()
    const provider = fakePaymentProvider('pending')
    const paying = () => payNow(c, provider)
    const erasing = () => shop.db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [c.address] }), { timeout: 30_000 })
    const [result, erasure] = payFirst
      ? await inOrder(c.cart.id, paying, erasing)
      : await inOrder(c.cart.id, erasing, paying).then(([e, p]) => [p, e] as const)
    if (payFirst) {
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(erasure.code, 'webshop_payment_open')
      assert.equal((await row(c.id)).status, 'PAYMENT_PENDING')
    } else {
      assert.deepEqual([result.ok, !result.ok && result.code], [false, 'not_found'])
      assert.deepEqual([erasure.cartsErased, provider.calls(), await shop.db.cartCheckout.count({ where: { id: c.id } })], [1, 0, 0])
    }
  })
}

test('arm 6: money for a failed checkout against a new start of its basket', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const c = await pending()
    await notify(c.provider, c.id, 'failed')
    c.provider.set(`fake_${c.id}`, 'authorised')
    // The new start is over before the provider answers, in both orders: so it happens while the money is being confirmed, where no lock is held.
    let finished!: () => void
    const startOver = new Promise<void>((resolve) => { finished = resolve })
    const status = c.provider.status
    c.provider.status = async (reference) => { await startOver; return status(reference) }
    const money = () => notify(c.provider, c.id, 'authorised')
    const again = () => start(c.cart).finally(finished)
    const startFirst = i % 2 === 0
    const [notified, next] = startFirst
      ? await inOrder(c.cart.id, again, money).then(([s, m]) => [m, s] as const)
      : await inOrder(c.cart.id, money, again)
    assert.deepEqual(notified, { status: 200 }, `round ${i}`)
    assert.equal(next.ok ? 'started' : next.code, 'started', `round ${i}`)
    const rows = await shop.checkouts(c.cart.id)
    assert.deepEqual(rows.filter((each) => ['STARTED', 'PAYMENT_PENDING', 'PAID'].includes(each.status)).map((each) => each.id), [c.id], `round ${i}`)
    assert.equal(rows.find((each) => each.id === c.id)!.status, 'PAID')
  }
})

test('arm 7: a new start of the basket against the transaction that applies the confirmed money', { skip: !RUN }, async () => {
  for (let i = 0; i < TIMES; i += 1) {
    const c = await pending()
    await notify(c.provider, c.id, 'failed')
    c.provider.set(`fake_${c.id}`, 'authorised')
    // The notification's first transaction is over and the provider is asked; its answer is held until the second transaction is to run.
    let entered!: () => void
    const asked = new Promise<void>((resolve) => { entered = resolve })
    let answer!: () => void
    const answered = new Promise<void>((resolve) => { answer = resolve })
    const status = c.provider.status
    c.provider.status = async (reference) => { entered(); await answered; return status(reference) }
    const notified = notify(c.provider, c.id, 'authorised')
    await asked
    const money = () => { answer(); return notified }
    const again = () => start(c.cart)
    const startFirst = i % 2 === 0
    const [result, next] = startFirst
      ? await inOrder(c.cart.id, again, money).then(([s, m]) => [m, s] as const)
      : await inOrder(c.cart.id, money, again)
    assert.deepEqual(result, { status: 200 }, `round ${i}`)
    // Started first, the new checkout is cancelled by the money; the money first, the basket takes no further checkout.
    assert.equal(next.ok ? 'started' : next.code, startFirst ? 'started' : 'checkout_in_progress', `round ${i}`)
    const rows = await shop.checkouts(c.cart.id)
    assert.deepEqual(rows.filter((each) => ['STARTED', 'PAYMENT_PENDING', 'PAID'].includes(each.status)).map((each) => each.id), [c.id], `round ${i}`)
    assert.deepEqual([rows.find((each) => each.id === c.id)!.status, rows.find((each) => each.id === c.id)!.lastErrorCode], ['PAID', null], `round ${i}`)
  }
})
