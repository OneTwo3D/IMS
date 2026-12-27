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
  const session = { role: 'WAREHOUSE' as import('@/lib/permissions').Role, id: '', fresh: true }
  const allow = async (permission: import('@/lib/permissions').Permission) => {
    if (!hasPermission(session.role, permission)) throw new PermissionDeniedError(`Forbidden: missing permission ${permission}`, permission)
    return { user: { id: session.id, role: session.role } }
  }
  // Two functions, as in the program: the fresh one also refuses a sign-in that is not fresh.
  class NotFresh extends Error {}
  const allowFresh = async (permission: import('@/lib/permissions').Permission) => {
    const allowed = await allow(permission)
    if (!session.fresh) throw new NotFresh()
    return allowed
  }
  mock.module('@/lib/auth/server', {
    namedExports: {
      requirePermission: allow, requireFreshPermission: allowFresh,
      freshAuthFailureResult: (error: unknown) => (error instanceof NotFresh ? { freshAuthRequired: true } : null),
    },
  })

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
    await db.cartCheckout.updateMany({ where: ours(), data: { businessIdCheckedAt: new Date() } })
    await db.notification.deleteMany({ where: { userId: user.id } })
    session.role = 'WAREHOUSE'
    session.fresh = true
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

  await t.test('the three actions need a fresh sign-in, the list does not', async () => {
    const c = await flagged('completion_failed')
    const before = await row(c.id)
    session.fresh = false
    const { rows } = await actions.listCartCheckoutsNeedingAttention()
    assert.deepEqual(rows.map((r) => r.id), [c.id])
    for (const call of [
      () => actions.retryCartCheckoutCompletion(c.id),
      () => actions.cartCheckoutPaymentDealtWith(c.id, 'Refunded at the provider', rows[0]!.version),
      () => actions.cartCheckoutChecked(c.id, 'Seen', rows[0]!.version),
    ]) assert.deepEqual(await call(), { freshAuthRequired: true })
    assert.deepEqual(await row(c.id), before)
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
    // A page past the end is the last one: rows leave the list by a button, and the reader is not left on an empty page.
    const { rows, total, page, pageSize } = await staff.listCheckoutsNeedingStaff(7)
    assert.deepEqual([rows.length, total, page, pageSize], [3, 3, 0, 50])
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
    // The request before was not answered: a refusal now says nothing about what that one did.
    assert.match(refused.success ? '' : refused.error, /^The payment provider refused this request\. .*not known whether it was taken/)
    made = await row(c.id)
    assert.deepEqual([made.captureState, made.lastErrorCode, made.attentionToldAt !== null], ['failed', 'capture_unanswered', true])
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
    for (const [code, captureState, closed] of [['capture_unanswered', 'pending', 'closed'], ['capture_failed', 'failed', 'closed'], ['receipt_exists', 'captured', 'captured']] as const) {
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
    const calls: Array<{ amount: string; answer: Answer; fail: (error: Error) => void }> = []
    const provider = {
      ...world.provider(),
      capture: (_reference: string, amount: string) => new Promise<object>((resolve, reject) => calls.push({ amount, answer: resolve, fail: reject })),
    }
    const call = async (n: number) => {
      for (let i = 0; i < 2000 && calls.length <= n; i++) await new Promise((resolve) => setTimeout(resolve, 5))
      const found = calls[n]
      assert.ok(found, `capture ${n} was not asked`)
      const answer = (over: object = {}) => found.answer({ ok: true, amount: found.amount, currency: 'GBP', ...over })
      return { ok: answer, refused: () => found.answer({ ok: false, code: 'declined' }), lost: () => found.fail(new Error('down')) }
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

  const AFTER_CHECK = ['captured', 'captured_after_check', true, null]
  const takenAfterCheck = /^The money has been taken, and the checkout still needs a check\. The money was taken after this checkout had been marked as checked/

  await t.test('checked during try again: money taken all the same is recorded and flagged, from a capture that was pending or refused', async () => {
    for (const from of ['pending', 'failed']) {
      const c = await checkedMeanwhile(from)
      c.call.ok()
      const result = await c.trying
      assert.match(result.success ? result.notice : result.error, takenAfterCheck, from)
      assert.deepEqual(await state(c.id), AFTER_CHECK, from)
      assert.equal(await receipts(c.orderId), 1, from)
      assert.deepEqual((await listed(c.id))!.offer, { retry: false, dealtWith: false, checked: true }, from)
      await check(c.id)
      assert.deepEqual(await state(c.id), ['captured', null, false, null], from)
    }
  })

  await t.test('checked during the capture of the completion itself, after money was reported taken back: an answer that it was taken is recorded and flagged', async (tt) => {
    quiet(tt)
    const c = await checkout()
    const provider = gated()
    const completing = completeCheckout(c.id, new Date(), { provider: provider.provider as never, providerTimeoutMs: 60_000 })
    const call = await provider.call(0)
    const { amountDue, currency, paymentReference, salesOrderId } = await row(c.id)
    fake.set(paymentReference!, 'failed', { amount: amountDue.toFixed(2), currency }) // what it answers when asked
    await applyPaymentNotification(fake, notice({ reference: paymentReference, state: 'failed', amount: amountDue.toFixed(2), currency }), new Date())
    assert.equal((await row(c.id)).lastErrorCode, 'payment_reversed')
    await check(c.id)
    call.ok()
    assert.equal((await completing).ok, true)
    assert.deepEqual(await state(c.id), AFTER_CHECK)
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
    for (const result of await Promise.all([first, second])) assert.match(result.success ? result.notice : result.error, takenAfterCheck)
    assert.deepEqual(await state(c.id), AFTER_CHECK)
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
      assert.deepEqual([(await state(c.id)).slice(0, 3), await receipts(c.orderId)], [checked ? AFTER_CHECK.slice(0, 3) : ['captured', null, false], 1], `checked: ${checked}`)
    }
  })

  const UNKNOWN_AFTER_CHECK = ['closed', 'capture_unknown_after_check', true, null]

  await t.test('checked during try again and no answer: flagged as unknown, and another try records the money', async (tt) => {
    quiet(tt)
    const c = await checkedMeanwhile()
    c.call.lost()
    const result = await c.trying
    assert.match(result.success ? '' : result.error, /^The payment provider did not answer\. .*not known whether the money was taken/)
    assert.deepEqual(await state(c.id), UNKNOWN_AFTER_CHECK)
    assert.equal(await receipts(c.orderId), 0)
    assert.deepEqual((await listed(c.id))!.offer, { retry: true, dealtWith: false, checked: true })
    assert.deepEqual(await staff.retryCheckout(c.id, new Date(), options), { success: true, notice: 'The money has been taken.' })
    assert.deepEqual(await state(c.id), ['captured', null, false, null])
    assert.equal(await receipts(c.orderId), 1)
  })

  await t.test('checked during the capture of the completion itself and no answer: flagged as unknown, and staff are told', async (tt) => {
    quiet(tt)
    const c = await checkout()
    const provider = gated()
    const completing = completeCheckout(c.id, new Date(), { provider: provider.provider as never, providerTimeoutMs: 60_000 })
    const call = await provider.call(0)
    await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: after(-1), lastErrorCode: 'capture_failed' } })
    await check(c.id)
    call.lost()
    assert.equal((await completing).ok, true)
    assert.deepEqual(await state(c.id), UNKNOWN_AFTER_CHECK)
    await recoverCheckouts(after(200), 50, options)
    assert.equal(await db.notification.count({ where: { userId: user.id } }), 1)
    assert.deepEqual(await state(c.id).then((made) => made.slice(0, 3)), UNKNOWN_AFTER_CHECK.slice(0, 3))
  })

  await t.test('a capture that was checked and whose fate is unknown keeps saying so where another try is refused or the order is cancelled', async (tt) => {
    quiet(tt)
    for (const cancelled of [false, true]) {
      const c = await checkedMeanwhile()
      c.call.lost()
      await c.trying
      if (cancelled) await db.salesOrder.update({ where: { id: c.orderId }, data: { status: 'CANCELLED' } })
      const refusing = { providerById: () => ({ ...world.provider(), capture: async () => ({ ok: false, code: 'declined' }) }) as never }
      const result = await staff.retryCheckout(c.id, new Date(), refusing)
      assert.doesNotMatch(result.success ? '' : result.error, /money was not taken/i, String(cancelled))
      assert.match(result.success ? '' : result.error, /not known whether the money was taken/, String(cancelled))
      assert.equal((await row(c.id)).lastErrorCode, 'capture_unknown_after_check', String(cancelled))
    }
  })

  await t.test('try again from "could not be recorded" that is refused, or meets a cancelled order, keeps that reason and says nothing else', async (tt) => {
    quiet(tt)
    const refusing = { providerById: () => ({ ...world.provider(), capture: async () => ({ ok: false, code: 'declined' }) }) as never }
    for (const cancelled of [false, true]) {
      const c = await uncaptured('capture_not_recorded')
      if (cancelled) await db.salesOrder.update({ where: { id: c.orderId }, data: { status: 'CANCELLED' } })
      const result = await staff.retryCheckout(c.id, new Date(), refusing)
      const error = result.success ? '' : result.error
      assert.doesNotMatch(error, /money was not taken/i, String(cancelled))
      assert.match(error, cancelled ? /order of this checkout is cancelled.*may be taken/ : /refused this request.*may be taken/, String(cancelled))
      const made = await row(c.id)
      assert.deepEqual([made.lastErrorCode, made.needsAttentionAt !== null, made.attentionToldAt !== null], ['capture_not_recorded', true, true], String(cancelled))
    }
  })

  const refusingAll = { providerById: () => ({ ...world.provider(), capture: async () => ({ ok: false, code: 'declined' }) }) as never }
  const errorOf = (result: { success: boolean; error?: string; notice?: string }) => (result.success ? '' : result.error!)
  const OPEN_CODES = ['capture_not_recorded', 'capture_unanswered', 'capture_unknown_after_check'] as const
  const cancel = (orderId: string) => db.salesOrder.update({ where: { id: orderId }, data: { status: 'CANCELLED' } })
  const SAYS_NOT_TAKEN = /money was not taken|order is not paid/i

  /** Puts `method` of the checkout table in place of the real one until the answer is called: the client's methods cannot be mocked as such. */
  function intercept(name: 'findUnique' | 'findUniqueOrThrow', method: (args: { where: { id?: string }; select?: unknown }, real: () => Promise<unknown>) => Promise<unknown>) {
    const delegate = db.cartCheckout as unknown as Record<string, (args: never) => Promise<unknown>>
    const real = delegate[name]!
    delegate[name] = ((args: never) => method(args, () => real.call(delegate, args))) as never
    return () => {
      delegate[name] = real
    }
  }

  await t.test('a refusal says the money was not taken only where nothing before left it open', async (tt) => {
    quiet(tt)
    const c = await uncaptured('capture_failed')
    assert.match(errorOf(await staff.retryCheckout(c.id, new Date(), refusingAll)), /^The money was not taken\. The payment provider refused to take the money/)
    for (const code of OPEN_CODES) {
      const open = await uncaptured(code)
      const error = errorOf(await staff.retryCheckout(open.id, new Date(), refusingAll))
      assert.match(error, /^The payment provider refused this request\. /, code)
      assert.doesNotMatch(error, SAYS_NOT_TAKEN, code)
      assert.doesNotMatch((await listed(open.id))!.sentence, SAYS_NOT_TAKEN, code)
      const made = await row(open.id)
      assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt !== null, made.attentionToldAt !== null], ['failed', code, true, true], code)
      assert.equal((await listed(open.id))!.offer.checked, true, code)
      await check(open.id)
      assert.deepEqual(await state(open.id), ['closed', null, false, null], code)
    }
  })

  await t.test('a cancelled order: nobody is asked and the answer says so, with both facts where it was open', async (tt) => {
    quiet(tt)
    const failed = await uncaptured('capture_failed')
    await cancel(failed.orderId)
    const plain = errorOf(await staff.retryCheckout(failed.id, new Date(), refusingAll))
    assert.match(plain, /^The payment provider was not asked\. The order of this checkout is cancelled\./)
    assert.doesNotMatch(plain, SAYS_NOT_TAKEN)
    for (const code of OPEN_CODES) {
      const c = await uncaptured(code)
      await cancel(c.orderId)
      const error = errorOf(await staff.retryCheckout(c.id, new Date(), refusingAll))
      assert.match(error, /^The payment provider was not asked\. The order of this checkout is cancelled\. .*(may be taken|not known whether)/, code)
      assert.doesNotMatch(error, SAYS_NOT_TAKEN, code)
      assert.match((await listed(c.id))!.sentence, /^The order of this checkout is cancelled\. .*(may be taken|not known whether)/, code)
      assert.equal((await row(c.id)).lastErrorCode, code, code)
      await check(c.id)
      assert.deepEqual(await state(c.id), ['closed', null, false, null], code)
    }
  })

  await t.test('"Checked" during try again from a reason that left it open: no answer of this call says that the money was not taken', async () => {
    for (const code of OPEN_CODES) {
      const c = await uncaptured(code)
      const provider = gated()
      const trying = staff.retryCheckout(c.id, new Date(), provider.options)
      const call = await provider.call(0)
      await check(c.id)
      call.refused()
      const error = errorOf(await trying)
      assert.match(error, /^The payment provider refused this request\. .*still not known whether the money was taken/, code)
      assert.doesNotMatch(error, SAYS_NOT_TAKEN, code)
      assert.deepEqual(await state(c.id), ['closed', null, false, null], code)
    }
  })

  await t.test('"Checked" before the provider is asked: the answer says that nobody was asked', async () => {
    for (const code of [...OPEN_CODES, 'capture_failed'] as const) {
      const c = await uncaptured(code)
      // Pressed as the capture reads the checkout, after "Try again" has committed: the only read of the whole row by id there.
      let pressed = false
      const restore = intercept('findUnique', async (args, real) => {
        if (!pressed && !args.select && args.where.id === c.id) {
          pressed = true
          await check(c.id)
        }
        return real()
      })
      const result = await staff.retryCheckout(c.id, new Date(), refusingAll).finally(restore)
      const error = errorOf(result)
      assert.equal(pressed, true, code)
      assert.match(error, /^The payment provider was not asked\. The checkout was marked as checked while this ran/, code)
      assert.doesNotMatch(error, SAYS_NOT_TAKEN, code)
      if (code !== 'capture_failed') assert.match(error, /still not known whether the money was taken/, code)
    }
  })

  await t.test('checked while try again gets no answer: the flag and the closing are judged in one, under the lock of the checkout', async (tt) => {
    quiet(tt)
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const trying = staff.retryCheckout(c.id, new Date(), provider.options)
    const call = await provider.call(0)
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let locked = () => {}
    const holding = new Promise<void>((resolve) => (locked = resolve))
    // As "Checked" writes, held open while the answer fails to come.
    const checking = db.$transaction(async (tx) => {
      await tx.cartCheckout.update({ where: { id: c.id }, data: { captureState: 'closed', needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null } })
      locked()
      await released
    }, { timeout: 20_000 })
    await holding
    call.lost()
    await new Promise((resolve) => setTimeout(resolve, 500))
    release()
    await checking
    assert.match(errorOf(await trying), /^The payment provider did not answer\. .*not known whether the money was taken/)
    assert.deepEqual(await state(c.id), UNKNOWN_AFTER_CHECK)
  })

  await t.test('the note of no answer waits for the row as long as the other transactions on it may run', async (tt) => {
    quiet(tt)
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const trying = staff.retryCheckout(c.id, new Date(), provider.options)
    const call = await provider.call(0)
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let locked = () => {}
    const holding = new Promise<void>((resolve) => (locked = resolve))
    const slow = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${c.id} FOR UPDATE`
      locked()
      await released
    }, { timeout: 20_000 })
    await holding
    call.lost()
    // Longer than the five seconds a transaction without options may take.
    await new Promise((resolve) => setTimeout(resolve, 6_500))
    release()
    await slow
    await trying
    assert.equal((await row(c.id)).lastErrorCode, 'capture_unanswered')
  })

  await t.test('money taken that cannot be written down keeps saying so where an overlapping call got no answer meanwhile', async (tt) => {
    quiet(tt)
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const first = staff.retryCheckout(c.id, new Date(), provider.options)
    const one = await provider.call(0)
    const second = staff.retryCheckout(c.id, new Date(), provider.options)
    ;(await provider.call(1)).lost()
    await second
    assert.equal((await row(c.id)).lastErrorCode, 'capture_unanswered')
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_staff_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart_test_staff_receipt_fail'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_staff_receipt_fail BEFORE INSERT ON "payments" FOR EACH ROW EXECUTE FUNCTION cart_test_staff_receipt_fail()`)
    try {
      one.ok()
      await first
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_staff_receipt_fail ON "payments"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_staff_receipt_fail()`)
    }
    assert.deepEqual((await state(c.id)).slice(0, 2), ['pending', 'capture_not_recorded'])
  })

  await t.test('no answer to one try while another recorded the money: the answer goes by the row', async (tt) => {
    quiet(tt)
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const first = staff.retryCheckout(c.id, new Date(), provider.options)
    const one = await provider.call(0)
    const second = staff.retryCheckout(c.id, new Date(), provider.options)
    ;(await provider.call(1)).ok()
    assert.equal((await second).success, true)
    one.lost()
    assert.deepEqual(await first, { success: true, notice: 'The money has been taken.' })
    assert.deepEqual(await state(c.id), ['captured', null, false, null])
  })

  await t.test('a paid checkout whose reason changes as try again flags it is flagged all the same', async (tt) => {
    quiet(tt)
    const c = await checkout({ paidAt: after(-90) })
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    // Another writer changes the reason right after it was read outside any lock.
    let changed = false
    const restore = intercept('findUniqueOrThrow', async (args, real) => {
      const found = await real()
      if (!changed && args.where.id === c.id) {
        changed = true
        await db.cartCheckout.update({ where: { id: c.id }, data: { lastErrorCode: 'completion_failed' } })
      }
      return found
    })
    assert.equal((await staff.retryCheckout(c.id, new Date(), options).finally(restore)).success, false)
    assert.equal((await row(c.id)).needsAttentionAt !== null, true)
  })

  await t.test('try again where the payment provider is not available is refused before anything is changed', async () => {
    for (const c of [await uncaptured('capture_failed', { captureState: 'failed' }), await uncaptured('capture_unanswered'), await overdue('authorised')]) {
      const before = await row(c.id)
      const result = await staff.retryCheckout(c.id, new Date(), { providerById: () => null })
      assert.deepEqual(result, { success: false, error: 'The payment provider of this checkout is not available here. Look the payment up at the provider.' })
      assert.deepEqual(await row(c.id), before)
      // Another provider than the one the checkout stores is none.
      assert.equal((await staff.retryCheckout(c.id, new Date(), { providerById: () => ({ ...world.provider(), id: 'other' }) as never })).success, false)
      assert.deepEqual(await row(c.id), before)
    }
  })

  await t.test('try again of an open payment whose provider now reports another amount answers with that reason', async () => {
    const c = await overdue('authorised')
    fake.set(`fake_${c.id}`, 'authorised', { amount: '999.00' })
    const result = await staff.retryCheckout(c.id, new Date(), options)
    assert.match(result.success ? '' : result.error, /another amount or currency/)
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).lastErrorCode], ['PAYMENT_PENDING', 'payment_mismatch'])
  })

  await t.test('a paid checkout that was not flagged and that try again cannot complete is flagged then, and can be dealt with', async (tt) => {
    quiet(tt)
    const c = await checkout({ paidAt: after(-90) })
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    await db.setting.deleteMany({ where: { key: 'cart_engine_enabled' } })
    const result = await staff.retryCheckout(c.id, new Date(), options)
    assert.match(result.success ? '' : result.error, /^The order could not be made\. The order could not be made, because its invoice/)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.needsAttentionAt !== null, made.attentionToldAt], ['PAID', 'invoice_not_queued', true, null])
    assert.deepEqual((await listed(c.id))!.offer, { retry: true, dealtWith: true, checked: false })
    assert.equal((await staff.dealWithCheckoutPayment(c.id, await decide(c.id))).success, true)
  })

  await t.test('no second notice of what was just read where try again made the order and its money was refused', async (tt) => {
    quiet(tt)
    const at = after(-30)
    const c = await flagged('completion_failed', { needsAttentionAt: at, attentionToldAt: at })
    const refusing = { providerById: () => ({ ...world.provider(), capture: async () => ({ ok: false, code: 'declined' }) }) as never }
    const result = await staff.retryCheckout(c.id, new Date(), refusing)
    assert.match(result.success ? result.notice : '', /order has been made, and the checkout still needs a check\. .*refused to take the money/)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.attentionToldAt !== null], ['COMPLETED', 'capture_failed', true])
    await recoverCheckouts(after(100), 50, options)
    assert.equal(await db.notification.count({ where: { userId: user.id } }), 0)
  })

  /**
   * HOLDS A WRITE: an insert into `table` of a row matching `when` waits for a lock this test holds, inside the transaction that writes it, with
   * everything that transaction has locked. `reached` answers once one waits; `waiting` once `n` further sessions wait for that one.
   */
  async function holdInsert(tt: TestContext, table: 'customers' | 'sales_orders', when: string) {
    const key = 911_000 + Math.floor(Math.random() * 1000)
    const fn = `cart_test_staff_hold_${key}`
    await db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NEW; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON "${table}" FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${fn}()`)
    let open!: () => void
    const released = new Promise<void>((resolve) => { open = resolve })
    let taken!: () => void
    const locked = new Promise<void>((resolve) => { taken = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${key})`)
      taken()
      await released
    }, { maxWait: 10_000, timeout: 60_000 })
    await locked
    const release = async () => { open(); await holder }
    tt.after(async () => {
      await release()
      await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON "${table}"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`)
    })
    const until = async (query: () => Promise<number>, n: number, what: string) => {
      for (let i = 0; i < 1000; i++) {
        if ((await query()) >= n) return
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.fail(what)
    }
    const stopped = () => db.$queryRaw<{ pid: number }[]>`SELECT "pid" FROM pg_locks WHERE "locktype" = 'advisory' AND "objid" = ${key}::int::oid AND NOT "granted"`
    return {
      release,
      reached: () => until(async () => (await stopped()).length, 1, 'the write was not reached'),
      waiting: async (n: number) => {
        const [first] = await stopped()
        await until(async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS "n" FROM pg_stat_activity WHERE ${first!.pid}::int = ANY(pg_blocking_pids("pid"))`)[0]!.n), n, `nothing waits for the held write`)
      },
    }
  }
  const holdOrder = (tt: TestContext, address: string) => holdInsert(tt, 'sales_orders', `NEW."customerEmail" = '${address}'`)
  const holdCustomer = (tt: TestContext, address: string) => holdInsert(tt, 'customers', `NEW."email" = '${address}'`)
  const ordersOf = (address: string) => db.salesOrder.count({ where: { customerEmail: address } })
  const reversed = async (id: string) => {
    const { amountDue, currency, paymentReference } = await row(id)
    fake.set(paymentReference!, 'failed', { amount: amountDue.toFixed(2), currency }) // what it answers when asked
    return applyPaymentNotification(fake, notice({ reference: paymentReference, state: 'failed', amount: amountDue.toFixed(2), currency }), new Date())
  }

  await t.test('overlap: "Payment dealt with" while try again writes the order waits for it and is refused', async (tt) => {
    const c = await flagged('completion_failed')
    const decision = await decide(c.id)
    const held = await holdOrder(tt, c.address)
    const trying = staff.retryCheckout(c.id, new Date(), options)
    await held.reached()
    const dealing = staff.dealWithCheckoutPayment(c.id, decision)
    await held.waiting(1)
    await held.release()
    assert.equal((await trying).success, true)
    assert.equal((await dealing).success, false)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.settledByHandAt, await ordersOf(c.address)], ['COMPLETED', null, 1])
  })

  await t.test('overlap: "Payment dealt with" before try again writes the order wins, and no order is made', async (tt) => {
    quiet(tt)
    const c = await flagged('completion_failed')
    const decision = await decide(c.id)
    const held = await holdCustomer(tt, c.address)
    const trying = staff.retryCheckout(c.id, new Date(), options)
    await held.reached()
    assert.equal((await staff.dealWithCheckoutPayment(c.id, decision)).success, true)
    await held.release()
    assert.equal((await trying).success, false)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.settledByHandAt !== null, made.needsAttentionAt, made.lastErrorCode, await ordersOf(c.address)], ['CANCELLED', true, null, null, 0])
  })

  await t.test('overlap: "Payment dealt with" while try again asks about an open payment: the later answer changes nothing', async () => {
    const c = await overdue('authorised')
    let answer!: () => void
    let asked!: () => void
    const reached = new Promise<void>((resolve) => { asked = resolve })
    const { amountDue, currency } = await row(c.id)
    const slow = { ...world.provider(), status: () => new Promise((resolve) => { asked(); answer = () => resolve({ state: 'authorised', amount: amountDue.toFixed(2), currency }) }) }
    const trying = staff.retryCheckout(c.id, new Date(), { providerById: () => slow as never, providerTimeoutMs: 60_000 })
    await reached
    assert.equal((await staff.dealWithCheckoutPayment(c.id, await decide(c.id))).success, true)
    answer()
    assert.equal((await trying).success, false)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.settledByHandAt !== null, made.needsAttentionAt, await ordersOf(c.address)], ['CANCELLED', true, null, 0])
  })

  await t.test('overlap: "Checked" while try again writes the order finds nothing left to check', async (tt) => {
    const c = await flagged('completion_failed')
    const decision = await decide(c.id)
    const held = await holdOrder(tt, c.address)
    const trying = staff.retryCheckout(c.id, new Date(), options)
    await held.reached()
    const checking = staff.markCheckoutChecked(c.id, decision)
    await held.waiting(1)
    await held.release()
    assert.equal((await trying).success, true)
    assert.deepEqual(await checking, { success: false, error: 'This checkout no longer needs a check.' })
    assert.deepEqual([(await row(c.id)).captureState, await ordersOf(c.address)], ['captured', 1])
  })

  await t.test('overlap: the job while try again writes the order, flagged or not, makes no second one', async (tt) => {
    quiet(tt)
    for (const wasFlagged of [true, false]) {
      const c = wasFlagged ? await flagged('completion_failed', { paidAt: after(-90) }) : await checkout({ paidAt: after(-90) })
      const held = await holdOrder(tt, c.address)
      const trying = staff.retryCheckout(c.id, new Date(), options)
      await held.reached()
      // Past the two minutes the retry claims: an unflagged one is taken up by the job too, and waits for the same locks or fails on them.
      const job = recoverCheckouts(after(10), 50, options)
      // The job waits for the locked row: to tell of the flag, or to complete the unflagged one.
      await held.waiting(1)
      await held.release()
      assert.equal((await trying).success, true, String(wasFlagged))
      await job
      const made = await row(c.id)
      assert.deepEqual([made.status, made.needsAttentionAt, made.captureState, await ordersOf(c.address)], ['COMPLETED', null, 'captured', 1], String(wasFlagged))
      assert.equal(await receipts(made.salesOrderId!), 1)
    }
  })

  await t.test('overlap: the job while try again asks for the money leaves the capture alone', async () => {
    const c = await uncaptured('capture_failed', { completeAttempts: 0 })
    const provider = gated()
    const trying = staff.retryCheckout(c.id, new Date(), provider.options)
    const call = await provider.call(0)
    await recoverCheckouts(after(200), 50, provider.options)
    call.ok()
    assert.equal((await trying).success, true)
    await assert.rejects(provider.call(1), /was not asked/)
    assert.deepEqual([await state(c.id), await receipts(c.orderId)], [['captured', null, false, null], 1])
  })

  await t.test('overlap: money reported taken back while try again asks for it: no receipt, the report stands and is told', async () => {
    const c = await uncaptured('capture_failed')
    const provider = gated()
    const trying = staff.retryCheckout(c.id, new Date(), provider.options)
    const call = await provider.call(0)
    assert.equal((await reversed(c.id)).status, 200)
    call.ok()
    const result = await trying
    assert.match(result.success ? result.notice : result.error, /money has been taken, and the checkout still needs a check\. .*taken back/)
    assert.deepEqual(await state(c.id), ['captured', 'payment_reversed', true, null])
    assert.equal(await receipts(c.orderId), 0)
  })

  await t.test('overlap: money reported taken back before try again writes the order: no order, and staff are told', async (tt) => {
    quiet(tt)
    const c = await flagged('completion_failed', { attentionToldAt: new Date() })
    const held = await holdCustomer(tt, c.address)
    const trying = staff.retryCheckout(c.id, new Date(), options)
    await held.reached()
    assert.equal((await reversed(c.id)).status, 200)
    await held.release()
    assert.equal((await trying).success, false)
    const made = await row(c.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.attentionToldAt, await ordersOf(c.address)], ['PAID', 'payment_reversed', null, 0])
  })

  await t.test('a paid checkout without an order cannot be checked away', async () => {
    const c = await flagged('input_gone', { frozenInput: Prisma.DbNull })
    assert.equal((await staff.markCheckoutChecked(c.id, await decide(c.id))).success, false)
    assert.ok((await row(c.id)).needsAttentionAt)
  })

  // --- An order made with no VAT for an EORI that could not be checked: a person checks the number by hand ---

  /** An order made from a quote whose identifier is accepted unchecked. */
  async function unchecked() {
    const c = await checkout()
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, businessIdUnverified: true } as never } })
    const made = await completeCheckout(c.id, new Date(), { provider: fake })
    assert.ok(made.ok)
    return { ...c, orderId: made.orderId, orderNumber: made.orderNumber }
  }
  const press = (id: string) => actions.cartCheckoutBusinessIdChecked(id)
  const nothing = { retry: false, dealtWith: false, checked: false }
  const ALREADY = { success: true, notice: 'This EORI number was already marked as checked.' }

  await t.test('an order with an unchecked EORI gets an activity entry and a row with the order, also with the engine off', async () => {
    const before = await staff.countCheckoutsNeedingStaff()
    const c = await unchecked()
    const [entry, ...more] = await entries(c.orderId, 'cart_order_business_id_to_check')
    assert.deepEqual([more, entry!.entityType, entry!.level], [[], 'SALES_ORDER', 'WARNING'])
    assert.match(entry!.description, new RegExp(`${c.orderNumber}.*no VAT.*EORI`))
    await db.setting.deleteMany({ where: { key: 'cart_engine_enabled' } }) // switched off
    const found = (await listed(c.id))!
    assert.deepEqual([found.orderId, found.orderNumber, found.eoriToCheck, found.offer], [c.orderId, c.orderNumber, true, nothing])
    assert.match(found.sentence, /EORI/)
    assert.doesNotMatch(JSON.stringify([found, entry]), new RegExp(`${c.address}|Lovelace|CB1 1AA`))
    assert.equal(await staff.countCheckoutsNeedingStaff(), before + 1)
  })

  await t.test('an order whose identifier was checked gets neither, and cannot be marked', async () => {
    const c = await checkout()
    const made = await completeCheckout(c.id, new Date(), { provider: fake })
    assert.ok(made.ok)
    assert.deepEqual(await entries(made.orderId, 'cart_order_business_id_to_check'), [])
    assert.equal(await listed(c.id), undefined)
    assert.deepEqual(await press(c.id), { success: false, error: 'This checkout has no EORI number to check.' })
    assert.equal((await row(c.id)).businessIdCheckedAt, null)
  })

  await t.test('marking needs sales.process and a fresh sign-in', async () => {
    const c = await unchecked()
    for (const role of ['FINANCE', 'READONLY', 'SUPPLIER'] as const) {
      session.role = role
      await assert.rejects(() => press(c.id), /missing permission sales\.process/, role)
    }
    session.role = 'WAREHOUSE'
    session.fresh = false
    assert.deepEqual(await press(c.id), { freshAuthRequired: true })
    assert.equal((await row(c.id)).businessIdCheckedAt, null)
  })

  await t.test('two presses at once mark it once, with one entry; a later one says it was done already', async () => {
    const c = await unchecked()
    const results = await Promise.all([press(c.id), press(c.id)])
    assert.deepEqual(results.map((r) => ('success' in r && r.success ? r.notice : r)).sort(), [ALREADY.notice, 'Marked as checked.'].sort())
    const first = await row(c.id)
    assert.ok(first.businessIdCheckedAt)
    assert.equal(first.businessIdCheckedById, user.id)
    const done = await entries(c.orderId, 'cart_checkout_business_id_checked')
    assert.deepEqual(done.map((e) => e.userId), [user.id])
    assert.equal(await listed(c.id), undefined)
    assert.deepEqual(await press(c.id), ALREADY)
    assert.deepEqual(await row(c.id), first)
    assert.equal((await entries(c.orderId, 'cart_checkout_business_id_checked')).length, 1)
  })

  await t.test('a flagged order with an unchecked EORI is one row; each button takes only its own reason away', async () => {
    for (const order of ['flag first', 'number first']) {
      const c = await unchecked()
      await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: new Date(), lastErrorCode: 'receipt_exists' } })
      const found = (await listed(c.id))!
      assert.deepEqual([found.eoriToCheck, found.offer], [true, { ...nothing, checked: true }])
      assert.match(found.sentence, /already had a receipt.*EORI/)
      const checked = async () => assert.equal((await actions.cartCheckoutChecked(c.id, 'Seen', found.version) as { success: boolean }).success, true)
      const number = async () => assert.equal((await press(c.id) as { success: boolean }).success, true)
      if (order === 'flag first') {
        await checked()
        const left = (await listed(c.id))!
        assert.deepEqual([left.eoriToCheck, left.offer], [true, nothing])
        await number()
      } else {
        await number()
        const left = (await listed(c.id))!
        assert.deepEqual([left.eoriToCheck, left.offer], [false, { ...nothing, checked: true }])
        assert.doesNotMatch(left.sentence, /EORI/)
        await checked()
      }
      assert.equal(await listed(c.id), undefined, order)
    }
  })

  await t.test('the row goes with its order: erased, or gone from the checkout', async () => {
    const erased = await unchecked()
    await db.salesOrder.update({ where: { id: erased.orderId }, data: { erasedAt: new Date() } })
    const detached = await unchecked()
    await db.cartCheckout.update({ where: { id: detached.id }, data: { salesOrderId: null } })
    for (const c of [erased, detached]) {
      assert.equal(await listed(c.id), undefined)
      assert.deepEqual(await press(c.id), { success: false, error: 'This checkout has no EORI number to check.' })
    }
  })
})
