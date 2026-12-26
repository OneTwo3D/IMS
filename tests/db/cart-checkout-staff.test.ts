import assert from 'node:assert/strict'
import test, { mock, type TestContext } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * WHAT STAFF DO WITH CHECKOUTS THE IMS COULD NOT FINISH (lib/domain/cart/checkout/staff and app/actions/cart-checkouts), against a real database.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-staff.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const notice = (body: object) => ({ headers: new Headers({ 'x-fake-signature': 'good' }), rawBody: new TextEncoder().encode(JSON.stringify(body)) })

test('checkouts that need staff', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid, email } = world
  const { db, basket, deps } = shop

  const { hasPermission } = await import('@/lib/permissions')
  const { PermissionDeniedError } = await import('@/lib/auth/session-gates')
  const session = { role: 'WAREHOUSE' as import('@/lib/permissions').Role, id: '' }
  const allow = async (permission: import('@/lib/permissions').Permission) => {
    if (!hasPermission(session.role, permission)) throw new PermissionDeniedError(`Forbidden: missing permission ${permission}`, permission)
    return { user: { id: session.id, role: session.role } }
  }
  mock.module('@/lib/auth/server', { namedExports: { requirePermission: allow, requireFreshPermission: allow, freshAuthFailureResult: () => null } })

  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { applyPaymentNotification } = await import('@/lib/domain/cart/checkout/pay')
  const { recoverCheckouts } = await import('@/lib/domain/cart/checkout/recovery')
  const staff = await import('@/lib/domain/cart/checkout/staff')
  const actions = await import('@/app/actions/cart-checkouts')
  const { expireCarts } = await import('@/lib/domain/cart/basket/expiry')
  const { eraseCartsInTx } = await import('@/lib/domain/erasure/cart-erasure')

  const RUN = shop.RUN.toLowerCase()
  const user = await db.user.create({ data: { email: `staff-${RUN}@example.test`, name: 'staff', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  session.id = user.id
  const ours = () => ({ OR: [{ cartId: { in: shop.made.carts } }, { salesOrderId: { in: orders } }] })
  let orders: string[] = []
  const checkoutIds: string[] = []
  t.after(async () => {
    await db.notification.deleteMany({ where: { userId: user.id } })
    await db.activityLog.deleteMany({ where: { OR: [{ userId: user.id }, { entityType: 'SYSTEM', entityId: { in: checkoutIds } }] } })
    await db.user.delete({ where: { id: user.id } })
    await world.cleanUp()
  })
  // What an earlier case left is put out of the way, so that each case counts its own.
  t.beforeEach(async () => {
    orders = await world.orderIds()
    await db.cartCheckout.updateMany({ where: ours(), data: { settledByHandAt: new Date() } })
    await db.notification.deleteMany({ where: { userId: user.id } })
    session.role = 'WAREHOUSE'
  })

  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { holds: true } })
  const after = (minutes: number, from = new Date()) => new Date(from.getTime() + minutes * 60_000)
  const fake = world.provider()
  const options = { providerById: (id: string | null) => (id === fake.id ? fake : null) }
  const quiet = (tt: TestContext) => tt.mock.method(console, 'error', () => {})
  const listed = async (id: string, now = new Date()) => (await staff.listCheckoutsNeedingStaff(0, now)).rows.find((r) => r.id === id)

  async function checkout(over: Parameters<typeof paid>[1] = {}, spec: object = {}) {
    const c = await paid({ products: [await item()], ...spec }, over)
    checkoutIds.push(c.id)
    return c
  }
  const flagged = (code: string, over: object = {}) => checkout({ needsAttentionAt: new Date(), lastErrorCode: code, ...over })
  /** PAYMENT_PENDING and overdue, known to the fake provider as `state`. */
  async function overdue(state: 'authorised' | 'failed' | 'pending', over: object = {}) {
    const c = await flagged('payment_overdue', { status: 'PAYMENT_PENDING', paidAt: null, attentionToldAt: new Date(), ...over })
    const { amountDue, currency, paymentReference } = await row(c.id)
    if (paymentReference) {
      await fake.start({ checkoutId: c.id, amount: amountDue.toFixed(2), currency, returnUrl: null })
      fake.set(paymentReference, state)
    }
    return c
  }
  /** A completed checkout whose capture is still to be asked, flagged with `code`. */
  async function uncaptured(code: string, over: object = {}) {
    const c = await checkout()
    const made = await completeCheckout(c.id, new Date(), { provider: null })
    assert.ok(made.ok)
    await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: after(-1), lastErrorCode: code, attentionToldAt: after(-1), completeAttempts: 5, ...over } })
    return { ...c, orderId: made.orderId }
  }
  const decide = async (id: string, reason = 'Refunded at the provider') => ({ reason, version: (await listed(id))!.version, userId: user.id })
  const entries = (entityId: string, action: string) => db.activityLog.findMany({ where: { entityId, action } })

  await t.test('the list and the actions need sales.process', async () => {
    const c = await flagged('completion_failed')
    for (const role of ['FINANCE', 'READONLY', 'SUPPLIER'] as const) {
      session.role = role
      for (const call of [
        () => actions.listCartCheckoutsNeedingAttention(),
        () => actions.retryCartCheckoutCompletion(c.id),
        () => actions.cartCheckoutPaymentDealtWith(c.id, 'x', 'y'),
        () => actions.cartCheckoutChecked(c.id, 'x', 'y'),
      ]) await assert.rejects(call, /missing permission sales\.process/, role)
    }
    assert.equal((await row(c.id)).settledByHandAt, null)
    session.role = 'WAREHOUSE'
    const page = await actions.listCartCheckoutsNeedingAttention()
    assert.deepEqual(page.rows.map((r) => r.id), [c.id])
    const result = await actions.cartCheckoutPaymentDealtWith(c.id, 'Refunded at the provider', page.rows[0]!.version)
    assert.equal('success' in result && result.success, true)
    assert.equal((await entries(c.id, 'cart_checkout_payment_dealt_with'))[0]!.userId, user.id)
  })

  await t.test('the list holds the flagged ones and every paid one older than an hour, and no name, e-mail or address', async () => {
    const stuck = await checkout({ paidAt: after(-61) })
    const young = await checkout({ paidAt: after(-59) })
    const marked = await flagged('completion_failed')
    const settled = await flagged('completion_failed', { settledByHandAt: new Date() })
    await db.setting.deleteMany({ where: { key: 'cart_engine_enabled' } }) // switched off
    const page = await staff.listCheckoutsNeedingStaff(0)
    assert.deepEqual(page.rows.map((r) => r.id), [stuck.id, marked.id])
    assert.equal(page.total, 2)
    assert.equal(await staff.countCheckoutsNeedingStaff(), 2)
    assert.ok(![young.id, settled.id].some((id) => page.rows.some((r) => r.id === id)))
    const text = JSON.stringify(page)
    for (const secret of [stuck.address, marked.address, 'Ada', 'CB1 1AA', 'Lovelace']) assert.ok(!text.includes(secret), secret)
    const { amountDue } = await row(stuck.id)
    assert.deepEqual([page.rows[0]!.amountDue, page.rows[0]!.paymentReference, page.rows[0]!.orderId, page.rows[0]!.offer], [amountDue.toFixed(2), `fake_${stuck.id}`, null, { retry: true, dealtWith: false, checked: false }])
    const { getExceptionInboxSummary } = await import('@/app/actions/sync-exceptions')
    session.role = 'ADMIN'
    const summary = await getExceptionInboxSummary()
    assert.equal(summary.cartCheckoutsOpen, 2)
    await db.cartCheckout.updateMany({ where: { id: { in: [stuck.id, marked.id] } }, data: { settledByHandAt: new Date() } })
    assert.equal((await getExceptionInboxSummary()).total, summary.total - 2)
  })

  await t.test('the list is paged on the server', async () => {
    const made = []
    for (let i = 0; i < 3; i++) made.push(await flagged('completion_failed'))
    const { rows, total, pageSize } = await staff.listCheckoutsNeedingStaff(1)
    assert.deepEqual([rows.length, total, pageSize], [0, 3, 50])
    assert.deepEqual((await staff.listCheckoutsNeedingStaff(-1)).rows.map((r) => r.id), made.map((c) => c.id))
  })

  await t.test('try again makes the order of a flagged checkout and takes the flag off, whatever its next time says', async () => {
    const c = await flagged('completion_failed', { completeAttempts: 5, nextAttemptAt: after(80), attentionToldAt: new Date() })
    assert.deepEqual(await staff.retryCheckout(c.id, new Date(), options), { success: true, notice: 'The order has been made.' })
    const made = await row(c.id)
    assert.deepEqual([made.status, made.needsAttentionAt, made.lastErrorCode, made.completeAttempts, made.nextAttemptAt, made.captureState], ['COMPLETED', null, null, 0, null, 'captured'])
  })

  await t.test('try again that fails keeps the flag with the reason as it is now, and no second notice is sent', async (tt) => {
    quiet(tt)
    const at = new Date('2026-12-01T00:00:00Z')
    const c = await flagged('completion_failed', { needsAttentionAt: at, completeAttempts: 5, attentionToldAt: at })
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    const result = await staff.retryCheckout(c.id, new Date(), options)
    assert.equal(result.success, false)
    assert.match((result as { error: string }).error, /invoice did not add up/)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.needsAttentionAt, made.attentionToldAt, made.completeAttempts], ['PAID', 'invoice_not_queued', at, at, 1])
    await recoverCheckouts(after(100), 50, options)
    assert.equal(await db.notification.count({ where: { userId: user.id } }), 0)
  })

  await t.test('try again of a paid checkout that was never flagged works with the switch off', async () => {
    const c = await checkout({ paidAt: after(-90) })
    await db.setting.deleteMany({ where: { key: 'cart_engine_enabled' } })
    assert.equal((await staff.retryCheckout(c.id, new Date(), options)).success, true)
    assert.equal((await row(c.id)).status, 'COMPLETED')
  })

  await t.test('try again is refused where it is not offered, and nothing is changed', async () => {
    const calls = fake.calls()
    for (const c of [await flagged('input_gone'), await checkout({ paidAt: after(-5) }), await overdue('pending', { paymentReference: null })]) {
      const before = await row(c.id)
      const result = await staff.retryCheckout(c.id, new Date(), options)
      assert.equal(result.success, false)
      assert.deepEqual(await row(c.id), before)
    }
    assert.equal(fake.calls(), calls)
    assert.deepEqual(await staff.retryCheckout('nothing', new Date(), options), { success: false, error: 'There is no such checkout.' })
  })

  await t.test('try again of an overdue payment asks the stored provider and starts nothing', async () => {
    const [made, lost, still] = [await overdue('authorised'), await overdue('failed'), await overdue('pending')]
    const starts = fake.starts.length
    assert.deepEqual(await staff.retryCheckout(made.id, new Date(), options), { success: true, notice: 'The order has been made.' })
    assert.equal((await staff.retryCheckout(lost.id, new Date(), options)).success, true)
    assert.deepEqual(await staff.retryCheckout(still.id, new Date(), options), { success: false, error: 'The payment provider still reports the payment as open.' })
    assert.equal(fake.starts.length, starts)
    assert.deepEqual([(await row(made.id)).status, (await row(made.id)).needsAttentionAt], ['COMPLETED', null])
    assert.deepEqual([(await row(lost.id)).status, (await row(lost.id)).needsAttentionAt], ['FAILED', null])
    assert.deepEqual([(await row(still.id)).status, (await row(still.id)).lastErrorCode], ['PAYMENT_PENDING', 'payment_overdue'])
    assert.ok((await row(still.id)).attentionToldAt)
    const away = await overdue('authorised')
    assert.equal((await staff.retryCheckout(away.id, new Date(), { providerById: () => null })).success, false)
    assert.equal((await row(away.id)).status, 'PAYMENT_PENDING')
  })

  await t.test('a payment confirmed by try again whose order cannot be made stays flagged', async (tt) => {
    quiet(tt)
    const c = await overdue('authorised')
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    fake.set(`fake_${c.id}`, 'authorised', { amount: (await row(c.id)).amountDue.toFixed(2) })
    assert.equal((await staff.retryCheckout(c.id, new Date(), options)).success, false)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.needsAttentionAt !== null, made.lastErrorCode, made.attentionToldAt !== null], ['PAID', true, 'invoice_not_queued', true])
  })

  await t.test('try again asks for the money of an order again, and keeps the flag where it is not taken', async (tt) => {
    quiet(tt)
    const answering = (capture: () => Promise<unknown>) => ({ providerById: () => ({ ...world.provider(), capture }) as never, providerTimeoutMs: 50 })
    const c = await uncaptured('capture_failed', { captureState: 'failed' })
    const silent = await staff.retryCheckout(c.id, new Date(), answering(async () => { throw new Error('down') }))
    assert.deepEqual(silent, { success: false, error: 'The payment provider did not answer.' })
    let made = await row(c.id)
    assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt !== null, made.attentionToldAt !== null, made.completeAttempts], ['pending', 'capture_unanswered', true, true, 0])
    const refused = await staff.retryCheckout(c.id, new Date(), answering(async () => ({ ok: false, code: 'declined' })))
    assert.equal(refused.success, false)
    made = await row(c.id)
    assert.deepEqual([made.captureState, made.lastErrorCode, made.attentionToldAt !== null], ['failed', 'capture_failed', true])
    assert.deepEqual(await staff.retryCheckout(c.id, new Date(), options), { success: true, notice: 'The money has been taken.' })
    made = await row(c.id)
    assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt], ['captured', null, null])
    assert.equal(await db.payment.count({ where: { orderId: c.orderId } }), 1)
  })

  await t.test('payment dealt with: only a flagged checkout without an order, with a reason, of the flag that was shown', async () => {
    const c = await flagged('payment_mismatch', { status: 'PAYMENT_PENDING', paidAt: null })
    const good = await decide(c.id)
    const before = await row(c.id)
    for (const [decision, error] of [
      [{ ...good, reason: '   ' }, /reason/], [{ ...good, reason: 'x'.repeat(501) }, /reason/], [{ ...good, reason: 'a\u0000b' }, /reason/],
      [{ ...good, version: 'input_gone@2026-01-01T00:00:00.000Z' }, /changed since/],
    ] as const) {
      const result = await staff.dealWithCheckoutPayment(c.id, decision)
      assert.match(result.success ? '' : result.error, error)
    }
    assert.deepEqual(await row(c.id), before)
    const unflagged = await checkout({ paidAt: after(-90) })
    assert.equal((await staff.dealWithCheckoutPayment(unflagged.id, { ...good, version: (await listed(unflagged.id))!.version })).success, false)
    const ordered = await uncaptured('capture_failed')
    assert.equal((await staff.dealWithCheckoutPayment(ordered.id, await decide(ordered.id))).success, false)
    assert.deepEqual([(await row(unflagged.id)).settledByHandAt, (await row(ordered.id)).settledByHandAt, (await row(ordered.id)).status], [null, null, 'COMPLETED'])
  })

  await t.test('payment dealt with ends the checkout for good: cancelled unless ended already, nothing held, one entry', async () => {
    for (const [status, ended] of [['STARTED', 'CANCELLED'], ['PAYMENT_PENDING', 'CANCELLED'], ['PAID', 'CANCELLED'], ['FAILED', 'FAILED'], ['EXPIRED', 'EXPIRED'], ['CANCELLED', 'CANCELLED']] as const) {
      const c = await flagged('duplicate_payment', { status, attentionToldAt: new Date(), completeAttempts: 3, nextAttemptAt: new Date() })
      const { amountDue, currency } = await row(c.id)
      const decision = await decide(c.id, '  Refunded at the provider  ')
      const results = await Promise.all([staff.dealWithCheckoutPayment(c.id, decision), staff.dealWithCheckoutPayment(c.id, decision)])
      assert.deepEqual(results.map((r) => r.success).sort(), [false, true], status)
      const made = await row(c.id)
      assert.deepEqual(
        [made.status, made.settledByHandAt !== null, made.needsAttentionAt, made.lastErrorCode, made.attentionToldAt, made.completeAttempts, made.nextAttemptAt, made.frozenInput, made.holds.length],
        [ended, true, null, null, null, 0, null, null, 0], status,
      )
      const [entry, more] = await entries(c.id, 'cart_checkout_payment_dealt_with')
      assert.equal(more, undefined)
      const { at, ...said } = entry!.metadata as { at: string }
      assert.ok(!Number.isNaN(Date.parse(at)))
      assert.deepEqual([entry!.userId, said], [user.id, { checkoutId: c.id, code: 'duplicate_payment', amount: amountDue.toFixed(2), currency, reason: 'Refunded at the provider' }])
      // A later report of the payment makes nothing of it.
      await applyPaymentNotification(fake, notice({ reference: `fake_${c.id}`, state: 'authorised', amount: amountDue.toFixed(2), currency }), new Date())
      assert.equal((await row(c.id)).status, ended, status)
    }
  })

  await t.test('after payment dealt with the basket can be bought again, expires when old, and its person can be erased', async () => {
    const p = await item()
    const address = email()
    const cart = await basket([{ productId: p.id, quantity: 1 }], { contact: { name: 'Ada King Lovelace', email: address, phone: null } })
    const start = () => startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: '16.74', expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    const started = await start()
    assert.ok(started.ok, JSON.stringify(started))
    const id = started.checkout.id
    checkoutIds.push(id)
    await db.cartCheckout.update({ where: { id }, data: { status: 'PAID', paidAt: new Date(), needsAttentionAt: new Date(), lastErrorCode: 'payment_mismatch' } })
    const erase = () => db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [address] }))
    assert.equal((await erase()).code, 'webshop_payment_open')
    const blocked = await start()
    assert.equal(blocked.ok, false)

    assert.equal((await staff.dealWithCheckoutPayment(id, await decide(id))).success, true)
    const again = await start()
    assert.ok(again.ok && !again.resumed, JSON.stringify(again))
    checkoutIds.push(again.checkout.id)
    // Old enough, the basket expires although it has had a checkout that staff dealt with.
    await db.cart.update({ where: { id: cart.id }, data: { expiresAt: after(-60) } })
    await db.cartCheckout.update({ where: { id: again.checkout.id }, data: { holdExpiresAt: after(-1) } })
    await expireCarts(new Date())
    assert.equal((await db.cart.findUniqueOrThrow({ where: { id: cart.id } })).status, 'EXPIRED')
    assert.equal((await erase()).refused, null)
  })

  await t.test('checked: takes the flag off a checkout with an order and nothing else, and closes a capture still to be asked', async () => {
    for (const [code, captureState, closed] of [['capture_unanswered', 'pending', 'closed'], ['capture_failed', 'failed', 'failed'], ['receipt_exists', 'captured', 'captured']] as const) {
      const c = await uncaptured(code, { captureState })
      const order = () => db.salesOrder.findUniqueOrThrow({ where: { id: c.orderId }, include: { payments: true, lines: true } })
      const invoices = () => db.accountingSyncLog.findMany({ where: { referenceId: c.orderId } })
      const before = [await order(), await invoices()]
      const decision = await decide(c.id, 'Seen at the provider')
      assert.equal((await staff.markCheckoutChecked(c.id, { ...decision, reason: '' })).success, false)
      assert.equal((await staff.markCheckoutChecked(c.id, { ...decision, version: 'x' })).success, false)
      const results = await Promise.all([staff.markCheckoutChecked(c.id, decision), staff.markCheckoutChecked(c.id, decision)])
      assert.deepEqual(results.map((r) => r.success).sort(), [false, true], code)
      const made = await row(c.id)
      assert.deepEqual([made.status, made.captureState, made.needsAttentionAt, made.lastErrorCode, made.attentionToldAt, made.completeAttempts, made.settledByHandAt], ['COMPLETED', closed, null, null, null, 0, null], code)
      assert.deepEqual([await order(), await invoices()], before, code)
      const [entry, more] = await entries(c.orderId, 'cart_checkout_checked')
      assert.deepEqual([more, entry!.entityType, entry!.userId, (entry!.metadata as { code: string; reason: string }).code, (entry!.metadata as { reason: string }).reason], [undefined, 'SALES_ORDER', user.id, code, 'Seen at the provider'])
      // The job does not ask for the money again.
      const asked = { ...world.provider(), capture: async () => assert.fail('asked') }
      assert.equal((await recoverCheckouts(after(200), 50, { providerById: () => asked as never })).failed, 0)
      assert.equal((await row(c.id)).captureState, closed)
    }
    const unordered = await flagged('completion_failed')
    assert.equal((await staff.markCheckoutChecked(unordered.id, await decide(unordered.id))).success, false)
  })

  /** A provider whose capture answers are given by hand: `call(n)` waits for the n-th request. */
  function gated() {
    type Answer = (value: object) => void
    const calls: Array<{ amount: string; answer: Answer }> = []
    const provider = {
      ...world.provider(),
      capture: (_reference: string, amount: string) => new Promise<object>((resolve) => calls.push({ amount, answer: resolve })),
    }
    const call = async (n: number) => {
      for (let i = 0; i < 2000 && calls.length <= n; i++) await new Promise((resolve) => setTimeout(resolve, 5))
      const found = calls[n]
      assert.ok(found, `capture ${n} was not asked`)
      const answer = (over: object = {}) => found.answer({ ok: true, amount: found.amount, currency: 'GBP', ...over })
      return { ok: answer, refused: () => found.answer({ ok: false, code: 'declined' }) }
    }
    return { provider, call, options: { providerById: () => provider as never, providerTimeoutMs: 60_000 } }
  }
  const receipts = (orderId: string) => db.payment.count({ where: { orderId } })
  const state = async (id: string) => {
    const made = await row(id)
    return [made.captureState, made.lastErrorCode, made.needsAttentionAt !== null, made.attentionToldAt]
  }
  const check = async (id: string) => assert.equal((await staff.markCheckoutChecked(id, await decide(id, 'Seen at the provider'))).success, true)
  /** "Try again" of a capture, with "Checked" pressed while the provider is asked. */
  async function checkedMeanwhile(captureState = 'pending') {
    const c = await uncaptured('capture_failed', { captureState })
    const provider = gated()
    const trying = staff.retryCheckout(c.id, new Date(), provider.options)
    const call = await provider.call(0)
    await check(c.id)
    assert.equal((await row(c.id)).captureState, 'closed')
    return { ...c, call, trying }
  }

  await t.test('checked during try again: money taken all the same is recorded, from a capture that was pending or refused', async () => {
    for (const from of ['pending', 'failed']) {
      const c = await checkedMeanwhile(from)
      c.call.ok()
      assert.deepEqual(await c.trying, { success: true, notice: 'The money has been taken.' }, from)
      assert.deepEqual(await state(c.id), ['captured', null, false, null], from)
      assert.equal(await receipts(c.orderId), 1, from)
    }
  })

  await t.test('checked during the capture of the completion itself, after money was reported taken back: an answer that it was taken is recorded', async (tt) => {
    quiet(tt)
    const c = await checkout()
    const provider = gated()
    const completing = completeCheckout(c.id, new Date(), { provider: provider.provider as never, providerTimeoutMs: 60_000 })
    const call = await provider.call(0)
    const { amountDue, currency, paymentReference, salesOrderId } = await row(c.id)
    await applyPaymentNotification(fake, notice({ reference: paymentReference, state: 'failed', amount: amountDue.toFixed(2), currency }), new Date())
    assert.equal((await row(c.id)).lastErrorCode, 'payment_reversed')
    await check(c.id)
    call.ok()
    assert.equal((await completing).ok, true)
    assert.deepEqual(await state(c.id), ['captured', null, false, null])
    assert.equal(await receipts(salesOrderId!), 1)
  })

  await t.test('checked during try again: an answer of another amount, or a receipt that cannot be written, is flagged and staff are told', async (tt) => {
    quiet(tt)
    const wrong = await checkedMeanwhile()
    wrong.call.ok({ amount: '999.00' })
    const result = await wrong.trying
    assert.match(result.success ? result.notice : '', /money has been taken, and the checkout still needs a check\. .*another amount/)
    assert.deepEqual(await state(wrong.id), ['captured', 'payment_mismatch', true, null])
    assert.equal(await receipts(wrong.orderId), 0)

    const byHand = await checkedMeanwhile()
    await db.payment.create({ data: { orderId: byHand.orderId, amount: 1, currency: 'GBP', method: 'cash', paidAt: new Date() } })
    byHand.call.ok()
    await byHand.trying
    assert.deepEqual(await state(byHand.id), ['captured', 'receipt_exists', true, null])
    assert.equal(await receipts(byHand.orderId), 1)
  })

  await t.test('checked during try again: an answer that the money was not taken leaves the capture closed', async () => {
    const c = await checkedMeanwhile()
    c.call.refused()
    assert.deepEqual(await c.trying, { success: false, error: 'The money was not taken. The checkout was marked as checked while this ran, so IMS no longer asks for it.' })
    assert.deepEqual(await state(c.id), ['closed', null, false, null])
    assert.equal(await receipts(c.orderId), 0)
  })

  await t.test('checked during try again: money taken that cannot be written down is flagged, told, and can be asked again', async (tt) => {
    quiet(tt)
    const c = await checkedMeanwhile()
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_staff_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart_test_staff_receipt_fail'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_staff_receipt_fail BEFORE INSERT ON "payments" FOR EACH ROW EXECUTE FUNCTION cart_test_staff_receipt_fail()`)
    let result
    try {
      c.call.ok()
      result = await c.trying
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_staff_receipt_fail ON "payments"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_staff_receipt_fail()`)
    }
    assert.match(result.success ? '' : result.error, /^It did not work\. The payment provider answered, but IMS could not record it/)
    assert.deepEqual(await state(c.id), ['pending', 'capture_not_recorded', true, null])
    assert.equal((await staff.retryCheckout(c.id, new Date(), options)).success, true)
    assert.equal(await receipts(c.orderId), 1)
  })

  await t.test('two tries and one checked overlapping write one receipt, and both are told the money was taken', async () => {
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const first = staff.retryCheckout(c.id, new Date(), provider.options)
    const one = await provider.call(0)
    const second = staff.retryCheckout(c.id, new Date(), provider.options)
    const two = await provider.call(1)
    await check(c.id)
    one.ok()
    two.ok()
    const taken = { success: true, notice: 'The money has been taken.' }
    assert.deepEqual(await Promise.all([first, second]), [taken, taken])
    assert.deepEqual(await state(c.id), ['captured', null, false, null])
    assert.equal(await receipts(c.orderId), 1)
  })

  await t.test('money taken after another try recorded a refusal is recorded, checked or not', async () => {
    for (const checked of [false, true]) {
      const c = await uncaptured('capture_failed')
      const provider = gated()
      const first = staff.retryCheckout(c.id, new Date(), provider.options)
      const one = await provider.call(0)
      const second = staff.retryCheckout(c.id, new Date(), provider.options)
      ;(await provider.call(1)).refused()
      assert.equal((await second).success, false)
      assert.equal((await row(c.id)).captureState, 'failed')
      if (checked) await check(c.id)
      one.ok()
      assert.equal((await first).success, true)
      assert.deepEqual([(await state(c.id)).slice(0, 3), await receipts(c.orderId)], [['captured', null, false], 1], `checked: ${checked}`)
    }
  })

  await t.test('a paid checkout without an order cannot be checked away', async () => {
    const c = await flagged('input_gone', { frozenInput: Prisma.DbNull })
    assert.equal((await staff.markCheckoutChecked(c.id, await decide(c.id))).success, false)
    assert.ok((await row(c.id)).needsAttentionAt)
  })
})
