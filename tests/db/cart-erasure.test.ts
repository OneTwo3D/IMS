import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { checkoutShop } from '../helpers/cart-checkout-fixtures'

/** ERASURE OF BASKETS AND CHECKOUTS (lib/domain/erasure/cart-erasure) against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). */
const TOTALS = { subtotalForeign: 1, subtotalBase: 1, shippingForeign: 0, shippingBase: 0, taxForeign: 0, taxBase: 0, totalForeign: 1, totalBase: 1 }
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-erasure.test.ts would have been skipped')
}

test('erasure covers baskets and checkouts', { skip }, async (t) => {
  const shop = await checkoutShop()
  const { db, basket, deps, product, stock } = shop
  const { eraseCustomerPersonalData, eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCartsInTx, CART_ERASURE_REFUSED } = await import('@/lib/domain/erasure/cart-erasure')
  const { ERASURE_RECORD_ACTION } = await import('@/lib/domain/erasure/erasure-record')
  const { availableForBaskets } = await import('@/lib/domain/cart/checkout/holds')
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')

  const carts: string[] = []
  const customers: string[] = []
  const orders: string[] = []
  const made: string[] = []
  t.after(async () => {
    await db.cartCheckout.deleteMany({ where: { id: { in: made } } })
    await db.cart.deleteMany({ where: { id: { in: carts } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...customers, ...orders] } } })
    await db.customerClusterErasure.deleteMany({ where: { requestedCustomerId: { in: customers } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await db.customer.deleteMany({ where: { id: { in: customers } } })
    await shop.cleanUp()
  })

  const item = await product('erasure', { salesPriceBase: '13.73', oversellAllowed: false })
  await stock(item, 10)

  const email = () => `quillfeather.${randomUUID().slice(0, 12)}@example.test`
  async function customer(address: string | null) {
    const row = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: address }, select: { id: true } })
    customers.push(row.id)
    return row.id
  }
  async function order(data: { customerId?: string; customerEmail: string }) {
    const row = await db.salesOrder.create({ data: { orderNumber: `${shop.RUN}-O${orders.length}`, customerName: 'Zebediah Quillfeather', currency: 'GBP', ...TOTALS, ...data } as never, select: { id: true } })
    orders.push(row.id)
    return row.id
  }
  const personal = (address: string | null) => ({
    vatNumber: 'GB987654321', eori: 'GB987654321000', contactName: 'Zebediah Quillfeather', contactEmail: address, contactPhone: '+44 7700 900123',
    shipTo: { country: 'GB', postcode: 'ZQ1 9XY' }, billTo: { country: 'GB', postcode: 'ZQ1 9XY' }, codes: ['SAVE10'],
  })
  /** A basket of a customer, or of a guest (`owner` null), with personal data on it. */
  async function cart(owner: string | null, address: string | null, data: object = {}) {
    const row = await db.cart.create({
      data: {
        customerId: owner, guestTokenHash: owner ? null : randomUUID(), currency: 'GBP', expiresAt: new Date(Date.now() + 86_400_000),
        ...personal(address), lines: { create: [{ productId: item, quantity: 1, position: 0 }] }, ...data,
      } as never,
      select: { id: true },
    })
    carts.push(row.id)
    return row.id
  }
  async function checkout(cartId: string, status: string, data: object = {}) {
    const row = await db.cartCheckout.create({
      data: { cartId, cartVersion: 1, status: status as never, frozenInput: { contact: 'Zebediah Quillfeather' }, frozenQuote: {}, quoteHash: 'h', amountDue: '1.00', currency: 'GBP', holdExpiresAt: new Date(Date.now() + 600_000), ...data },
      select: { id: true },
    })
    made.push(row.id)
    return row.id
  }
  const read = (id: string) => db.cart.findUnique({ where: { id }, include: { lines: true } })
  const snapshot = async (id: string) => [await read(id), await db.cartCheckout.findMany({ where: { cartId: id }, orderBy: { id: 'asc' } })]
  const erase = (id: string) => eraseCustomerPersonalData(id, { trigger: 'ON_REQUEST', userId: null })
  const erased = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id } })).gdprAnonymisedAt !== null
  const available = async () => (await db.$transaction((tx) => availableForBaskets(tx, [item], new Date()))).get(item)!.toFixed()

  await t.test("erasing a customer deletes their open and expired baskets, blanks the converted ones and reaches guest baskets by e-mail", async () => {
    const address = email()
    const id = await customer(address)
    const open = await cart(id, null)
    const expired = await cart(id, address, { status: 'EXPIRED' })
    const converted = await cart(id, address, { status: 'CONVERTED' })
    const guest = await cart(null, `  ${address.toUpperCase()} `)
    const guestConverted = await cart(null, address, { status: 'CONVERTED' })
    const stranger = await cart(null, email())
    const noEmail = await cart(null, '')
    const other = await cart(await customer(email()), address) // another customer's basket is theirs, whatever e-mail it names

    const unordered = await checkout(open, 'STARTED')
    await db.cartStockHold.create({ data: { checkoutId: unordered, productId: item, quantity: '3', expiresAt: new Date(Date.now() + 600_000) } })
    const cancelled = await checkout(converted, 'CANCELLED')
    const orderId = await order({ customerId: id, customerEmail: address })
    const completed = await checkout(converted, 'COMPLETED', { salesOrderId: orderId })
    assert.equal(await available(), '7')

    const result = await erase(id)
    assert.ok(result.success, JSON.stringify(result))

    for (const gone of [open, expired, guest]) assert.equal(await read(gone), null)
    assert.equal(await db.cartLine.count({ where: { cartId: { in: [open, expired, guest] } } }), 0)
    assert.equal(await db.cartCheckout.findUnique({ where: { id: unordered } }), null)
    assert.equal(await db.cartStockHold.count({ where: { checkoutId: unordered } }), 0)
    assert.equal(await available(), '10')
    for (const [kept, tombstone] of [[converted, true], [guestConverted, false]] as const) {
      const row = (await read(kept))!
      assert.deepEqual([row.status, row.customerId, row.vatNumber, row.eori, row.contactName, row.contactEmail, row.contactPhone, row.shipTo, row.billTo, row.codes], ['CONVERTED', null, null, null, null, null, null, null, null, []])
      assert.equal(row.lines.length, 1)
      // A row has exactly one owner: the former customer's basket is left with a mark no token hashes to.
      assert.equal(row.guestTokenHash?.startsWith('erased:') ?? false, tombstone)
    }
    for (const row of await db.cartCheckout.findMany({ where: { id: { in: [cancelled, completed] } } })) assert.equal(row.frozenInput, null)
    for (const untouched of [stranger, noEmail, other]) assert.equal((await read(untouched))!.contactName, 'Zebediah Quillfeather')

    const record = await db.activityLog.findFirstOrThrow({ where: { action: ERASURE_RECORD_ACTION, entityId: id } })
    assert.equal((record.metadata as { counts: { carts: number } }).counts.carts, 5)
  })

  await t.test('an e-mail matches as written, never as a pattern, and no empty value matches', async () => {
    const stem = randomUUID().slice(0, 8)
    const lookalike = await cart(null, `aXb.${stem}@example.test`)
    const blank = await cart(null, '   ')
    const result = await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, emails: [`a_b.${stem}@example.test`, `%.${stem}@example.test`, '', '   '] }))
    assert.deepEqual(result, { refused: null, cartsErased: 0 })
    assert.ok(await read(lookalike))
    assert.ok(await read(blank))
  })

  for (const [name, status, data] of [
    ['PAID and not yet completed', 'PAID', { paidAt: new Date() }],
    ['with a payment pending', 'PAYMENT_PENDING', {}],
    ['flagged as a second payment with no order', 'FAILED', { needsAttentionAt: new Date(), lastErrorCode: 'duplicate_payment' }],
    ['flagged, paid and with no order', 'EXPIRED', { needsAttentionAt: new Date(), paidAt: new Date() }],
  ] as const) {
    await t.test(`erasure is refused while the customer has a checkout ${name}, and nothing is written`, async () => {
      const address = email()
      const id = await customer(address)
      const open = await cart(id, address)
      const paying = await cart(id, address)
      const held = await checkout(paying, status, data)
      const before = [await snapshot(open), await snapshot(paying)]
      const result = await erase(id)
      assert.deepEqual(result, { success: false, error: CART_ERASURE_REFUSED })
      assert.ok(!/Quillfeather|Zebediah|@/.test(CART_ERASURE_REFUSED))
      assert.equal(await erased(id), false)
      assert.deepEqual([await snapshot(open), await snapshot(paying)], before)
      // Once the order exists the same call succeeds.
      await db.cartCheckout.update({ where: { id: held }, data: { status: 'COMPLETED', needsAttentionAt: null, salesOrderId: await order({ customerId: id, customerEmail: address }) } })
      const again = await erase(id)
      assert.ok(again.success, JSON.stringify(again))
    })
  }

  await t.test('a flag on a checkout that took no money does not stop erasure', async () => {
    const id = await customer(email())
    const open = await cart(id, null)
    await checkout(open, 'FAILED', { needsAttentionAt: new Date() })
    const result = await erase(id)
    assert.ok(result.success, JSON.stringify(result))
    assert.equal(await read(open), null)
  })

  await t.test('a guest checkout that is PAID refuses the erasure of the customer with that e-mail', async () => {
    const address = email()
    const id = await customer(address)
    const guest = await cart(null, address.toUpperCase())
    await checkout(guest, 'PAID', { paidAt: new Date() })
    assert.deepEqual(await erase(id), { success: false, error: CART_ERASURE_REFUSED })
    assert.ok(await read(guest))
    assert.equal(await erased(id), false)
  })

  await t.test('erasing one order of a customer who stays reaches only guest baskets with its e-mail', async () => {
    const address = email()
    const id = await customer(address)
    const orderId = await order({ customerId: id, customerEmail: address })
    await order({ customerId: id, customerEmail: address })
    const own = await cart(id, address)
    const guest = await cart(null, address)
    const result = await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null })
    assert.ok(result.success && !result.already && !result.customerErased, JSON.stringify(result))
    assert.equal(await read(guest), null)
    assert.equal((await read(own))!.contactEmail, address)
  })

  await t.test('erasing one order is refused while a guest payment with its e-mail is pending', async () => {
    const address = email()
    const orderId = await order({ customerEmail: address })
    const guest = await cart(null, address)
    await checkout(guest, 'PAYMENT_PENDING')
    assert.deepEqual(await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null }), { success: false, error: CART_ERASURE_REFUSED })
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).erasedAt, null)
  })

  await t.test('a person with several records is refused before the storefront step, with nothing done for any of them', async () => {
    const address = email()
    const first = await customer(address)
    const second = await customer(address.toUpperCase())
    const open = await cart(first, address)
    const paying = await cart(second, address)
    await checkout(paying, 'PAID', { paidAt: new Date() })
    const { clusterForErasure } = await import('@/lib/domain/crm/cluster-resolver')
    const members = (await db.$transaction((tx) => clusterForErasure(tx, first))).ids
    assert.equal(members.length, 2, 'the fixture really is one person in two records')
    const asked: string[][] = []
    const options = { trigger: 'ON_REQUEST' as const, userId: null, expectedMemberIds: members, beforeMembers: async (ids: string[]) => { asked.push(ids); return null } }
    const result = await eraseCustomerClusterPersonalData(first, options)
    assert.deepEqual(result, { success: false, error: CART_ERASURE_REFUSED, erasedCustomerIds: [] })
    assert.deepEqual(asked, [])
    assert.equal(await db.customerClusterErasure.count({ where: { memberIds: { hasSome: members } } }), 0)
    assert.ok(await read(open))
    await db.cartCheckout.deleteMany({ where: { cartId: paying } })
    const again = await eraseCustomerClusterPersonalData(first, options)
    assert.ok(again.success, JSON.stringify(again))
    assert.equal(asked.length, 1)
  })

  await t.test('a saved request that is resumed is refused the same way, before the storefront step', async () => {
    const address = email()
    const id = await customer(address)
    const paying = await cart(id, address)
    const asked: string[][] = []
    const options = { trigger: 'ON_REQUEST' as const, userId: null, expectedMemberIds: [id], beforeMembers: async (ids: string[]) => { asked.push(ids); return 'the storefront is away' } }
    assert.deepEqual(await eraseCustomerClusterPersonalData(id, options), { success: false, error: 'the storefront is away', erasedCustomerIds: [] })
    await checkout(paying, 'PAYMENT_PENDING')
    assert.deepEqual(await eraseCustomerClusterPersonalData(id, options), { success: false, error: CART_ERASURE_REFUSED, erasedCustomerIds: [] })
    assert.equal(asked.length, 1)
  })

  await t.test('a checkout started through the service is gone with its hold, and the units are free for another basket', async () => {
    const own = await basket([{ productId: item, quantity: 4 }], { contact: { name: 'Zebediah Quillfeather', email: email(), phone: null } })
    carts.push(own.id)
    const address = (await read(own.id))!.contactEmail!
    const quote = await (await import('@/lib/domain/cart/basket/service')).quoteCart(own.id, own.owner, deps(), new Date())
    assert.ok(quote.ok && 'amountDue' in quote.value.quote, JSON.stringify(quote))
    const started = await startCheckout({ cartId: own.id, owner: own.owner, expectedTotal: quote.value.quote.amountDue, expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(started.ok, JSON.stringify(started))
    assert.equal(await available(), '6')
    await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, emails: [address] }))
    assert.equal(await read(own.id), null)
    assert.equal(await available(), '10')
  })
})
