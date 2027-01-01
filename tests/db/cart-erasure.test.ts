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
  const { eraseCartsInTx, cartErasureRefusalInTx, CART_ERASURE_REFUSED } = await import('@/lib/domain/erasure/cart-erasure')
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

  const item = await product('erasure', { salesPriceBase: '13.73' })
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
    const result = await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [`a_b.${stem}@example.test`, `%.${stem}@example.test`, '', '   '] }))
    assert.deepEqual(result, { refused: null, code: null, cartsErased: 0 })
    assert.ok(await read(lookalike))
    assert.ok(await read(blank))
  })

  await t.test('an e-mail with letters or spaces outside ASCII is matched, both sides treated alike', async () => {
    const stem = randomUUID().slice(0, 8)
    // JavaScript lowers a capital dotted I to two characters, the database to one or none: only one side doing both would miss it.
    const dotted = await cart(null, `\u0130lker.${stem}@example.test`)
    const spaced = await cart(null, `\u00a0spaced.${stem}@example.test\u3000`)
    const result = await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [`\u0130lker.${stem}@example.test`, `spaced.${stem}@example.test`] }))
    assert.deepEqual(result, { refused: null, code: null, cartsErased: 2 })
    assert.deepEqual([await read(dotted), await read(spaced)], [null, null])
  })

  await t.test('the check before a cluster erasure locks no basket', async () => {
    const address = email()
    const id = await customer(address)
    const held = await cart(id, address)
    const pending = await checkout(held, 'PAYMENT_PENDING')
    const answer = await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${held} FOR UPDATE`
      return db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '1s'`)
        return cartErasureRefusalInTx(tx, [id])
      })
    }, { timeout: 20_000 })
    assert.equal(answer, CART_ERASURE_REFUSED)
    await db.cartCheckout.delete({ where: { id: pending } })
  })

  for (const [name, status, data] of [
    ['PAID and not yet completed', 'PAID', { paidAt: new Date() }],
    ['with a payment pending', 'PAYMENT_PENDING', {}],
    ['flagged as a second payment with no order', 'FAILED', { needsAttentionAt: new Date(), lastErrorCode: 'duplicate_payment' }],
    ['flagged for a payment that could not be confirmed', 'EXPIRED', { needsAttentionAt: new Date(), lastErrorCode: 'payment_unclear' }],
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
      assert.deepEqual(result, { success: false, error: CART_ERASURE_REFUSED, code: 'webshop_payment_open' })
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
    assert.deepEqual(await erase(id), { success: false, error: CART_ERASURE_REFUSED, code: 'webshop_payment_open' })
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
    assert.deepEqual(await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null }), { success: false, error: CART_ERASURE_REFUSED, code: 'webshop_payment_open' })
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
    assert.deepEqual(result, { success: false, code: 'webshop_payment_open', error: `Nothing was erased and the storefront was not asked. ${CART_ERASURE_REFUSED}`, erasedCustomerIds: [] })
    assert.deepEqual(asked, [])
    assert.equal(await db.customerClusterErasure.count({ where: { memberIds: { hasSome: members } } }), 0)
    assert.ok(await read(open))
    await db.cartCheckout.deleteMany({ where: { cartId: paying } })
    const again = await eraseCustomerClusterPersonalData(first, options)
    assert.ok(again.success, JSON.stringify(again))
    assert.equal(asked.length, 1)
  })

  /** A converted basket whose completed checkout names the order. */
  async function ordered(owner: string | null, address: string | null, orderId: string, data: object = {}) {
    const id = await cart(owner, address, { status: 'CONVERTED', ...data })
    const checkoutId = await checkout(id, 'COMPLETED', { salesOrderId: orderId })
    return { id, checkoutId }
  }
  const nameless = async (id: string) => {
    const row = (await read(id))!
    return [row.customerId, row.contactName, row.contactEmail, row.contactPhone, row.shipTo, row.billTo, row.vatNumber, row.eori, row.codes]
  }
  const NAMELESS = [null, null, null, null, null, null, null, null, []]
  const frozen = async (id: string) => (await db.cartCheckout.findUniqueOrThrow({ where: { id } })).frozenInput

  await t.test("erasing one order of a customer who stays blanks the basket that became that order, and no other", async () => {
    const address = email()
    const id = await customer(address)
    const orderId = await order({ customerId: id, customerEmail: address })
    const otherOrder = await order({ customerId: id, customerEmail: address })
    const gone = await ordered(id, address, orderId)
    const kept = await ordered(id, address, otherOrder)
    const own = await cart(id, address)
    const before = [await snapshot(kept.id), await snapshot(own)]
    const result = await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null })
    assert.ok(result.success && !result.already && !result.customerErased, JSON.stringify(result))
    assert.deepEqual(await nameless(gone.id), NAMELESS)
    assert.ok((await read(gone.id))!.guestTokenHash!.startsWith('erased:'))
    assert.equal(await frozen(gone.checkoutId), null)
    assert.deepEqual([await snapshot(kept.id), await snapshot(own)], before)
  })

  await t.test('the basket of a guest order is found by the order when its e-mail was changed or emptied', async () => {
    const id = await customer(email())
    const linked = await order({ customerId: id, customerEmail: email() }) // the order's e-mail is no longer the basket's
    const changed = await ordered(null, email(), linked)
    const result = await erase(id)
    assert.ok(result.success, JSON.stringify(result))
    assert.deepEqual(await nameless(changed.id), NAMELESS)
    assert.equal(await frozen(changed.checkoutId), null)

    const emptied = await order({ customerEmail: '' })
    const guest = await ordered(null, email(), emptied)
    const unconverted = await cart(null, email()) // not CONVERTED, though it has an order: deleted, as its status says
    const stray = await checkout(unconverted, 'COMPLETED', { salesOrderId: await order({ customerEmail: '' }) })
    const strayOrder = (await db.cartCheckout.findUniqueOrThrow({ where: { id: stray } })).salesOrderId!
    for (const orderId of [emptied, strayOrder]) {
      const one = await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null })
      assert.ok(one.success, JSON.stringify(one))
    }
    assert.deepEqual(await nameless(guest.id), NAMELESS)
    assert.equal(await frozen(guest.checkoutId), null)
    assert.equal(await read(unconverted), null)
    assert.equal(await frozen(stray), null)
  })

  await t.test('a payment that opens between two records of a person stops the run, which says what was erased; resumed, it says the same', async () => {
    const address = email()
    const first = await customer(address)
    const second = await customer(address.toUpperCase())
    const carted = new Map([[first, await cart(first, address)], [second, await cart(second, address)]])
    const { clusterForErasure } = await import('@/lib/domain/crm/cluster-resolver')
    const members = (await db.$transaction((tx) => clusterForErasure(tx, first))).ids
    let opened: string | null = null
    const asked: string[][] = []
    const options = { trigger: 'ON_REQUEST' as const, userId: null, expectedMemberIds: members, beforeMembers: async (ids: string[]) => { asked.push(ids); return null } }
    const result = await eraseCustomerClusterPersonalData(first, options, {
      eraseCustomer: async (memberId, eraseOptions) => {
        const done = await eraseCustomerPersonalData(memberId, eraseOptions)
        // A second connection: the other record's basket starts paying while the first record is being erased.
        opened ??= await checkout(carted.get(memberId === first ? second : first)!, 'PAYMENT_PENDING')
        return done
      },
    })
    const expected = { success: false, code: 'webshop_payment_open', error: `Erased so far under this request: 1 of 2 customer records. ${CART_ERASURE_REFUSED}` }
    assert.ok(!result.success)
    const [done] = result.erasedCustomerIds
    assert.deepEqual(result, { ...expected, erasedCustomerIds: [done] })
    assert.deepEqual([await erased(done!), await erased(done === first ? second : first)], [true, false])
    assert.deepEqual(await eraseCustomerClusterPersonalData(first, options), { ...expected, erasedCustomerIds: [] })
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
    assert.deepEqual(await eraseCustomerClusterPersonalData(id, options), { success: false, code: 'webshop_payment_open', error: `Erased so far under this request: 0 of 1 customer records. ${CART_ERASURE_REFUSED}`, erasedCustomerIds: [] })
    assert.equal(asked.length, 1)
  })

  await t.test("erasing a person blanks what staff wrote about their checkouts, after payment dealt with and after checked, and nothing else", async () => {
    const staff = await import('@/lib/domain/cart/checkout/staff')
    const user = await db.user.create({ data: { email: `erasure-staff-${randomUUID()}@example.test`, name: 'staff', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
    const entries: string[] = []
    // Free text that names the person in no way their records do: matching names cannot find it.
    const reason = 'Rang the neighbour at number 4, who takes the parcels'
    const flag = { needsAttentionAt: new Date(), lastErrorCode: 'capture_failed' }
    const decide = async (id: string) => ({ reason, userId: user.id, version: (await staff.listCheckoutsNeedingStaff(0, new Date())).rows.find((r) => r.id === id)!.version })
    async function dealtWith(cartId: string) {
      const id = await checkout(cartId, 'FAILED', { ...flag })
      assert.equal((await staff.dealWithCheckoutPayment(id, await decide(id))).success, true)
      return { id, entity: id }
    }
    async function checkedOrder(cartId: string, orderId: string | null) {
      const id = await checkout(cartId, 'COMPLETED', { ...flag, salesOrderId: orderId, paidAt: new Date() })
      assert.equal((await staff.markCheckoutChecked(id, await decide(id))).success, true)
      return { id, entity: orderId ?? id }
    }
    const said = async ({ id, entity }: { id: string; entity: string }) => {
      const rows = await db.activityLog.findMany({ where: { entityId: entity, action: { in: ['cart_checkout_payment_dealt_with', 'cart_checkout_checked'] }, metadata: { path: ['checkoutId'], equals: id } } })
      assert.equal(rows.length, 1)
      return rows[0]!.metadata as Record<string, unknown>
    }
    const all = async (list: { id: string; entity: string }[]) => {
      entries.push(...list.map((each) => each.entity))
      return Promise.all(list.map(said))
    }
    const blanked = async (list: { id: string; entity: string }[], before: Record<string, unknown>[]) => {
      for (const [index, each] of list.entries()) assert.deepEqual(await said(each), { ...before[index], reason: '[erased]' }, `entry ${index}`)
    }
    try {
      // A customer: a basket that goes, a basket that became an order, and a completed checkout whose order is gone from it.
      const address = email()
      const person = await customer(address)
      const converted = await cart(person, address, { status: 'CONVERTED' })
      const theirs = [
        await dealtWith(await cart(person, address)),
        await checkedOrder(converted, await order({ customerId: person, customerEmail: address })),
        await checkedOrder(converted, null),
      ]
      // An order of theirs that has since been moved to another customer: their own checkout's entry on it goes, an entry about another checkout stays.
      const movedOrder = await order({ customerId: person, customerEmail: address })
      theirs.push(await checkedOrder(await cart(person, address, { status: 'CONVERTED' }), movedOrder))
      const next = email()
      await db.salesOrder.update({ where: { id: movedOrder }, data: { customerId: await customer(next), customerEmail: next } })
      const foreign = await db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: movedOrder, action: 'cart_checkout_checked', tag: 'sales', level: 'INFO', description: 'x', userId: user.id, metadata: { checkoutId: `other-${randomUUID()}`, reason: 'about somebody else' } }, select: { id: true } })
      const theirsBefore = await all(theirs)
      assert.deepEqual(theirsBefore.map((each) => each.reason), [reason, reason, reason, reason])

      // A guest order: its own basket, and another basket of the same e-mail.
      const guestAddress = email()
      const guestOrder = await order({ customerEmail: guestAddress })
      const guests = [await checkedOrder(await cart(null, guestAddress, { status: 'CONVERTED' }), guestOrder), await dealtWith(await cart(null, guestAddress))]
      // An order whose basket is gone already: its entry is found by the order.
      const lone = await order({ customerEmail: email() })
      const loneCart = await cart(null, email(), { status: 'CONVERTED' })
      const loneEntry = await checkedOrder(loneCart, lone)
      await db.cartCheckout.update({ where: { id: loneEntry.id }, data: { cartId: null } })
      const guestsBefore = await all(guests)
      const loneBefore = await all([loneEntry])

      const others = [await dealtWith(await cart(null, email()))]
      const othersBefore = await all(others)

      assert.ok((await erase(person)).success)
      await blanked(theirs, theirsBefore)
      assert.equal(((await db.activityLog.findUniqueOrThrow({ where: { id: foreign.id } })).metadata as { reason: string }).reason, 'about somebody else')
      assert.deepEqual(await Promise.all(guests.map(said)), guestsBefore, 'not the customer\'s')
      for (const orderId of [guestOrder, lone]) {
        const result = await eraseOrderPersonalData(orderId, { trigger: 'ON_REQUEST', userId: null })
        assert.ok(result.success, JSON.stringify(result))
      }
      await blanked(guests, guestsBefore)
      await blanked([loneEntry], loneBefore)
      assert.deepEqual(await Promise.all(others.map(said)), othersBefore)
    } finally {
      await db.activityLog.deleteMany({ where: { OR: [{ userId: user.id }, { entityId: { in: entries } }] } })
      await db.user.delete({ where: { id: user.id } })
    }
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
    await db.$transaction((tx) => eraseCartsInTx(tx, { customerId: null, orderIds: [], emails: [address] }))
    assert.equal(await read(own.id), null)
    assert.equal(await available(), '10')
  })
})
