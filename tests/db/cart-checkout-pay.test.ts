import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import test from 'node:test'

import type { CartOwner } from '@/lib/domain/cart/basket/service'
import type { PaymentProvider, PaymentState } from '@/lib/domain/cart/providers/payment'
import { checkoutShop, couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { fakePaymentProvider } from '../helpers/cart-payment-fixtures'

/** PAYING A CHECKOUT (lib/domain/cart/checkout/pay) against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-pay.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

const MINUTE = 60_000
const TOTAL = '37.69' // two at 13.73 and 3.95 shipping, both with 20% VAT

test('paying a checkout', { skip }, async (t) => {
  const shop = await checkoutShop()
  const { db, service, deps, basket, checkouts, product, stock } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout, resumePayment, applyPaymentNotification } = await import('@/lib/domain/cart/checkout/pay')
  const { readFrozenInput } = await import('@/lib/domain/cart/checkout/support')
  const { testBalanceLedger } = await import('@/lib/domain/cart/providers/balance-ledger')
  const { dummyPaymentProvider, dummyReference, DUMMY_SIGNATURE_HEADER } = await import('@/lib/domain/cart/providers/dummy-payment')
  const { serializeSettingValue } = await import('@/lib/settings-store')

  const orders: string[] = []
  t.after(async () => {
    await db.cartCheckout.updateMany({ where: { salesOrderId: { in: orders } }, data: { salesOrderId: null } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await db.setting.deleteMany({ where: { key: 'cart_dummy_payment_secret' } })
    await db.activityLog.deleteMany({ where: { action: 'cart_payment_foreign_reference' } })
    await shop.cleanUp()
  })

  const item = await product('pay', { salesPriceBase: '13.73' })
  await stock(item, 1000)

  /** A basket with a started checkout. */
  async function started(options: DepsOptions = {}, total = TOTAL, ledger?: ReturnType<typeof testBalanceLedger>, codes: string[] = []) {
    const cart = await basket([{ productId: item, quantity: 2 }], codes.length > 0 ? { codes } : {})
    const result = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: total, expectedCurrency: 'GBP', deps: deps(options), now: new Date(), ledger })
    assert.ok(result.ok, JSON.stringify(result))
    return { cart, id: result.checkout.id }
  }
  type Started = Awaited<ReturnType<typeof started>>
  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { holds: true } })
  const pay = (c: Started, provider: PaymentProvider | null | undefined, more: { now?: Date; clock?: () => Date; providerTimeoutMs?: number; hint?: string; owner?: CartOwner; checkoutId?: string } = {}) =>
    payCheckout({ checkoutId: more.checkoutId ?? c.id, owner: more.owner ?? c.cart.owner, returnUrl: 'https://shop.example.invalid/back', hint: more.hint, now: more.now ?? new Date(), clock: more.clock, providerTimeoutMs: more.providerTimeoutMs, provider })
  const resume = (id: string, provider: PaymentProvider, providerTimeoutMs?: number) => resumePayment({ checkoutId: id, provider, now: new Date(), providerTimeoutMs })
  const waits = (pendingBecause: string, redirectUrl: string | null = null) => ({ ok: true, status: 'PAYMENT_PENDING', redirectUrl, pending: pendingBecause })
  const bytes = (body: object) => Buffer.from(JSON.stringify(body))
  const refusal = (result: Awaited<ReturnType<typeof pay>> | Awaited<ReturnType<typeof resume>>) => (result.ok ? result : [result.code, result.details])
  const provided = (state: PaymentState = 'authorised') => fakePaymentProvider(state)
  /** A notification alone: what the provider answers when asked is left as it is. */
  const send = (provider: PaymentProvider, id: string, state: PaymentState, over: object = {}, providerTimeoutMs?: number) =>
    applyPaymentNotification(provider, fakeNotification({ reference: `fake_${id}`, state, amount: TOTAL, currency: 'GBP', ...over }), new Date(), { providerTimeoutMs })
  /** A notification of a provider that also answers that state when asked. */
  const notify = (provider: PaymentProvider, id: string, state: PaymentState, over: object = {}) => {
    ;(provider as ReturnType<typeof fakePaymentProvider>).set(`fake_${id}`, state, over)
    return send(provider, id, state, over)
  }
  const fakeNotification = (body: object, signature = 'good') => ({ headers: new Headers({ 'x-fake-signature': signature }), rawBody: bytes(body) })
  const flags = async (id: string) => {
    const r = await row(id)
    return [r.status, r.lastErrorCode, r.needsAttentionAt !== null]
  }
  /** A checkout whose payment is under way at the fake provider. */
  async function pending() {
    const c = await started()
    const provider = provided('pending')
    assert.deepEqual(await pay(c, provider), waits('provider', provider.redirect))
    return { ...c, provider }
  }
  async function failed() {
    const c = await pending()
    assert.deepEqual(await notify(c.provider, c.id, 'failed'), { status: 200 })
    return c
  }
  const order = async () => {
    const made = await db.salesOrder.create({ data: { orderNumber: `${shop.RUN}-O${orders.length}`, customerName: 'x', currency: 'GBP', subtotalForeign: 1, subtotalBase: 1, shippingForeign: 0, shippingBase: 0, taxForeign: 0, taxBase: 0, totalForeign: 1, totalBase: 1 } as never, select: { id: true } })
    orders.push(made.id)
    return made.id
  }

  await t.test('authorised marks the checkout PAID with paidAt, provider and reference, and leaves the hold as it was', async () => {
    const c = await started()
    const before = await row(c.id)
    const provider = provided()
    const now = new Date()
    assert.deepEqual(await pay(c, provider, { now }), { ok: true, status: 'PAID', redirectUrl: null })
    const after = await row(c.id)
    assert.deepEqual([after.status, after.paidAt?.getTime(), after.paymentProvider, after.paymentReference, after.lastErrorCode, after.needsAttentionAt], ['PAID', now.getTime(), 'fake', `fake_${c.id}`, null, null])
    assert.deepEqual(after.holds.map((hold) => hold.expiresAt), before.holds.map((hold) => hold.expiresAt))
    assert.equal(after.holdExpiresAt.getTime(), before.holdExpiresAt.getTime())
    assert.deepEqual(provider.starts, [{ checkoutId: c.id, amount: TOTAL, currency: 'GBP', returnUrl: 'https://shop.example.invalid/back', hint: undefined }])
  })

  await t.test('pending marks it PAYMENT_PENDING with the hold kept; failed marks it FAILED, deletes its holds and empties the frozen input', async () => {
    const waiting = await pending()
    const held = await row(waiting.id)
    assert.deepEqual([held.status, held.holds.length, held.paymentReference, held.paidAt], ['PAYMENT_PENDING', 1, `fake_${waiting.id}`, null])
    assert.equal(held.holds[0]!.expiresAt.getTime(), held.holdExpiresAt.getTime())
    const c = await started()
    assert.deepEqual(await pay(c, provided('failed')), { ok: true, status: 'FAILED', redirectUrl: null })
    const after = await row(c.id)
    assert.deepEqual([after.status, after.holds.length, after.frozenInput, after.lastErrorCode], ['FAILED', 0, null, null])
    // A repeated call answers the same and asks nobody.
    const again = provided()
    assert.deepEqual(await pay(c, again), { ok: true, status: 'FAILED', redirectUrl: null })
    assert.equal(again.calls(), 0)
  })

  await t.test('nothing to pay skips the provider', async () => {
    const free: DepsOptions = { coupons: [couponFact(0, 'percent', '100')], shippingNet: '0.00' }
    for (const provider of [provided(), null]) {
      const c = await started(free, '0.00', undefined, ['FREE'])
      assert.deepEqual(await pay(c, provider), { ok: true, status: 'PAID', redirectUrl: null })
      const after = await row(c.id)
      assert.deepEqual([after.status, after.paymentProvider, after.paymentReference, after.paidAt !== null, after.amountDue.toFixed(2)], ['PAID', null, null, true, '0.00'])
      assert.equal(provider?.calls() ?? 0, 0)
    }
  })

  await t.test('no provider configured is payment_not_configured and the checkout stays STARTED', async () => {
    const c = await started()
    for (const provider of [null, undefined]) { // undefined: the settings, which name none
      assert.deepEqual(refusal(await pay(c, provider)), ['payment_not_configured', { reason: 'no_provider' }])
    }
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).paymentProvider], ['STARTED', null])
  })

  await t.test('store credit is refused, whether or not something is left to pay', async () => {
    const ledger = testBalanceLedger({ IMS_INSTANCE_ROLE: 'development' })
    for (const [credit, total] of [['30.00', '7.69'], [TOTAL, '0.00']] as const) {
      const c = await started({ coupons: [couponFact(0, 'store_credit', credit)], balances: [{ index: 0, balance: credit, currency: 'GBP' }] }, total, ledger, ['GIFT'])
      const provider = provided()
      assert.deepEqual(refusal(await pay(c, provider)), ['payment_not_configured', { reason: 'store_credit' }])
      assert.equal(provider.calls(), 0)
      assert.equal((await row(c.id)).status, 'STARTED')
    }
  })

  await t.test('a hint is the dummy provider\'s: another provider is not given it', async () => {
    const c = await started()
    const provider = provided()
    assert.deepEqual(await pay(c, provider, { hint: 'fail' }), { ok: true, status: 'PAID', redirectUrl: null })
    assert.equal(provider.starts[0]!.hint, undefined)
  })

  await t.test('not the caller\'s checkout is not_found', async () => {
    const c = await started()
    const provider = provided()
    for (const more of [{ owner: { kind: 'guest' as const, token: 'f'.repeat(64) } }, { owner: { kind: 'customer' as const, customerId: 'someone' } }, { checkoutId: 'nothing' }, { checkoutId: 'a\u0000b' }]) {
      assert.deepEqual(refusal(await pay(c, provider, more)), ['not_found', {}])
    }
    assert.equal(provider.calls(), 0)
  })

  await t.test('a STARTED checkout past its hold is expired, one behind the basket is stale; neither calls the provider', async () => {
    const provider = provided()
    const code = async (c: Started, more: Parameters<typeof pay>[2] = {}) => {
      const result = await pay(c, provider, more)
      return result.ok ? result.status : result.code
    }
    const late = await started()
    const holdEnds = (await row(late.id)).holdExpiresAt
    // The clock under the locks decides, not the instant the call was made.
    assert.deepEqual(refusal(await pay(late, provider, { clock: () => holdEnds })), ['expired', { holdExpiresAt: holdEnds.toISOString() }])
    assert.equal((await row(late.id)).status, 'STARTED')
    const behind = await started()
    await db.cart.update({ where: { id: behind.cart.id }, data: { version: { increment: 1 } } })
    const version = behind.cart.view.version
    assert.deepEqual(refusal(await pay(behind, provider)), ['stale', { checkoutVersion: version, currentVersion: version + 1 }])
    const cancelled = await started()
    await db.cartCheckout.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } })
    assert.deepEqual(refusal(await pay(cancelled, provider)), ['stale', { checkoutVersion: cancelled.cart.view.version, currentVersion: cancelled.cart.view.version }])
    // What a change of the basket, and a later start, leave of a checkout.
    const edited = await started()
    assert.ok((await service.replaceCartLines(edited.cart.id, edited.cart.owner, edited.cart.view.version, [{ productId: item, quantity: 1 }])).ok)
    assert.equal(await code(edited), 'stale')
    await db.cartCheckout.update({ where: { id: edited.id }, data: { status: 'EXPIRED' } })
    assert.equal(await code(edited), 'expired')
    assert.equal(provider.calls(), 0)
  })

  await t.test('paying a PAID or COMPLETED checkout is already_paid and calls nothing', async () => {
    const c = await started()
    await pay(c, provided())
    const provider = provided()
    for (const data of [{}, { status: 'COMPLETED' as const, salesOrderId: await order() }, { status: 'COMPLETED' as const, salesOrderId: null }]) {
      await db.cartCheckout.update({ where: { id: c.id }, data })
      assert.deepEqual(refusal(await pay(c, provider)), ['already_paid', { checkoutId: c.id }])
    }
    assert.equal(provider.calls(), 0)
  })

  await t.test('the provider is called outside the database transaction, after PAYMENT_PENDING is committed', async () => {
    const c = await started()
    const seen: string[] = []
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => {
      // Another connection: it sees only what is committed, and could not take the locks if they were held.
      seen.push((await row(c.id)).status)
      await db.$transaction([
        db.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE NOWAIT`,
        db.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${c.id} FOR UPDATE NOWAIT`,
      ])
      seen.push('unlocked')
      return inner(request)
    }
    assert.deepEqual(await pay(c, provider), { ok: true, status: 'PAID', redirectUrl: null })
    assert.deepEqual(seen, ['PAYMENT_PENDING', 'unlocked'])
  })

  await t.test('a start that throws leaves PAYMENT_PENDING with provider_unreachable; the next call starts again', async () => {
    const c = await started()
    const provider = provided()
    provider.failing = new Error('card 4242 of Quillfeather')
    assert.deepEqual(await pay(c, provider), waits('provider_unreachable'))
    let after = await row(c.id)
    assert.deepEqual([after.status, after.lastErrorCode, after.paymentReference, after.holds.length, after.frozenInput !== null], ['PAYMENT_PENDING', 'provider_unreachable', null, 1, true])
    provider.failing = null
    // Past the hold, and after a version change: the money may be taken, so neither stops the question.
    assert.deepEqual(await pay(c, provider, { now: new Date(Date.now() + 60 * MINUTE) }), { ok: true, status: 'PAID', redirectUrl: null })
    after = await row(c.id)
    assert.deepEqual([after.status, after.lastErrorCode, provider.starts.length, provider.asked.length], ['PAID', null, 2, 0])
  })

  await t.test('a PAYMENT_PENDING checkout with a reference asks its status, and takes what it says', async () => {
    for (const [state, expected] of [['pending', 'PAYMENT_PENDING'], ['authorised', 'PAID'], ['failed', 'FAILED']] as const) {
      const c = await pending()
      c.provider.set(`fake_${c.id}`, state)
      assert.deepEqual(await pay(c, c.provider), expected === 'PAYMENT_PENDING' ? waits('provider', c.provider.redirect) : { ok: true, status: expected, redirectUrl: null }, state)
      assert.deepEqual([c.provider.starts.length, c.provider.asked], [1, [`fake_${c.id}`]], state)
      assert.equal((await row(c.id)).status, expected)
    }
    const unreachable = await pending()
    unreachable.provider.failing = new Error('down')
    assert.deepEqual(await pay(unreachable, unreachable.provider), waits('provider_unreachable'))
    assert.equal((await row(unreachable.id)).lastErrorCode, 'provider_unreachable')
  })

  await t.test('a status with another amount or currency does not mark the checkout paid', async () => {
    for (const over of [{ amount: '1.00' }, { currency: 'EUR' }]) {
      const c = await pending()
      c.provider.set(`fake_${c.id}`, 'authorised', over)
      assert.deepEqual(await pay(c, c.provider), waits('under_review'))
      assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'payment_mismatch', true])
    }
  })

  await t.test('a pending payment of another provider, or with none set, is left as it is and nobody is asked', async () => {
    const c = await pending()
    const other = { ...provided(), id: 'another' }
    for (const provider of [null, other]) {
      assert.deepEqual(await pay(c, provider), waits('other_provider'))
    }
    assert.equal(other.calls(), 0)
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', null, false])
  })

  await t.test('the same notification twice leaves one state change', async () => {
    const c = await pending()
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
    const once = await row(c.id)
    assert.deepEqual([once.status, once.paidAt !== null], ['PAID', true])
    assert.deepEqual(await notify(c.provider, c.id, 'authorised', { amount: '37.690' }), { status: 200 })
    assert.deepEqual(await row(c.id), once)
  })

  /** A checkout that is paid, at the provider too. */
  async function paidAtProvider() {
    const c = await pending()
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
    c.provider.asked.length = 0
    return c
  }
  /** A checkout whose payment failed, with nothing asked since. */
  async function endedCheckout() {
    const c = await failed()
    c.provider.asked.length = 0
    return c
  }
  /** What the provider answers when asked: a state, a throw, or nothing in time. */
  const answers = (provider: ReturnType<typeof fakePaymentProvider>, id: string, said: PaymentState | 'throws' | 'silent') => {
    provider.failing = said === 'throws' ? new Error('down') : null
    if (said === 'silent') provider.status = () => new Promise<never>(() => {})
    else if (said !== 'throws') provider.set(`fake_${id}`, said)
  }
  const reported = async (id: string) => db.activityLog.count({ where: { action: 'cart_payment_reported', entityId: id } })

  await t.test('a late authorised of an ended checkout is asked about, outside any transaction: failed leaves it ended', async () => {
    const c = await endedCheckout()
    const before = await row(c.id)
    answers(c.provider, c.id, 'failed')
    const status = c.provider.status
    c.provider.status = async (reference) => {
      // Nobody holds the checkout's row while the provider is asked.
      await db.$transaction((tx) => tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${c.id} FOR UPDATE NOWAIT`)
      return status(reference)
    }
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual(c.provider.asked, [`fake_${c.id}`])
    // The `failed` answer leaves its mark, and nothing else.
    assert.deepEqual({ ...(await row(c.id)), updatedAt: before.updatedAt }, before)
  })

  await t.test('a late authorised that the provider confirms is PAID, and its repeat asks nobody', async () => {
    const c = await endedCheckout()
    answers(c.provider, c.id, 'authorised')
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual(await flags(c.id), ['PAID', null, false])
    const once = await row(c.id)
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual([await row(c.id), c.provider.asked.length], [once, 1])
  })

  await t.test('a late authorised that the provider does not confirm is flagged payment_unclear, once however often it comes', async () => {
    for (const said of ['throws', 'silent', 'pending'] as const) {
      const c = await endedCheckout()
      answers(c.provider, c.id, said)
      assert.deepEqual(await send(c.provider, c.id, 'authorised', {}, 50), { status: 200 }, said)
      assert.deepEqual(await flags(c.id), ['FAILED', 'payment_unclear', true], said)
      const flagged = await row(c.id)
      assert.equal(flagged.paidAt, null, said)
      assert.deepEqual(await send(c.provider, c.id, 'authorised', {}, 50), { status: 200 }, said)
      assert.deepEqual([await row(c.id), await reported(c.id)], [flagged, 1], said)
    }
  })

  await t.test('failed for a paid checkout is asked about: authorised does not flag it, failed is payment_reversed', async () => {
    const c = await paidAtProvider()
    const before = await row(c.id)
    answers(c.provider, c.id, 'authorised')
    assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 200 })
    assert.deepEqual([await row(c.id), c.provider.asked.length], [before, 1])
    answers(c.provider, c.id, 'failed')
    assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 200 })
    assert.deepEqual(await flags(c.id), ['PAID', 'payment_reversed', true])
    const flagged = await row(c.id)
    // Flagged already: a repeat has nothing to learn, so it is taken without a question.
    answers(c.provider, c.id, 'throws')
    assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 200 })
    assert.deepEqual([await row(c.id), c.provider.asked.length], [flagged, 2])
  })

  await t.test('failed for a paid checkout that the provider cannot confirm changes nothing and is asked to be sent again: 503', async () => {
    for (const said of ['throws', 'silent', 'pending'] as const) {
      const c = await paidAtProvider()
      const before = await row(c.id)
      const status = c.provider.status
      answers(c.provider, c.id, said)
      assert.deepEqual(await send(c.provider, c.id, 'failed', {}, 50), { status: 503 }, said)
      assert.deepEqual(await row(c.id), before, said)
      // Sent again once the provider answers, it counts.
      c.provider.status = status
      answers(c.provider, c.id, 'failed')
      assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 200 }, said)
      assert.deepEqual(await flags(c.id), ['PAID', 'payment_reversed', true], said)
    }
  })

  await t.test('a checkout started while a late authorised is being confirmed is cancelled by the money, or, once paying, keeps it for staff', async () => {
    for (const under of ['STARTED', 'PAYMENT_PENDING'] as const) {
      const c = await endedCheckout()
      answers(c.provider, c.id, 'authorised')
      const status = c.provider.status
      let other = ''
      c.provider.status = async (reference) => {
        const next = await startCheckout({ cartId: c.cart.id, owner: c.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
        assert.ok(next.ok, JSON.stringify(next))
        other = next.checkout.id
        await db.cartCheckout.update({ where: { id: other }, data: { status: under } })
        return status(reference)
      }
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 }, under)
      assert.deepEqual(await flags(c.id), under === 'STARTED' ? ['PAID', null, false] : ['FAILED', 'duplicate_payment', true], under)
      assert.equal((await row(other)).status, under === 'STARTED' ? 'CANCELLED' : 'PAYMENT_PENDING', under)
    }
  })

  await t.test('a checkout settled by hand and a second payment are taken as before, without a question', async () => {
    const settled = await endedCheckout()
    await db.cartCheckout.update({ where: { id: settled.id }, data: { settledByHandAt: new Date() } })
    const second = await endedCheckout()
    await db.cartCheckout.update({ where: { id: second.id }, data: { needsAttentionAt: new Date(), lastErrorCode: 'duplicate_payment' } })
    for (const c of [settled, second]) {
      c.provider.failing = new Error('down')
      const before = await row(c.id)
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
      assert.deepEqual([await row(c.id), c.provider.asked.length], [before, 0])
    }
  })

  await t.test('a notification for an unknown reference is 404, one with a bad signature 400, and neither changes anything', async () => {
    const c = await pending()
    const before = await row(c.id)
    assert.deepEqual(await notify(c.provider, 'nothing', 'authorised'), { status: 404 })
    assert.deepEqual(await notify(c.provider, c.id, 'authorised', { reference: 'fake_a\u0000b' }), { status: 404 })
    // Another provider's word on a reference of this one.
    assert.deepEqual(await notify({ ...provided(), id: 'another' }, c.id, 'authorised'), { status: 404 })
    const forged = fakeNotification({ reference: `fake_${c.id}`, state: 'authorised', amount: TOTAL, currency: 'GBP' }, 'bad')
    assert.deepEqual(await applyPaymentNotification(c.provider, forged, new Date()), { status: 400 })
    assert.deepEqual(await row(c.id), before)
  })

  await t.test('a notification with another amount or currency does not mark the checkout paid: payment_mismatch', async () => {
    for (const [state, over] of [['authorised', { amount: '37.68' }], ['authorised', { currency: 'gbp' }]] as const) {
      const c = await pending()
      assert.deepEqual(await notify(c.provider, c.id, state, over), { status: 200 })
      assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'payment_mismatch', true])
      assert.equal((await row(c.id)).holds.length, 1)
    }
    const paid = await pending()
    await notify(paid.provider, paid.id, 'authorised')
    await notify(paid.provider, paid.id, 'authorised', { amount: '99.00' })
    assert.deepEqual(await flags(paid.id), ['PAID', 'payment_mismatch', true])
  })

  await t.test('failed or pending after PAID changes no status; failed also flags payment_reversed', async () => {
    for (const status of ['PAID', 'COMPLETED'] as const) {
      const c = await pending()
      await notify(c.provider, c.id, 'authorised')
      await db.cartCheckout.update({ where: { id: c.id }, data: { status } })
      const before = await row(c.id)
      assert.deepEqual(await notify(c.provider, c.id, 'pending'), { status: 200 })
      assert.deepEqual(await row(c.id), before)
      assert.deepEqual(await notify(c.provider, c.id, 'failed'), { status: 200 })
      assert.deepEqual(await flags(c.id), [status, 'payment_reversed', true])
      const flagged = await row(c.id)
      assert.deepEqual([flagged.paidAt, flagged.holds.length, flagged.frozenInput], [before.paidAt, before.holds.length, before.frozenInput])
    }
  })

  await t.test('a FAILED or EXPIRED checkout that says authorised is PAID, with the frozen input rebuilt from the unchanged basket', async () => {
    for (const status of ['FAILED', 'EXPIRED', 'CANCELLED'] as const) {
      const c = await failed()
      const frozenQuote = (await row(c.id)).frozenQuote as { pricedAt: string }
      await db.cartCheckout.update({ where: { id: c.id }, data: { status } })
      assert.deepEqual(await notify(c.provider, c.id, 'pending'), { status: 200 })
      assert.equal((await row(c.id)).status, status)
      assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
      const after = await row(c.id)
      assert.deepEqual([after.status, after.paidAt !== null, after.needsAttentionAt, after.lastErrorCode, after.holds.length], ['PAID', true, null, null, 0], status)
      const input = readFrozenInput(after.frozenInput)!
      assert.deepEqual([input.lines, input.contact, input.pricedAt], [[{ productId: item, quantity: 2 }], shop.CONTACT, frozenQuote.pricedAt])
    }
  })

  await t.test('money for a checkout whose basket has changed or expired still marks it PAID: input_gone', async () => {
    const changed = await failed()
    assert.ok((await service.replaceCartLines(changed.cart.id, changed.cart.owner, changed.cart.view.version, [{ productId: item, quantity: 1 }])).ok)
    const expired = await failed()
    await db.cart.update({ where: { id: expired.cart.id }, data: { status: 'EXPIRED', contactName: null, contactEmail: null, shipTo: undefined } })
    const deleted = await failed()
    await db.cartCheckout.update({ where: { id: deleted.id }, data: { cartId: null } })
    for (const c of [changed, expired, deleted]) {
      assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
      assert.deepEqual(await flags(c.id), ['PAID', 'input_gone', true])
      assert.equal((await row(c.id)).frozenInput, null)
    }
    await db.cartCheckout.deleteMany({ where: { id: deleted.id } })
  })

  await t.test('money for a basket that has moved on is flagged duplicate_payment and makes no second PAID', async () => {
    const converted = await failed()
    await db.cart.update({ where: { id: converted.cart.id }, data: { status: 'CONVERTED' } })
    const cases: [Awaited<ReturnType<typeof failed>>, string | null][] = [[converted, null]]
    for (const status of ['PAYMENT_PENDING', 'PAID'] as const) {
      const c = await failed()
      const next = await startCheckout({ cartId: c.cart.id, owner: c.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
      assert.ok(next.ok, JSON.stringify(next))
      await db.cartCheckout.update({ where: { id: next.checkout.id }, data: { status } })
      cases.push([c, next.checkout.id])
    }
    for (const [c, other] of cases) {
      const before = other ? await row(other) : null
      assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
      assert.deepEqual(await flags(c.id), ['FAILED', 'duplicate_payment', true])
      assert.equal((await row(c.id)).paidAt, null)
      if (other) assert.deepEqual(await row(other), before)
      const flagged = await row(c.id)
      await notify(c.provider, c.id, 'authorised')
      assert.deepEqual((await row(c.id)).needsAttentionAt, flagged.needsAttentionAt)
    }
  })

  await t.test('a payment once flagged as a second one stays with staff, whatever is said again later', async () => {
    const c = await failed()
    const next = await startCheckout({ cartId: c.cart.id, owner: c.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(next.ok, JSON.stringify(next))
    await db.cartCheckout.update({ where: { id: next.checkout.id }, data: { status: 'PAYMENT_PENDING' } })
    await notify(c.provider, c.id, 'authorised')
    const flagged = await row(c.id)
    assert.deepEqual([flagged.status, flagged.lastErrorCode], ['FAILED', 'duplicate_payment'])
    // The other payment fails: the basket is free again, but staff may be refunding this one.
    await db.cartCheckout.update({ where: { id: next.checkout.id }, data: { status: 'FAILED' } })
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual(await row(c.id), flagged)
  })

  await t.test('a provider that does not answer leaves the code of a flag as it is', async () => {
    const c = await pending()
    await notify(c.provider, c.id, 'authorised', { amount: '1.00' })
    c.provider.failing = new Error('down')
    assert.deepEqual(await pay(c, c.provider), waits('under_review'))
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'payment_mismatch', true])
  })

  await t.test('money for an old checkout while another is only STARTED cancels that one first', async () => {
    const c = await failed()
    const next = await startCheckout({ cartId: c.cart.id, owner: c.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(next.ok, JSON.stringify(next))
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual(await flags(c.id), ['PAID', null, false])
    const other = await row(next.checkout.id)
    assert.deepEqual([other.status, other.holds.length, other.frozenInput], ['CANCELLED', 0, null])
    assert.equal((await checkouts(c.cart.id)).filter((each) => each.status === 'PAID').length, 1)
  })

  await t.test('the dummy provider: a notification before start stored the reference is 404, and counts once it is stored', async () => {
    const secret = `s-${randomUUID()}`
    await db.setting.upsert({ where: { key: 'cart_dummy_payment_secret' }, create: { key: 'cart_dummy_payment_secret', value: serializeSettingValue('cart_dummy_payment_secret', secret) }, update: { value: serializeSettingValue('cart_dummy_payment_secret', secret) } })
    const provider = dummyPaymentProvider({ IMS_INSTANCE_ROLE: 'development' })
    const c = await started()
    const rawBody = JSON.stringify({ reference: dummyReference(c.id), state: 'authorised', amount: TOTAL, currency: 'GBP' })
    const send = () => applyPaymentNotification(provider, { headers: new Headers({ [DUMMY_SIGNATURE_HEADER]: createHmac('sha256', secret).update(rawBody).digest('hex') }), rawBody: Buffer.from(rawBody) }, new Date())
    assert.deepEqual(await send(), { status: 404 })
    assert.equal((await row(c.id)).status, 'STARTED')
    assert.deepEqual(await pay(c, provider, { hint: 'pending' }), waits('provider'))
    assert.deepEqual(await send(), { status: 200 })
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).paymentProvider, (await row(c.id)).paymentReference], ['PAID', 'dummy', dummyReference(c.id)])
  })

  const rejected = async (checkoutId: string) => {
    const entries = await db.activityLog.findMany({ where: { action: 'cart_payment_foreign_reference', entityId: checkoutId }, orderBy: { createdAt: 'asc' } })
    for (const entry of entries) assert.deepEqual([entry.entityType, entry.tag, entry.level, entry.userId], ['SYSTEM', 'sales', 'WARNING', null])
    return entries.map((entry) => entry.metadata as Record<string, string>)
  }
  const unchanged = async (id: string, before: Awaited<ReturnType<typeof row>>) => assert.deepEqual(await row(id), before)
  /** While `run` runs, an update of this checkout to `status` is dropped by the database (`skip`), or fails. */
  async function blocked(id: string, status: string, how: 'skip' | 'raise', run: () => Promise<void>) {
    const name = `t9_block_${randomUUID().replaceAll('-', '')}`
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."id" = '${id}' AND NEW."status"::text = '${status}' THEN ${how === 'raise' ? `RAISE EXCEPTION 'blocked by the test';` : 'RETURN NULL;'} END IF; RETURN NEW; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE UPDATE ON "cart_checkouts" FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      await run()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "cart_checkouts"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
  }
  /** A guest's checkout whose start never answered: PAYMENT_PENDING with no reference. */
  async function unanswered() {
    const c = await started()
    const provider = provided()
    provider.failing = new Error('down')
    await pay(c, provider)
    provider.failing = null
    return { ...c, provider }
  }

  await t.test('resumePayment asks again without the owner: with start where no reference was stored, with status where one was', async () => {
    const lost = await unanswered()
    assert.equal(lost.cart.owner.kind, 'guest')
    assert.deepEqual(await resume(lost.id, lost.provider), { ok: true, status: 'PAID', redirectUrl: null })
    assert.deepEqual(lost.provider.starts[1], { checkoutId: lost.id, amount: TOTAL, currency: 'GBP', returnUrl: null, hint: undefined })
    assert.deepEqual([(await row(lost.id)).status, (await row(lost.id)).paymentReference], ['PAID', `fake_${lost.id}`])
    const c = await pending()
    assert.deepEqual(await resume(c.id, c.provider), waits('provider', c.provider.redirect))
    c.provider.set(`fake_${c.id}`, 'authorised')
    assert.deepEqual(await resume(c.id, c.provider), { ok: true, status: 'PAID', redirectUrl: null })
    assert.deepEqual([c.provider.starts.length, c.provider.asked.length], [1, 2])
  })

  await t.test('resumePayment changes nothing on any other checkout, or for another provider', async () => {
    const c = await started()
    const provider = provided()
    const before = await row(c.id)
    assert.deepEqual(await resume(c.id, provider), { ok: true, status: 'STARTED', redirectUrl: null })
    await unchanged(c.id, before)
    const waiting = await pending()
    const held = await row(waiting.id)
    assert.deepEqual(await resume(waiting.id, { ...provider, id: 'another' }), waits('other_provider'))
    await unchanged(waiting.id, held)
    for (const [status, expected] of [['PAID', 'already_paid'], ['COMPLETED', 'already_paid'], ['CANCELLED', 'stale'], ['EXPIRED', 'expired']] as const) {
      await db.cartCheckout.update({ where: { id: c.id }, data: { status } })
      const now = await row(c.id)
      const result = await resume(c.id, provider)
      assert.equal(!result.ok && result.code, expected, status)
      await unchanged(c.id, now)
    }
    await db.cartCheckout.update({ where: { id: c.id }, data: { status: 'FAILED' } })
    assert.deepEqual(await resume(c.id, provider), { ok: true, status: 'FAILED', redirectUrl: null })
    for (const id of ['nothing', 'a\u0000b']) assert.deepEqual(refusal(await resume(id, provider)), ['not_found', {}])
    assert.equal(provider.calls(), 0)
  })

  await t.test('start answering another reference than the stored one is flagged, neither stored nor applied', async () => {
    const c = await started()
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => {
      await db.cartCheckout.update({ where: { id: c.id }, data: { paymentReference: `first_${c.id}` } })
      return inner(request)
    }
    assert.deepEqual(await pay(c, provider), waits('under_review'))
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'duplicate_payment', true])
    assert.equal((await row(c.id)).paymentReference, `first_${c.id}`)
    assert.deepEqual(await rejected(c.id), [{ checkoutId: c.id, provider: 'fake', reference: `fake_${c.id}`, amount: TOTAL, currency: 'GBP' }])
  })

  await t.test('a reference another checkout holds is flagged the same way, and does not throw on every try', async () => {
    const holder = await pending()
    const c = await started()
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => ({ ...(await inner(request)), reference: `fake_${holder.id}` })
    for (let i = 0; i < 2; i += 1) assert.deepEqual(await pay(c, provider), waits('under_review'))
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'duplicate_payment', true])
    assert.equal((await row(c.id)).paymentReference, null)
    // Told once, however often it is said; another reference is another entry.
    assert.deepEqual((await rejected(c.id)).map((entry) => entry.reference), [`fake_${holder.id}`])
    provider.start = async (request) => ({ ...(await inner(request)), reference: `fake_${(await pending()).id}` })
    await pay(c, provider)
    assert.equal((await rejected(c.id)).length, 2)
  })

  await t.test('the entry of a rejected reference and the flag are written together or not at all', async () => {
    const holder = await pending()
    const c = await started()
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => ({ ...(await inner(request)), reference: `fake_${holder.id}` })
    const name = `t9_log_${randomUUID().replaceAll('-', '')}`
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${c.id}' THEN RAISE EXCEPTION 'blocked by the test'; END IF; RETURN NEW; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "activity_logs" FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      await assert.rejects(pay(c, provider))
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "activity_logs"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', null, false])
  })

  await t.test('duplicate_payment is never written over by another code', async () => {
    const c = await pending()
    await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: new Date(), lastErrorCode: 'duplicate_payment' } })
    const before = await row(c.id)
    await notify(c.provider, c.id, 'authorised', { amount: '1.00' })
    await unchanged(c.id, before)
    await notify(c.provider, c.id, 'authorised')
    await notify(c.provider, c.id, 'failed')
    assert.deepEqual(await flags(c.id), ['PAID', 'duplicate_payment', true])
  })

  await t.test('an old failed that meets a checkout paid meanwhile is asked again, and only that answer is applied', async () => {
    for (const [second, code] of [['authorised', null], ['failed', 'payment_reversed'], ['throws', null]] as const) {
      const c = await pending()
      let asked = 0
      c.provider.status = async () => {
        asked += 1
        const answered = { amount: TOTAL, currency: 'GBP', redirectUrl: null }
        if (asked === 1) {
          await notify(c.provider, c.id, 'authorised')
          return { ...answered, state: 'failed' as const }
        }
        if (second === 'throws') throw new Error('down')
        return { ...answered, state: second }
      }
      assert.deepEqual(await pay(c, c.provider), { ok: true, status: 'PAID', redirectUrl: null }, second)
      assert.deepEqual([asked, ...(await flags(c.id))], [2, 'PAID', code, code !== null], second)
    }
  })

  await t.test('amount and currency are judged only for authorised', async () => {
    const waiting = await pending()
    const before = await row(waiting.id)
    assert.deepEqual(await notify(waiting.provider, waiting.id, 'pending', { amount: '0', currency: 'EUR' }), { status: 200 })
    await unchanged(waiting.id, before)
    assert.deepEqual(await notify(waiting.provider, waiting.id, 'failed', { amount: '0' }), { status: 200 })
    assert.deepEqual(await flags(waiting.id), ['FAILED', null, false])
    const c = await pending()
    c.provider.set(`fake_${c.id}`, 'failed', { amount: '0.00' })
    assert.deepEqual(await pay(c, c.provider), { ok: true, status: 'FAILED', redirectUrl: null })
  })

  await t.test('a start that authorises another amount does not mark the checkout paid', async () => {
    const c = await started()
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => ({ ...(await inner(request)), amount: '1.00' })
    assert.deepEqual(await pay(c, provider), waits('under_review'))
    assert.deepEqual(await flags(c.id), ['PAYMENT_PENDING', 'payment_mismatch', true])
  })

  await t.test('a provider that hangs is unanswered after the time limit', { timeout: 20_000 }, async () => {
    const c = await started()
    const hanging = provided()
    hanging.start = () => new Promise<never>(() => {})
    assert.deepEqual(await pay(c, hanging, { providerTimeoutMs: 100 }), waits('provider_unreachable'))
    const asked = await pending()
    asked.provider.status = () => new Promise<never>(() => {})
    assert.deepEqual(await resume(asked.id, asked.provider, 100), waits('provider_unreachable'))
    assert.deepEqual(await flags(asked.id), ['PAYMENT_PENDING', 'provider_unreachable', false])
  })

  await t.test('a state nobody knows changes nothing: unanswered from a call, 400 from a notification', async () => {
    const c = await pending()
    const before = await row(c.id)
    assert.deepEqual(await notify(c.provider, c.id, 'captured' as PaymentState), { status: 400 })
    await unchanged(c.id, before)
    c.provider.set(`fake_${c.id}`, 'captured' as PaymentState)
    assert.deepEqual(await pay(c, c.provider), waits('provider_unreachable'))
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).holds.length], ['PAYMENT_PENDING', 1])
    const fresh = await started()
    assert.deepEqual(await pay(fresh, provided('captured' as PaymentState)), waits('provider_unreachable'))
    assert.equal((await row(fresh.id)).paymentReference, null)
  })

  await t.test('a hold that the database will not end throws, and nothing of the change stays', async () => {
    const c = await pending()
    const before = await row(c.id)
    await blocked(c.id, 'FAILED', 'skip', async () => {
      await assert.rejects(notify(c.provider, c.id, 'failed'), /cart_checkout_status_moved/)
    })
    await unchanged(c.id, before)
    const old = await failed()
    const next = await startCheckout({ cartId: old.cart.id, owner: old.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(next.ok, JSON.stringify(next))
    await blocked(next.checkout.id, 'CANCELLED', 'skip', async () => {
      await assert.rejects(notify(old.provider, old.id, 'authorised'), /cart_checkout_status_moved/)
    })
    assert.equal((await row(old.id)).status, 'FAILED')
  })

  await t.test('an ended checkout flagged duplicate_payment answers payment_under_review, never FAILED', async () => {
    const c = await failed()
    for (const status of ['FAILED', 'EXPIRED', 'CANCELLED'] as const) {
      await db.cartCheckout.update({ where: { id: c.id }, data: { status, needsAttentionAt: new Date(), lastErrorCode: 'duplicate_payment' } })
      assert.deepEqual(await pay(c, provided()), { ok: false, code: 'payment_under_review', message: 'Your payment is being checked.', details: { checkoutId: c.id } }, status)
      assert.deepEqual(refusal(await resume(c.id, provided())), ['payment_under_review', { checkoutId: c.id }], status)
    }
    // The call's own money meets a checkout that ended, with another payment under way for the basket.
    const own = await started()
    const provider = provided()
    const inner = provider.start
    provider.start = async (request) => {
      await db.cartCheckout.update({ where: { id: own.id }, data: { status: 'FAILED' } })
      const next = await startCheckout({ cartId: own.cart.id, owner: own.cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
      assert.ok(next.ok, JSON.stringify(next))
      await db.cartCheckout.update({ where: { id: next.checkout.id }, data: { status: 'PAYMENT_PENDING' } })
      return inner(request)
    }
    assert.deepEqual(refusal(await pay(own, provider)), ['payment_under_review', { checkoutId: own.id }])
  })

  await t.test('a notification before the reference of a pending payment is 404, and counts after resumePayment stored it', async () => {
    const c = await unanswered()
    c.provider.start = ((inner) => async (request) => ({ ...(await inner(request)), state: 'pending' as const }))(c.provider.start)
    const before = await row(c.id)
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 404 })
    await unchanged(c.id, before)
    assert.deepEqual(await resume(c.id, c.provider), waits('provider'))
    assert.deepEqual(await notify(c.provider, c.id, 'authorised'), { status: 200 })
    assert.equal((await row(c.id)).status, 'PAID')
  })

  await t.test('where applying authorised fails, the payment stays pending and the next call applies it', async () => {
    const c = await started()
    const provider = provided()
    await blocked(c.id, 'PAID', 'raise', async () => {
      await assert.rejects(pay(c, provider))
    })
    const between = await row(c.id)
    assert.deepEqual([between.status, between.paymentReference, between.paidAt, between.holds.length], ['PAYMENT_PENDING', null, null, 1])
    assert.deepEqual(await pay(c, provider), { ok: true, status: 'PAID', redirectUrl: null })
    assert.deepEqual([provider.starts.length, provider.payments()], [2, 1])
  })

  const review = (checkoutId: string) => ({ ok: false, code: 'payment_under_review', message: 'Your payment is being checked.', details: { checkoutId } })
  const startAgain = (cart: Started['cart'], maker: () => Promise<ReturnType<typeof deps>> = async () => deps()) =>
    startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: maker, now: new Date() })
  const flagAs = (id: string, lastErrorCode: string) => db.cartCheckout.update({ where: { id }, data: { needsAttentionAt: new Date(), lastErrorCode } })
  const clearFlag = (id: string) => db.cartCheckout.update({ where: { id }, data: { needsAttentionAt: null, lastErrorCode: null } })

  await t.test('an ended checkout for which money of another amount was authorised answers payment_under_review', async () => {
    const c = await failed()
    await notify(c.provider, c.id, 'authorised', { amount: '1.00' })
    for (const status of ['FAILED', 'EXPIRED', 'CANCELLED'] as const) {
      await db.cartCheckout.update({ where: { id: c.id }, data: { status } })
      assert.deepEqual(await pay(c, provided()), review(c.id), status)
      assert.deepEqual(await resume(c.id, provided()), review(c.id), status)
    }
  })

  await t.test('while a checkout of the basket has money in question, none is started and no started one is paid; cleared, both go on', async () => {
    for (const code of ['duplicate_payment', 'payment_mismatch']) {
      const c = await failed()
      await flagAs(c.id, code)
      assert.deepEqual(await startAgain(c.cart), review(c.id), code)
      assert.equal((await checkouts(c.cart.id)).length, 1)
      await clearFlag(c.id)
      const next = await startAgain(c.cart)
      assert.ok(next.ok, JSON.stringify(next))
      // Flagged after the new one was started: it is not paid, and not answered again.
      await flagAs(c.id, code)
      const provider = provided()
      assert.deepEqual(await pay(c, provider, { checkoutId: next.checkout.id }), review(c.id), code)
      assert.equal(provider.calls(), 0)
      assert.equal((await row(next.checkout.id)).status, 'STARTED')
      assert.deepEqual(await startAgain(c.cart), review(c.id), code)
      await clearFlag(c.id)
      assert.deepEqual(await pay(c, provider, { checkoutId: next.checkout.id }), { ok: true, status: 'PAID', redirectUrl: null })
    }
    // Another code is no reason to stop.
    const other = await failed()
    await flagAs(other.id, 'payment_reversed')
    assert.equal((await startAgain(other.cart)).ok, true)
  })

  await t.test('a flag set while the basket is priced is seen under the locks', async () => {
    const c = await failed()
    const result = await startAgain(c.cart, async () => {
      await flagAs(c.id, 'duplicate_payment')
      return deps()
    })
    assert.deepEqual(result, review(c.id))
    assert.equal((await checkouts(c.cart.id)).length, 1)
  })

  await t.test('a pending payment of the basket is finished also while another of its checkouts is in question', async () => {
    const c = await failed()
    const next = await startAgain(c.cart)
    assert.ok(next.ok, JSON.stringify(next))
    const provider = provided('pending')
    await pay(c, provider, { checkoutId: next.checkout.id })
    await flagAs(c.id, 'duplicate_payment')
    provider.set(`fake_${next.checkout.id}`, 'authorised')
    assert.deepEqual(await resume(next.checkout.id, provider), { ok: true, status: 'PAID', redirectUrl: null })
  })

  await t.test('an old authorised that meets a checkout ended meanwhile is asked again, and only that answer is applied', async () => {
    for (const [second, status, answered] of [['authorised', 'PAID', 'PAID'], ['failed', 'FAILED', 'FAILED']] as const) {
      const c = await pending()
      let asked = 0
      c.provider.status = async () => {
        asked += 1
        const said = { amount: TOTAL, currency: 'GBP', redirectUrl: null }
        if (asked === 1) {
          await notify(c.provider, c.id, 'failed')
          return { ...said, state: 'authorised' as const }
        }
        return { ...said, state: second }
      }
      assert.deepEqual(await pay(c, c.provider), { ok: true, status: answered, redirectUrl: null }, second)
      assert.deepEqual([asked, ...(await flags(c.id))], [2, status, null, false], second)
    }
  })

  /** A checkout that ended while the call's own `authorised` was on the way, with a second question that settles nothing. */
  async function unclear(second: 'pending' | 'throws' = 'throws', meanwhile: 'FAILED' | 'EXPIRED' | 'CANCELLED' = 'FAILED') {
    const c = await pending()
    let asked = 0
    const real = c.provider.status
    c.provider.status = async () => {
      asked += 1
      const said = { amount: TOTAL, currency: 'GBP', redirectUrl: null }
      if (asked === 1) {
        await notify(c.provider, c.id, 'failed')
        await db.cartCheckout.update({ where: { id: c.id }, data: { status: meanwhile } })
        return { ...said, state: 'authorised' as const }
      }
      if (second === 'throws') throw new Error('down')
      return { ...said, state: second }
    }
    const answered = await pay(c, c.provider)
    assert.equal(asked, 2)
    c.provider.status = real // it answers again from now on
    return { ...c, answered }
  }

  await t.test('an authorised that cannot be confirmed for an ended checkout flags it payment_unclear and answers payment_under_review', async () => {
    for (const second of ['pending', 'throws'] as const) {
      for (const status of ['FAILED', 'EXPIRED', 'CANCELLED'] as const) {
        const c = await unclear(second, status)
        assert.deepEqual(c.answered, review(c.id), `${second} ${status}`)
        assert.deepEqual(await flags(c.id), [status, 'payment_unclear', true], `${second} ${status}`)
        assert.deepEqual(await pay(c, provided()), review(c.id))
        // It counts like the other flags of money in question: no further payment of the basket (the basket is as it was).
        assert.deepEqual(await startAgain(c.cart), review(c.id))
      }
    }
    // A flag that is there stays.
    const c = await pending()
    let asked = 0
    c.provider.status = async () => {
      asked += 1
      if (asked > 1) throw new Error('down')
      await notify(c.provider, c.id, 'failed')
      await flagAs(c.id, 'payment_mismatch')
      return { amount: TOTAL, currency: 'GBP', redirectUrl: null, state: 'authorised' as const }
    }
    await pay(c, c.provider)
    assert.deepEqual(await flags(c.id), ['FAILED', 'payment_mismatch', true])
  })

  await t.test('a later clear answer settles payment_unclear: failed clears the flag, authorised goes the way of late money', async () => {
    const lost = await unclear()
    assert.deepEqual(await notify(lost.provider, lost.id, 'pending'), { status: 200 })
    assert.deepEqual(await flags(lost.id), ['FAILED', 'payment_unclear', true])
    assert.deepEqual(await notify(lost.provider, lost.id, 'failed'), { status: 200 })
    assert.deepEqual(await flags(lost.id), ['FAILED', null, false])
    assert.equal((await startAgain(lost.cart)).ok, true)

    const taken = await unclear()
    assert.deepEqual(await notify(taken.provider, taken.id, 'authorised'), { status: 200 })
    assert.deepEqual(await flags(taken.id), ['PAID', null, false])
    assert.ok(readFrozenInput((await row(taken.id)).frozenInput))

    const gone = await unclear()
    assert.ok((await service.replaceCartLines(gone.cart.id, gone.cart.owner, gone.cart.view.version, [{ productId: item, quantity: 1 }])).ok)
    assert.deepEqual(await notify(gone.provider, gone.id, 'authorised'), { status: 200 })
    assert.deepEqual(await flags(gone.id), ['PAID', 'input_gone', true])

    const wrong = await unclear()
    assert.deepEqual(await notify(wrong.provider, wrong.id, 'authorised', { amount: '1.00' }), { status: 200 })
    assert.deepEqual(await flags(wrong.id), ['FAILED', 'payment_mismatch', true])

    // Another flag is not cleared by a failed report.
    const kept = await failed()
    await flagAs(kept.id, 'duplicate_payment')
    await notify(kept.provider, kept.id, 'failed')
    assert.deepEqual(await flags(kept.id), ['FAILED', 'duplicate_payment', true])
  })

  const entriesOf = (action: string, id: string) => db.activityLog.findMany({ where: { action, entityId: id }, orderBy: { createdAt: 'asc' } })
  const UNCONFIRMED = 'cart_payment_reversal_unconfirmed'
  type Fake = ReturnType<typeof fakePaymentProvider>
  /** `meanwhile` runs inside the nth question (by default the first), and what it returns is that question's answer. */
  function during(provider: Fake, meanwhile: (asked: number) => Promise<PaymentState | 'throws' | null>) {
    const real = provider.status
    const seen = { asked: 0 }
    provider.status = async (reference) => {
      const said = await meanwhile(seen.asked += 1)
      if (said === null) return real(reference)
      if (said === 'throws') throw new Error('down')
      return { amount: TOTAL, currency: 'GBP', redirectUrl: null, state: said }
    }
    return seen
  }

  await t.test('an unconfirmed failed on a paid checkout writes one warning for staff, however often it is sent', async () => {
    for (const said of ['throws', 'pending'] as const) {
      const c = await paidAtProvider()
      const before = await row(c.id)
      answers(c.provider, c.id, said)
      assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 503 }, said)
      assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 503 }, said)
      assert.deepEqual(await row(c.id), before, said)
      const entries = await entriesOf(UNCONFIRMED, c.id)
      assert.deepEqual(entries.map((entry) => [entry.entityType, entry.tag, entry.level, entry.userId]), [['SYSTEM', 'sales', 'WARNING', null]], said)
      assert.match(entries[0]!.description, /payment provider/)
    }
  })

  await t.test('a failed that arrives while a late authorised is being confirmed is not lost: the older answer is not applied', async () => {
    for (const second of ['failed', 'throws'] as const) {
      const c = await endedCheckout()
      const asked = during(c.provider, async (n) => {
        if (n > 1) return second
        assert.deepEqual(await send(c.provider, c.id, 'failed'), { status: 200 })
        return 'authorised'
      })
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 }, second)
      assert.equal(asked.asked, 2, second)
      assert.deepEqual(await flags(c.id), second === 'failed' ? ['FAILED', null, false] : ['FAILED', 'payment_unclear', true], second)
    }
  })

  await t.test('an older failed is not applied over a payment another notification has made PAID meanwhile', async () => {
    const c = await endedCheckout()
    const asked = during(c.provider, async (n) => {
      if (n !== 1) return 'authorised'
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
      return 'failed'
    })
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.equal(asked.asked, 3)
    assert.deepEqual(await flags(c.id), ['PAID', null, false])
    assert.equal(await reported(c.id), 0)
  })

  await t.test('a confirmed failed on an ended checkout leaves its mark: an older authorised cannot make it PAID', async () => {
    const c = await endedCheckout()
    const asked = during(c.provider, async (n) => {
      if (n !== 1) return 'failed'
      // A second late authorised, asked about meanwhile and answered with the newer word.
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
      return 'authorised'
    })
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.equal(asked.asked, 3)
    assert.deepEqual(await flags(c.id), ['FAILED', null, false])
  })

  const madePaid = (id: string) => db.cartCheckout.update({ where: { id }, data: { status: 'PAID', paidAt: new Date() } })

  await t.test('a late authorised of another amount for a checkout made PAID meanwhile is noted, with no answer to go by', async () => {
    for (const [amount, code, entries] of [['1.00', 'payment_mismatch', 1], [TOTAL, null, 0]] as const) {
      const c = await endedCheckout()
      during(c.provider, async () => {
        await madePaid(c.id)
        return 'throws'
      })
      assert.deepEqual(await send(c.provider, c.id, 'authorised', { amount }), { status: 200 }, amount)
      assert.deepEqual(await flags(c.id), ['PAID', code, code !== null], amount)
      assert.equal(await reported(c.id), entries, amount)
    }
  })

  await t.test('a failed answer that is too old to apply to a checkout made PAID meanwhile writes the warning for staff', async () => {
    // Dropped as the third and last answer, and dropped as the first with no usable one after it.
    for (const [answered, questions] of [[['authorised', 'authorised', 'failed'], 3], [['failed', 'throws'], 2]] as const) {
      const c = await endedCheckout()
      const asked = during(c.provider, async (n) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (n === 1) await madePaid(c.id)
        else if (answered.length === 3) await db.cartCheckout.update({ where: { id: c.id }, data: { updatedAt: new Date(Date.now() + 1) } })
        return answered[n - 1]
      })
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
      assert.equal(asked.asked, questions)
      assert.deepEqual(await flags(c.id), ['PAID', null, false])
      assert.deepEqual((await entriesOf(UNCONFIRMED, c.id)).map((entry) => entry.level), ['WARNING'])
    }
  })

  await t.test('a checkout made COMPLETED by another path while the provider is asked is not flagged by the answer in hand', async () => {
    const c = await endedCheckout()
    during(c.provider, async (n) => {
      if (n > 1) return 'authorised'
      await db.cartCheckout.update({ where: { id: c.id }, data: { status: 'COMPLETED', paidAt: new Date() } })
      return 'failed'
    })
    assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 })
    assert.deepEqual(await flags(c.id), ['COMPLETED', null, false])
  })

  await t.test('a checkout that keeps changing is asked about three times, then the word stays unconfirmed', async () => {
    const touch = (id: string) => db.cartCheckout.update({ where: { id }, data: { updatedAt: new Date(Date.now() + 1) } })
    const paid = await paidAtProvider()
    const askedPaid = during(paid.provider, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      await touch(paid.id)
      return 'failed'
    })
    assert.deepEqual(await send(paid.provider, paid.id, 'failed'), { status: 503 })
    assert.equal(askedPaid.asked, 3)
    assert.deepEqual(await flags(paid.id), ['PAID', null, false])
    assert.equal((await entriesOf(UNCONFIRMED, paid.id)).length, 1)

    const ended = await endedCheckout()
    const askedEnded = during(ended.provider, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      await touch(ended.id)
      return 'authorised'
    })
    assert.deepEqual(await send(ended.provider, ended.id, 'authorised'), { status: 200 })
    assert.equal(askedEnded.asked, 3)
    assert.deepEqual(await flags(ended.id), ['FAILED', 'payment_unclear', true])
  })

  await t.test('staff settling while the provider is asked: the money is noted whatever the answer, and nothing is changed', async () => {
    for (const said of ['throws', 'pending', 'authorised'] as const) {
      const c = await endedCheckout()
      let settledRow: Awaited<ReturnType<typeof row>> | undefined
      during(c.provider, async () => {
        await db.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date() } })
        settledRow = await row(c.id)
        return said
      })
      assert.deepEqual(await send(c.provider, c.id, 'authorised'), { status: 200 }, said)
      assert.deepEqual(await row(c.id), settledRow, said)
      assert.equal((await entriesOf('cart_payment_after_dealt_with', c.id)).length, 1, said)
    }
  })

  await t.test('a person erased while the provider is asked: nothing is applied to what is gone', async () => {
    const address = `erased.${randomUUID().slice(0, 12)}@example.test`
    const cart = await basket([{ productId: item, quantity: 2 }], { contact: { name: 'Erased Person', email: address, phone: null } })
    const begun = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: TOTAL, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(begun.ok, JSON.stringify(begun))
    const id = begun.checkout.id
    const provider = provided('pending')
    await pay({ cart, id }, provider)
    assert.deepEqual(await notify(provider, id, 'failed'), { status: 200 })
    const { eraseCartsInTx } = await import('@/lib/domain/erasure/cart-erasure')
    during(provider, async () => {
      await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [address] }))
      return 'authorised'
    })
    assert.deepEqual(await send(provider, id, 'authorised'), { status: 404 })
    assert.equal(await db.cartCheckout.count({ where: { id } }), 0)
  })

  await t.test('a flagged checkout notes a further amount that cannot be confirmed, and keeps its flag', async () => {
    const c = await unclear()
    const before = await reported(c.id)
    c.provider.failing = new Error('down')
    assert.deepEqual(await send(c.provider, c.id, 'authorised', { amount: '1.00' }), { status: 200 })
    assert.equal(await reported(c.id), before + 1)
    assert.deepEqual(await flags(c.id), ['FAILED', 'payment_unclear', true])
  })

  await t.test('neither the secret, the raw body nor a provider\'s error text is stored or logged', async (t2) => {
    const logged: string[] = []
    for (const method of ['log', 'warn', 'error', 'info'] as const) t2.mock.method(console, method, (...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
    const c = await started()
    const provider = provided()
    provider.failing = new Error('Quillfeather-error-text')
    await pay(c, provider)
    provider.failing = null
    await applyPaymentNotification(provider, fakeNotification({ reference: `fake_${c.id}`, state: 'authorised', amount: '1.00', currency: 'GBP', note: 'Quillfeather-raw-body' }, 'good'), new Date())
    assert.ok(!JSON.stringify([await row(c.id), logged]).includes('Quillfeather-'))
  })
})
