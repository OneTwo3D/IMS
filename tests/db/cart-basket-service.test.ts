import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { CartFailure, CartOwner, CartResult } from '@/lib/domain/cart/basket/service'
import type { CartFault } from '@/lib/domain/cart/basket/input'

/** THE BASKET SERVICE (lib/domain/cart/basket) against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-basket-service.test.ts would have been skipped')
}

const DAY = 86_400_000

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const service = await import('@/lib/domain/cart/basket/service')
  const providers = await import('@/lib/domain/cart/providers/test-providers')
  return { db, service, providers }
}

function value<T>(result: CartResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result))
  return result.value
}
function refusal<T>(result: CartResult<T>): CartFailure {
  assert.ok(!result.ok, JSON.stringify(result))
  return result
}
/** The faults of an `invalid` refusal, as `field why` in order of field. */
function faults<T>(result: CartResult<T>): string[] {
  const failed = refusal(result)
  assert.equal(failed.code, 'invalid', JSON.stringify(failed))
  return failed.details!.map((fault: CartFault) => `${fault.field} ${fault.why}`).sort()
}

test('the basket service', { skip }, async (t) => {
  const { db, service, providers } = await setup()
  const { createCart, getCart, replaceCartLines, updateCart, quoteCart, cartToQuoteInput } = service
  const RUN = `BSK-${process.pid}-${randomUUID().slice(0, 8)}`
  const made = { carts: [] as string[], customers: [] as string[], products: [] as string[], currencies: [] as string[], fx: [] as string[], rates: [] as string[] }
  t.after(async () => {
    await db.cart.deleteMany({ where: { OR: [{ id: { in: made.carts } }, { customerId: { in: made.customers } }] } })
    await db.customer.deleteMany({ where: { id: { in: made.customers } } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.fxRate.deleteMany({ where: { id: { in: made.fx } } })
    await db.taxRate.deleteMany({ where: { id: { in: made.rates } } })
    await db.currency.deleteMany({ where: { code: { in: made.currencies } } })
  })

  const currency = async (code: string, active = true) => {
    if (await db.currency.findUnique({ where: { code } })) return
    await db.currency.create({ data: { code, name: code, symbol: code, active } })
    made.currencies.push(code)
  }
  await currency('GBP')
  await currency('EUR')
  await currency('XTS', false) // the ISO test code, switched off
  made.fx.push((await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: '1.17300000', fetchedAt: new Date('2026-11-30T00:00:00Z'), source: 'manual', manualOverride: true } })).id)

  const customer = async (data: object = {}) => {
    const row = await db.customer.create({ data: { firstName: RUN, lastName: 'Buyer', ...data } })
    made.customers.push(row.id)
    return row.id
  }
  const product = async (suffix: string, data: object = {}) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', ...data }, select: { id: true } })
    made.products.push(row.id)
    return row.id
  }

  const guest = async () => {
    const { cart, guestToken } = value(await createCart({ owner: { kind: 'guest' }, currency: 'GBP' }))
    made.carts.push(cart.id)
    const owner: CartOwner = { kind: 'guest', token: guestToken! }
    return { cart, owner, token: guestToken! }
  }
  const stored = (id: string) => db.cart.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { position: 'asc' } } } })
  const set = (id: string, data: object) => db.cart.update({ where: { id }, data })
  const assertExpiry = (expiresAt: string | Date, days: number, from: number) => {
    const at = new Date(expiresAt).getTime()
    assert.ok(at >= from + days * DAY && at <= Date.now() + days * DAY, `expected about ${days} days, got ${new Date(at).toISOString()}`)
  }

  await t.test('a guest basket returns its token once and stores only the hash', async () => {
    const { cart, owner, token } = await guest()
    assert.match(token, /^[0-9a-f]{64}$/)
    assert.equal((await stored(cart.id)).guestTokenHash, createHash('sha256').update(token).digest('hex'))
    const [row] = await db.$queryRaw<{ row: string }[]>`SELECT row_to_json(c)::text AS "row" FROM "carts" c WHERE "id" = ${cart.id}`
    assert.ok(!row!.row.includes(token), 'no column holds the token')
    assert.ok(!JSON.stringify(value(await getCart(cart.id, owner))).includes(token), 'no read gives it again')
    assert.notEqual((await guest()).token, token)
  })

  await t.test('a new basket is empty and active, of the web unless it says otherwise', async () => {
    const { cart } = await guest()
    assert.deepEqual({ ...cart, id: 'id', expiresAt: 'at' }, {
      id: 'id', owner: 'guest', customerId: null, channel: 'web', currency: 'GBP', customerType: 'private', vatNumber: null, eori: null,
      contact: { name: null, email: null, phone: null }, shipTo: null, billTo: null, codes: [], shippingOptionId: null, lines: [], status: 'ACTIVE', version: 1, expiresAt: 'at',
    })
    const second = value(await createCart({ owner: { kind: 'guest' }, currency: ' GBP ', channel: 'agent_1-x' }))
    made.carts.push(second.cart.id)
    assert.deepEqual([second.cart.channel, second.cart.currency], ['agent_1-x', 'GBP'])
    // The channel is of the creation alone.
    const changed = await updateCart(second.cart.id, { kind: 'guest', token: second.guestToken! }, 1, { channel: 'web' } as never)
    assert.deepEqual(faults(changed), ['patch unknown_key'])
    assert.equal((await stored(second.cart.id)).channel, 'agent_1-x')
  })

  await t.test('a guest basket expires 30 days out, a customer basket 90, and a write moves it on', async () => {
    const before = Date.now()
    const g = await guest()
    assertExpiry(g.cart.expiresAt, 30, before)
    const customerId = await customer()
    const mine = value(await createCart({ owner: { kind: 'customer', customerId }, currency: 'GBP' }))
    assert.equal(mine.guestToken, null)
    assert.deepEqual([mine.cart.owner, mine.cart.customerId, (await stored(mine.cart.id)).guestTokenHash], ['customer', customerId, null])
    assertExpiry(mine.cart.expiresAt, 90, before)
    const soon = new Date(Date.now() + DAY)
    for (const [id, owner, days] of [[g.cart.id, g.owner, 30], [mine.cart.id, { kind: 'customer', customerId }, 90]] as const) {
      await set(id, { expiresAt: soon })
      const at = Date.now()
      const written = value(await replaceCartLines(id, owner, 1, []))
      assertExpiry(written.expiresAt, days, at)
      await set(id, { expiresAt: soon })
      assertExpiry(value(await updateCart(id, owner, 2, {})).expiresAt, days, at)
    }
  })

  await t.test('the wrong token, another customer and an unknown id are all not_found with the same message', async () => {
    const g = await guest()
    const other = await guest()
    const [mineId, theirsId] = [await customer(), await customer()]
    const mine = value(await createCart({ owner: { kind: 'customer', customerId: mineId }, currency: 'GBP' })).cart
    const attempts: [string, CartOwner][] = [
      [g.cart.id, other.owner], [g.cart.id, { kind: 'guest', token: '' }], [g.cart.id, { kind: 'customer', customerId: mineId }],
      [mine.id, { kind: 'customer', customerId: theirsId }], [mine.id, g.owner], ['no-such-basket', g.owner], [`no\u0000basket`, g.owner],
    ]
    const answers = new Set<string>()
    for (const [id, owner] of attempts) {
      const results = [await getCart(id, owner), await replaceCartLines(id, owner, 1, []), await updateCart(id, owner, 1, {}), await quoteCart(id, owner, {} as never, new Date())]
      for (const result of results) answers.add(JSON.stringify(refusal<unknown>(result)))
    }
    assert.deepEqual([...answers], [JSON.stringify({ ok: false, code: 'not_found', message: 'No such basket.' })])
    assert.deepEqual([(await stored(g.cart.id)).version, (await stored(mine.id)).version], [1, 1])
  })

  await t.test('a write with a stale version is conflict and changes nothing', async () => {
    const { cart, owner } = await guest()
    const first = value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'p1', quantity: 2 }]))
    assert.equal(first.version, 2)
    const before = await stored(cart.id)
    for (const stale of [await replaceCartLines(cart.id, owner, 1, [{ productId: 'p2', quantity: 1 }]), await updateCart(cart.id, owner, 3, { eori: 'GB1' })]) {
      assert.deepEqual(refusal(stale), { ok: false, code: 'conflict', message: 'The basket has changed since it was read.', currentVersion: 2 })
    }
    assert.deepEqual(await stored(cart.id), before)
    assert.equal(value(await updateCart(cart.id, owner, 2, { eori: 'GB1' })).version, 3)
    assert.deepEqual(faults(await replaceCartLines(cart.id, owner, 1.5, [])), ['expectedVersion not_whole'])
  })

  await t.test('replaceCartLines merges duplicate products in the order they first appear', async () => {
    const { cart, owner } = await guest()
    const view = value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'b', quantity: 2 }, { productId: 'a', quantity: 1 }, { productId: ' b ', quantity: 3 }]))
    assert.deepEqual(view.lines, [{ productId: 'b', quantity: 5 }, { productId: 'a', quantity: 1 }])
    assert.deepEqual((await stored(cart.id)).lines.map((line) => [line.productId, line.quantity, line.position]), [['b', 5, 0], ['a', 1, 1]])
    // Replaced, not added to, and the positions start at 0 again.
    const again = value(await replaceCartLines(cart.id, owner, 2, [{ productId: 'a', quantity: 9999 }, { productId: 'no-such-product', quantity: 1 }]))
    assert.deepEqual(again.lines, [{ productId: 'a', quantity: 9999 }, { productId: 'no-such-product', quantity: 1 }])
    assert.deepEqual((await stored(cart.id)).lines.map((line) => line.position), [0, 1])
    assert.deepEqual(value(await getCart(cart.id, owner)), again)
  })

  await t.test('replaceCartLines refuses quantity 0, 1.5 and 10000 as invalid, every fault at once', async () => {
    const { cart, owner } = await guest()
    const refused = await replaceCartLines(cart.id, owner, 1, [
      { productId: 'a', quantity: 0 }, { productId: 'b', quantity: 1.5 }, { productId: 'c', quantity: 10000 },
      { productId: ' ', quantity: '2' as never }, { productId: 'x'.repeat(201), quantity: NaN }, { productId: 'd\nd', quantity: 1 }, null as never,
    ])
    assert.deepEqual(faults(refused), [
      'lines.0.quantity out_of_range', 'lines.1.quantity not_whole', 'lines.2.quantity out_of_range', 'lines.3.productId required', 'lines.3.quantity format',
      'lines.4.productId too_long', 'lines.4.quantity format', 'lines.5.productId format', 'lines.6 format',
    ])
    assert.deepEqual(faults(await replaceCartLines(cart.id, owner, 1, 'none' as never)), ['lines format'])
    // The merged quantity and the merged number of lines are what is bounded.
    assert.deepEqual(faults(await replaceCartLines(cart.id, owner, 1, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 5000 }, { productId: 'b', quantity: 5000 }])), ['lines.1.quantity out_of_range'])
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: `p${i}`, quantity: 1 }))
    assert.deepEqual(faults(await replaceCartLines(cart.id, owner, 1, many(201))), ['lines too_many'])
    assert.deepEqual([(await stored(cart.id)).version, (await stored(cart.id)).lines.length], [1, 0])
    assert.equal(value(await replaceCartLines(cart.id, owner, 1, [...many(200), { productId: 'p0', quantity: 1 }])).lines.length, 200)
  })

  await t.test('ten parallel replaceCartLines with the same version leave one line per product', async () => {
    const { cart, owner } = await guest()
    value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'old', quantity: 1 }]))
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => replaceCartLines(cart.id, owner, 2, [{ productId: 'a', quantity: i + 1 }, { productId: 'b', quantity: 1 }])))
    const won = results.filter((result) => result.ok)
    assert.equal(won.length, 1, JSON.stringify(results))
    for (const lost of results.filter((result) => !result.ok)) assert.deepEqual([refusal(lost).code, refusal(lost).currentVersion], ['conflict', 3])
    assert.deepEqual(value(await getCart(cart.id, owner)).lines, value(won[0]!).lines)
    assert.deepEqual((await stored(cart.id)).lines.map((line) => [line.productId, line.position]), [['a', 0], ['b', 1]])
  })

  await t.test('updateCart stores what it is given, trimmed, and leaves the rest', async () => {
    const { cart, owner } = await guest()
    value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'a', quantity: 1 }]))
    const view = value(await updateCart(cart.id, owner, 2, {
      customerType: 'business', vatNumber: '  DE123456789 ', eori: '   ', contact: { name: ' Ada ', email: ' ada@example.test ', phone: '' },
      shipTo: { country: 'DE', postcode: ' 10115 ', city: '', line1: 'Weg 1', state: null }, billTo: { country: 'GB' },
      codes: [' Save10 ', 'SAVE10', 'other'], shippingOptionId: ' A ',
    }))
    assert.deepEqual(view.vatNumber, 'DE123456789')
    assert.equal(view.eori, null)
    assert.deepEqual(view.contact, { name: 'Ada', email: 'ada@example.test', phone: null })
    assert.deepEqual(view.shipTo, { country: 'DE', postcode: '10115', city: null, line1: 'Weg 1', state: null })
    assert.deepEqual([view.billTo, view.codes, view.shippingOptionId, view.customerType, view.version], [{ country: 'GB' }, ['Save10', 'other'], 'A', 'business', 3])
    assert.deepEqual(view.lines, [{ productId: 'a', quantity: 1 }])
    // A change of address or of the lines leaves the chosen shipping option: the quote says whether it still applies.
    const moved = value(await updateCart(cart.id, owner, 3, { shipTo: { country: 'FR' } }))
    assert.deepEqual([moved.shippingOptionId, moved.vatNumber, moved.contact.name, moved.codes], ['A', 'DE123456789', 'Ada', ['Save10', 'other']])
    assert.equal(value(await replaceCartLines(cart.id, owner, 4, [])).shippingOptionId, 'A')
    const cleared = value(await updateCart(cart.id, owner, 5, { shipTo: null, billTo: null, vatNumber: null, shippingOptionId: '', codes: [], contact: { name: null, email: null, phone: null } }))
    assert.deepEqual([cleared.shipTo, cleared.billTo, cleared.vatNumber, cleared.shippingOptionId, cleared.codes, cleared.contact.name], [null, null, null, null, [], null])
  })

  await t.test('updateCart refuses every value out of bounds at once, and never says what was entered', async () => {
    const { cart, owner } = await guest()
    const long = (n: number) => 'z'.repeat(n)
    const refused = await updateCart(cart.id, owner, 1, {
      currency: 'eur', customerType: 'trade' as never, vatNumber: long(41), eori: 'secret\u0007', shippingOptionId: long(201),
      contact: { name: long(201), email: 'secret.example.test', phone: long(51), 'secret-key': 1 } as never,
      shipTo: { country: 'gb', postcode: long(201), 'secret-key': 'x' } as never, billTo: { city: 5 } as never,
      codes: ['secret', ' ', long(65), 7 as never],
    })
    assert.deepEqual(faults(refused), [
      'billTo.city format', 'billTo.country required', 'codes.1 required', 'codes.2 too_long', 'codes.3 format', 'contact unknown_key', 'contact.email format', 'contact.name too_long',
      'contact.phone too_long', 'currency format', 'customerType format', 'eori format', 'shipTo unknown_key', 'shipTo.country format', 'shipTo.postcode too_long', 'shippingOptionId too_long', 'vatNumber too_long',
    ])
    assert.doesNotMatch(JSON.stringify(refused), /secret|zzz|eur|trade/)
    assert.deepEqual(faults(await updateCart(cart.id, owner, 1, { codes: Array.from({ length: 21 }, (_, i) => `c${i}`) })), ['codes too_many'])
    assert.deepEqual(faults(await updateCart(cart.id, owner, 1, { codes: 'c' as never, shipTo: 'GB' as never, contact: null as never, currency: null as never })), ['codes format', 'contact format', 'currency required', 'shipTo format'])
    assert.equal((await stored(cart.id)).version, 1)
    // At the bounds, all is taken.
    const view = value(await updateCart(cart.id, owner, 1, {
      vatNumber: long(40), shippingOptionId: long(200), contact: { name: long(200), email: `a@${long(248)}.zz`, phone: long(50) },
      shipTo: { country: 'GB', line1: long(200) }, codes: [long(64), ...Array.from({ length: 19 }, (_, i) => `c${i}`), 'C0', ' c1 '],
    }))
    assert.deepEqual([view.codes.length, view.contact.email!.length], [20, 253])
  })

  await t.test('a stored address that does not fit the shape is read as absent', async () => {
    const { cart, owner } = await guest()
    for (const json of [[], 'GB', { postcode: 'x' }, { country: 'GB', houseName: 'x' }, { country: 'GB', city: 4 }]) {
      await set(cart.id, { shipTo: json, billTo: { country: 'GB' } })
      const view = value(await getCart(cart.id, owner))
      assert.deepEqual([view.shipTo, view.billTo], [null, { country: 'GB' }], JSON.stringify(json))
    }
  })

  await t.test('changing the currency is a basket write', async () => {
    const { cart, owner } = await guest()
    value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'a', quantity: 4 }]))
    const changed = value(await updateCart(cart.id, owner, 2, { currency: 'EUR' }))
    assert.deepEqual([changed.currency, changed.version, changed.lines], ['EUR', 3, [{ productId: 'a', quantity: 4 }]])
    const quoted = value(await quoteCart(cart.id, owner, deps(), new Date()))
    assert.equal(quoted.quote.currency, 'EUR')
    for (const code of ['XTS', 'ZZZ']) assert.deepEqual(faults(await updateCart(cart.id, owner, 3, { currency: code })), ['currency not_enabled'], code)
    assert.equal((await stored(cart.id)).currency, 'EUR')
  })

  await t.test('createCart refuses a currency, channel or customer it cannot take, together', async () => {
    const before = await db.cart.count()
    assert.deepEqual(faults(await createCart({ owner: { kind: 'customer', customerId: 'no-such-customer' }, currency: 'XTS', channel: 'Web shop' })), ['channel format', 'currency not_enabled', 'customerId unknown'])
    assert.deepEqual(faults(await createCart({ owner: { kind: 'guest' }, currency: '', channel: 'w'.repeat(33) })), ['channel format', 'currency required'])
    assert.equal(await db.cart.count(), before)
  })

  await t.test('an erased customer cannot own a new basket, and is answered as an unknown one', async () => {
    const erased = await customer({ gdprAnonymisedAt: new Date() })
    const answers = []
    for (const customerId of [erased, 'no-such-customer']) answers.push(await createCart({ owner: { kind: 'customer', customerId }, currency: 'GBP' }))
    assert.deepEqual(answers[0], answers[1])
    assert.deepEqual(refusal(answers[0]!).details, [{ field: 'customerId', why: 'unknown' }])
    assert.equal(await db.cart.count({ where: { customerId: erased } }), 0)
  })

  await t.test('a basket that is CONVERTED, EXPIRED or past its date refuses writes with not_found and is still read', async () => {
    for (const [data, status] of [[{ status: 'CONVERTED' }, 'CONVERTED'], [{ status: 'EXPIRED' }, 'EXPIRED'], [{ expiresAt: new Date(Date.now() - 1000) }, 'EXPIRED']] as const) {
      const { cart, owner } = await guest()
      await set(cart.id, data)
      const before = await stored(cart.id)
      for (const result of [await replaceCartLines(cart.id, owner, 1, []), await updateCart(cart.id, owner, 1, { currency: 'EUR' })]) {
        assert.deepEqual(refusal(result), { ok: false, code: 'not_found', message: 'No such basket.' }, JSON.stringify(data))
      }
      assert.deepEqual(await stored(cart.id), before)
      assert.equal(value(await getCart(cart.id, owner)).status, status)
    }
  })

  await t.test('a new basket gives a QuoteInput without locale and without contactEmailHash', async () => {
    const { cart } = await guest()
    const at = new Date('2026-12-01T10:00:00Z')
    assert.deepStrictEqual(cartToQuoteInput(cart, at), {
      lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null, shipTo: null, billTo: null, currency: 'GBP', codes: [], shippingOptionId: null, pricedAt: at.toISOString(),
    })
    assert.deepStrictEqual(cartToQuoteInput({ ...cart, owner: 'customer', customerId: 'c1' }, at).customer, { kind: 'customer', customerId: 'c1' })
  })

  // Deps as in tests/db/cart-gather-facts.test.ts: fixed providers, and a catalogue that knows the terms of the products given.
  function deps(products: string[] = []) {
    const terms = { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: null }
    return {
      db,
      shipping: providers.fixedShipping([{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' as const }]),
      duty: providers.fixedDuty({ state: 'usable', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }),
      balances: providers.fixedBalances([]),
      businessIds: providers.fixedBusinessId({ state: 'invalid' }),
      catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map(products.map((id) => [id, terms])) } }),
      rules: async () => ({ ok: true as const, rules: [] }),
      coupons: async () => [],
      roles: async () => [],
    }
  }

  await t.test('quoteCart prices with the given deps and returns reasons for an incomplete basket', async () => {
    const { cart, owner } = await guest()
    value(await replaceCartLines(cart.id, owner, 1, [{ productId: 'no-such-product', quantity: 1 }]))
    const incomplete = value(await quoteCart(cart.id, owner, deps(), new Date('2026-12-01T10:00:00Z')))
    assert.ok(incomplete.quote.status === 'incomplete')
    assert.ok(incomplete.quote.reasons.includes('product_unavailable') && incomplete.quote.reasons.includes('no_address'), JSON.stringify(incomplete.quote.reasons))
    assert.equal(incomplete.quote.pricedAt, '2026-12-01T10:00:00.000Z')
    assert.equal(incomplete.cart.version, 2)

    const priced = await product('priced', { salesPriceBase: '10.0000' })
    made.rates.push((await db.taxRate.create({ data: { name: 'GB VAT', rate: '0.2000', countryCode: 'gb', taxCategory: 'STANDARD', usedFor: 'BOTH' } })).id)
    value(await replaceCartLines(cart.id, owner, 2, [{ productId: priced, quantity: 3 }]))
    value(await updateCart(cart.id, owner, 3, { shipTo: { country: 'GB', postcode: 'CB1 1AA' }, shippingOptionId: 'A' }))
    const given = deps([priced])
    const complete = value(await quoteCart(cart.id, owner, given, new Date()))
    assert.equal(given.shipping.calls.length, 1)
    assert.deepEqual(complete.quote.lines.map((line) => [line.productId, line.quantity, line.unitPrice]), [[priced, 3, '10.00']])
    assert.equal(complete.quote.shipping?.net, '3.95')
  })

  await t.test('no price is stored', async () => {
    const columns = await db.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('carts', 'cart_lines')`
    assert.ok(columns.length > 20, 'the columns of both tables were read')
    assert.deepEqual(columns.filter((column) => ['numeric', 'money', 'real', 'double precision'].includes(column.data_type)), [])
    // Whole numbers are not amounts: these are all there are.
    assert.deepEqual(columns.filter((column) => column.data_type === 'integer').map((column) => `${column.table_name}.${column.column_name}`).sort(), ['cart_lines.position', 'cart_lines.quantity', 'carts.version'])
  })
})
