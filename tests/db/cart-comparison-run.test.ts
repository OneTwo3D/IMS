import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'

/**
 * THE DATABASE SIDE OF THE CART COMPARISON (lib/domain/cart/comparison/db-ports.ts) and a run over it against a real database; the shop and the
 * providers are stand-ins. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-comparison-run.test.ts would have been skipped')
}

const STARTED = 'cart_comparison_started_at'
const ROLES = 'cart_comparison_trade_roles'
const SURCHARGES = 'cart_currency_surcharges'

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const ports = await import('@/lib/domain/cart/comparison/db-ports')
  const run = await import('@/lib/domain/cart/comparison/run')
  const providers = await import('@/lib/domain/cart/providers/test-providers')
  return { db, ...ports, ...run, ...providers }
}

test('cart comparison in the database', { skip }, async (t) => {
  const { db, comparisonDbPorts, runCartComparison, fixedShipping, fixedDuty, fixedBalances, fixedBusinessId } = await setup()
  const ports = comparisonDbPorts()
  const RUN = `CMP-${process.pid}-${randomUUID().slice(0, 8)}`
  const made = { orders: [] as string[], products: [] as string[], fx: [] as string[], currencies: [] as string[] }
  const previous = await db.setting.findMany({ where: { key: { in: [STARTED, ROLES, SURCHARGES] } } })
  t.after(async () => {
    await db.salesOrder.deleteMany({ where: { id: { in: made.orders } } })
    await db.cartPriceObservation.deleteMany({ where: { productId: { in: made.products } } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.fxRate.deleteMany({ where: { id: { in: made.fx } } })
    await db.currency.deleteMany({ where: { code: { in: made.currencies } } })
    await db.setting.deleteMany({ where: { key: { in: [STARTED, ROLES, SURCHARGES] } } })
    for (const { key, value } of previous) await db.setting.create({ data: { key, value } })
  })
  const setting = async (key: string, value: string | null) => {
    await db.setting.deleteMany({ where: { key } })
    if (value !== null) await db.setting.create({ data: { key, value } })
  }
  let n = 0
  const order = async (over: { created?: string | null; connector?: string; handLinked?: boolean; link?: boolean; country?: string; billing?: string } = {}) => {
    const label = `${RUN}-${++n}`
    const created = over.created === undefined ? '2026-12-27T10:00:00Z' : over.created
    const row = await db.salesOrder.create({
      data: {
        orderNumber: label, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12,
        externalCreatedAt: created === null ? null : new Date(created),
        ...(over.country !== '' && { shippingAddress: { country: over.country ?? 'GB' } }),
        ...(over.billing && { billingAddress: { country: over.billing } }),
        ...(over.link !== false && { shoppingLinks: { create: { connector: over.connector ?? 'woocommerce', externalOrderId: label, handLinked: over.handLinked ?? false } } }),
      },
      select: { id: true },
    })
    made.orders.push(row.id)
    return { id: row.id, externalOrderId: label }
  }
  const mine = (refs: { salesOrderId: string }[]) => refs.map((ref) => ref.salesOrderId).filter((id) => made.orders.includes(id))
  const rowOf = (salesOrderId: string, over: object = {}) => ({
    salesOrderId, kind: 'LIVE' as const, status: 'MATCH' as const, cause: null, skipReason: null, region: 'GB' as const, tradeAccount: false, currency: 'GBP',
    orderCreatedAt: new Date('2026-12-27T10:00:00Z'), parts: [{ part: 'total' as const, woo: '1.00', ims: '1.00', diff: '0.00' }], marks: ['edited_since_order'],
    recordedFxRate: null, imsFxRate: null, fxRateDiffers: false, surchargePercent: null, surchargeDiffers: false, shopMarkup: null, wooScheme: 'domestic', imsScheme: 'domestic',
    trace: { status: 'complete' }, engineVersion: 1, comparedAt: new Date('2026-12-28T09:00:00Z'), ...over,
  })

  await t.test('the start of the comparison is stated once', async () => {
    await setting(STARTED, null)
    assert.equal(await ports.startLiveComparison(new Date('2026-12-01T00:00:00Z')), true)
    assert.equal(await ports.startLiveComparison(new Date('2026-12-02T00:00:00Z')), true)
    assert.equal((await db.setting.findUnique({ where: { key: STARTED } }))?.value, '2026-12-01T00:00:00.000Z')
    await setting(STARTED, null)
    await Promise.all([1, 2, 3].map((day) => ports.startLiveComparison(new Date(Date.UTC(2026, 11, day)))))
    assert.equal(await db.setting.count({ where: { key: STARTED } }), 1)
    for (const value of ['', 'yesterday', '1', '2026-13-40']) {
      await setting(STARTED, value)
      assert.equal(await ports.startLiveComparison(new Date('2026-12-02T00:00:00Z')), false, value)
      assert.deepEqual(await ports.pendingOrders(200), [], value)
      assert.equal((await db.setting.findUnique({ where: { key: STARTED } }))?.value, value, 'never overwritten')
    }
    const now = new Date('2026-12-21T00:00:00Z')
    for (const value of ['2026-02-30', '2026-13-01T00:00:00Z', '2026-12-20T24:00:00Z', '2062-01-01', '2026-12-22T00:00:00Z']) {
      await setting(STARTED, value)
      assert.equal(await ports.startLiveComparison(now), false, value)
    }
    for (const value of ['2026-12-20', '2024-02-29', '2026-12-21T01:00:00+01:00', '2026-12-21T00:00:30Z']) {
      await setting(STARTED, value)
      assert.equal(await ports.startLiveComparison(now), true, value)
    }
  })

  await t.test('pending orders: WooCommerce links, not linked by hand, created since the start, not yet compared, oldest first', async () => {
    await setting(STARTED, null)
    const late = await order({ created: '2026-12-27T12:00:00Z' })
    const early = await order({ created: '2026-12-27T08:00:00Z' })
    const atStart = await order({ created: '2026-12-20T00:00:00Z' })
    await order({ created: '2026-12-19T23:59:59Z' })
    await order({ created: null })
    await order({ connector: 'ebay' })
    await order({ handLinked: true })
    await order({ link: false })
    const replayed = await order({ created: '2026-12-27T09:00:00Z' })
    const compared = await order()
    await ports.save(rowOf(replayed.id, { kind: 'REPLAY' }))
    await ports.save(rowOf(compared.id))
    assert.deepEqual(mine(await ports.pendingOrders(200)), [], 'nothing before the comparison was on')
    await setting(STARTED, '2026-12-20T00:00:00.000Z')
    const refs = await ports.pendingOrders(200)
    assert.deepEqual(mine(refs), [atStart.id, early.id, replayed.id, late.id])
    assert.deepEqual(refs.find((ref) => ref.salesOrderId === early.id), { salesOrderId: early.id, externalOrderId: early.externalOrderId, orderCreatedAt: '2026-12-27T08:00:00.000Z' })
    assert.equal((await ports.pendingOrders(2)).length, 2)
  })

  await t.test('older orders: in the dates and regions, those not yet replayed first', async () => {
    const window = { from: new Date('2026-06-01T00:00:00Z'), to: new Date('2026-06-30T00:00:00Z') }
    const gb = await order({ created: '2026-06-02T00:00:00Z', country: 'JE' })
    const us = await order({ created: '2026-06-03T00:00:00Z', country: 'US' })
    const de = await order({ created: '2026-06-04T00:00:00Z', country: 'DE' })
    const ch = await order({ created: '2026-06-05T00:00:00Z', country: '', billing: 'CH' })
    const unknown = await order({ created: '2026-06-06T00:00:00Z', country: '' })
    await order({ created: '2026-05-31T23:00:00Z' })
    await order({ created: '2026-06-07T00:00:00Z', handLinked: true })
    await order({ created: '2026-06-07T00:00:00Z', connector: 'ebay' })
    const of = async (regions: Parameters<typeof ports.olderOrders>[0]['regions'], limit = 200, tried: string[] = []) => mine(await ports.olderOrders({ ...window, regions }, limit, tried))
    assert.deepEqual(await of([]), [gb.id, us.id, de.id, ch.id, unknown.id])
    // An order without a readable country in the IMS is left to the run, which reads the shop's.
    assert.deepEqual(await of(['GB', 'US']), [gb.id, us.id, unknown.id])
    assert.deepEqual(await of(['EU_BUSINESS']), [de.id, unknown.id])
    assert.deepEqual(await of(['CH']), [ch.id, unknown.id])
    await ports.save(rowOf(gb.id, { kind: 'REPLAY' }))
    await ports.save(rowOf(us.id))
    assert.deepEqual(await of([]), [us.id, de.id, ch.id, unknown.id, gb.id])
    assert.deepEqual(await of([], 2), [us.id, de.id])
    assert.deepEqual(await of([], 2, [us.id, de.id]), [ch.id, unknown.id])
    // Replayed ones come last, the longest ago compared first.
    await ports.save(rowOf(us.id, { kind: 'REPLAY', comparedAt: new Date('2026-12-27T00:00:00Z') }))
    assert.deepEqual(await of([]), [de.id, ch.id, unknown.id, us.id, gb.id])
    const replayed = (await ports.olderOrders({ ...window, regions: [] }, 200, [])).filter((ref) => made.orders.includes(ref.salesOrderId))
    assert.deepEqual(replayed.map((ref) => ref.replayed), [false, false, false, true, true])
  })

  await t.test('a price observation is added only when a price changes, and a first one is no change', async () => {
    const product = async (suffix: string, data: object) => {
      const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: suffix, type: 'SIMPLE', ...data }, select: { id: true } })
      made.products.push(row.id)
      return row.id
    }
    const changing = await product('A', { salesPriceBase: '10.0000' })
    const steady = await product('B', { salesPriceBase: '10.0000', salePriceBase: '8.0000' })
    const unpriced = await product('C', {})
    const rows = (productId: string) => db.cartPriceObservation.findMany({ where: { productId }, orderBy: { firstSeenAt: 'asc' } })
    const at = (day: number) => new Date(Date.UTC(2026, 11, day))
    const inForce = async (at: Date) => Object.fromEntries(await ports.pricesInForce([changing, steady, unpriced], at))
    const price = (regularPrice: string | null, salePrice: string | null, changedSince: boolean) => ({ regularPrice, salePrice, changedSince })

    await Promise.all([ports.recordPriceObservations(at(1)), ports.recordPriceObservations(at(1))])
    for (const id of [changing, steady, unpriced]) assert.equal((await rows(id)).length, 1)
    assert.deepEqual(await inForce(new Date(0)), {}, 'nothing was observed then')
    assert.deepEqual(await inForce(at(2)), { [changing]: price('10', null, false), [steady]: price('10', '8', false), [unpriced]: price(null, null, false) })

    await db.product.update({ where: { id: changing }, data: { salesPriceBase: '11.0000' } })
    await db.product.update({ where: { id: unpriced }, data: { salePriceBase: '0.0000' } })
    await ports.recordPriceObservations(at(3))
    await ports.recordPriceObservations(at(4))
    assert.deepEqual((await rows(changing)).map((row) => row.regularPrice?.toFixed(2)), ['10.00', '11.00'])
    assert.equal((await rows(steady)).length, 1)
    assert.deepEqual((await rows(unpriced)).map((row) => row.salePrice?.toFixed(2) ?? null), [null, '0.00'])
    assert.deepEqual(await inForce(at(2)), { [changing]: price('10', null, true), [steady]: price('10', '8', false), [unpriced]: price(null, null, true) })
    // At the instant of an observation it is the one in force.
    assert.deepEqual((await inForce(at(3)))[changing], price('11', null, false))
    assert.deepEqual(await ports.pricesInForce([], at(2)), new Map())
  })

  await t.test('only a LIVE row of an order given up after an error can be judged again, and a verdict is final', async () => {
    const givenUp = { status: 'SKIPPED' as const, skipReason: 'not_comparable_error', parts: [], marks: [], trace: null }
    const live = async (salesOrderId: string) => db.cartComparisonResult.findUniqueOrThrow({ where: { salesOrderId_kind: { salesOrderId, kind: 'LIVE' } } })
    const [broke, other, judged, replay, unlinked] = [await order(), await order(), await order(), await order(), await order({ link: false })]
    await ports.save(rowOf(broke.id, givenUp))
    await ports.save(rowOf(other.id, { ...givenUp, skipReason: 'not_comparable_provider' }))
    await ports.save(rowOf(judged.id))
    await ports.save(rowOf(replay.id, { ...givenUp, kind: 'REPLAY' }))
    await ports.save(rowOf(unlinked.id, givenUp))
    const label = async (id: string) => (await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { orderNumber: true } })).orderNumber!
    // Given up after an error, and no longer to be read from the shop: hand linked since, or without a creation date.
    const [handLinked, undated, lost] = [await order({ handLinked: true }), await order({ created: null }), await order({ link: false, created: null })]
    for (const { id } of [handLinked, undated, lost]) await ports.save(rowOf(id, givenUp))
    const found = await ports.givenUpOrders([await label(broke.id), other.id, judged.id, replay.id, unlinked.id, 'no-such-order', handLinked.id, await label(undated.id), lost.id])
    assert.deepEqual(found.refs.map((ref) => ref.salesOrderId), [broke.id])
    assert.deepEqual(found.notGivenUp, [other.id, judged.id, replay.id, 'no-such-order'])
    assert.deepEqual(found.cannotCompare, [
      { id: unlinked.id, missing: ['shop_link'] }, { id: handLinked.id, missing: ['shop_link'] },
      { id: await label(undated.id), missing: ['creation_date'] }, { id: lost.id, missing: ['shop_link', 'creation_date'] },
    ])
    assert.deepEqual((await ports.givenUpOrders([broke.id])).refs, found.refs, 'by id as by number')
    // Two orders may carry one number: a complete one does not hide one that cannot be judged.
    const [whole, broken] = [await order(), await order({ link: false })]
    for (const { id } of [whole, broken]) await ports.save(rowOf(id, givenUp))
    const shared = await label(whole.id)
    await db.salesOrder.update({ where: { id: broken.id }, data: { orderNumber: shared } })
    const both = await ports.givenUpOrders([shared])
    // Each is named by its own id, so the number is never said to be beyond judging while one of its orders is judged.
    assert.deepEqual([both.refs.map((ref) => ref.salesOrderId), both.notGivenUp, both.cannotCompare], [[whole.id], [], [{ id: broken.id, missing: ['shop_link'] }]])
    assert.deepEqual((await ports.givenUpOrders([shared, broken.id])).cannotCompare, [{ id: broken.id, missing: ['shop_link'] }], 'one order, named once')
    // The same where the other order of the number has its verdict already and was never given up.
    const [settled, stuck] = [await order(), await order({ link: false })]
    await ports.save(rowOf(settled.id))
    await ports.save(rowOf(stuck.id, givenUp))
    const twice = await label(settled.id)
    await db.salesOrder.update({ where: { id: stuck.id }, data: { orderNumber: twice } })
    assert.deepEqual((await ports.givenUpOrders([twice])).cannotCompare, [{ id: stuck.id, missing: ['shop_link'] }])
    // Another give-up does not take the error's place: it would stop blocking without a verdict.
    await ports.save(rowOf(broke.id, { ...givenUp, skipReason: 'not_comparable_provider' }))
    assert.equal((await live(broke.id)).skipReason, 'not_comparable_error')
    await ports.save(rowOf(broke.id, { status: 'FAIL', cause: 'unexplained', comparedAt: new Date('2026-12-29T09:00:00Z') }))
    assert.deepEqual([(await live(broke.id)).status, (await live(broke.id)).skipReason], ['FAIL', null])
    await ports.save(rowOf(broke.id))
    await ports.save(rowOf(other.id))
    await ports.save(rowOf(judged.id, { status: 'FAIL', cause: 'unexplained' }))
    assert.deepEqual([(await live(broke.id)).status, (await live(other.id)).status, (await live(judged.id)).status], ['FAIL', 'SKIPPED', 'MATCH'])
    // A skip that is a verdict on the order itself settles it too.
    const gone = await order()
    await ports.save(rowOf(gone.id, givenUp))
    await ports.save(rowOf(gone.id, { ...givenUp, skipReason: 'cancelled' }))
    assert.equal((await live(gone.id)).skipReason, 'cancelled')
  })

  await t.test('a LIVE row is final, a REPLAY row replaces its own', async () => {
    const one = await order()
    await ports.save(rowOf(one.id))
    await ports.save(rowOf(one.id, { status: 'FAIL', cause: 'unexplained' }))
    await Promise.all([ports.save(rowOf(one.id)), ports.save(rowOf(one.id))])
    await ports.save(rowOf(one.id, { kind: 'REPLAY', trace: null }))
    await ports.save(rowOf(one.id, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', surchargePercent: '2.00', recordedFxRate: '1.1730000000', imsFxRate: '1.17300000' }))
    const replayRow = () => db.cartComparisonResult.findUniqueOrThrow({ where: { salesOrderId_kind: { salesOrderId: one.id, kind: 'REPLAY' } } })
    assert.deepEqual((await replayRow()).trace, { status: 'complete' })
    await ports.save(rowOf(one.id, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', surchargePercent: '2.00', recordedFxRate: '1.1730000000', imsFxRate: '1.17300000', trace: null }))
    assert.equal((await replayRow()).trace, null, 'a second REPLAY without a trace takes the old one away')
    const stored = await db.cartComparisonResult.findMany({ where: { salesOrderId: one.id }, orderBy: { kind: 'asc' } })
    assert.deepEqual(stored.map((row) => [row.kind, row.status]), [['LIVE', 'MATCH'], ['REPLAY', 'FAIL']])
    assert.deepEqual(stored[0]!.parts, [{ part: 'total', woo: '1.00', ims: '1.00', diff: '0.00' }])
    assert.deepEqual(stored[0]!.marks, ['edited_since_order'])
    assert.deepEqual([stored[1]!.surchargePercent?.toFixed(2), stored[1]!.imsFxRate?.toFixed(8)], ['2.00', '1.17300000'])
    const gone = await order()
    await ports.save(rowOf(gone.id, { status: 'SKIPPED', skipReason: 'not_comparable_not_found', region: null, currency: null, parts: [], marks: [], trace: null }))
    const row = await db.cartComparisonResult.findUnique({ where: { salesOrderId_kind: { salesOrderId: gone.id, kind: 'LIVE' } } })
    assert.deepEqual([row?.region, row?.currency, row?.trace, row?.skipReason], [null, null, null, 'not_comparable_not_found'])
  })

  await t.test('a skipped replay never replaces a judged one', async () => {
    const one = await order()
    const stored = () => db.cartComparisonResult.findUniqueOrThrow({ where: { salesOrderId_kind: { salesOrderId: one.id, kind: 'REPLAY' } } })
    const skippedRow = (over: object = {}) => rowOf(one.id, { kind: 'REPLAY', status: 'SKIPPED', skipReason: 'deleted_product', region: null, parts: [], trace: null, comparedAt: new Date('2026-12-29T09:00:00Z'), ...over })
    await ports.save(skippedRow({ skipReason: 'cancelled' }))
    await ports.save(skippedRow())
    assert.equal((await stored()).skipReason, 'deleted_product', 'a skip replaces a skip')
    for (const status of ['MATCH', 'PASS_INPUT_CHANGED', 'FAIL']) {
      await ports.save(rowOf(one.id, { kind: 'REPLAY', status }))
      const before = await stored()
      await ports.save(skippedRow())
      await ports.save(skippedRow({ tradeAccount: true }))
      assert.deepEqual(await stored(), before, status)
    }
    await ports.save(rowOf(one.id, { kind: 'REPLAY', tradeAccount: true }))
    assert.equal((await stored()).tradeAccount, true, 'a judged trade replay replaces the row')
    for (let i = 0; i < 10; i++) {
      await db.cartComparisonResult.deleteMany({ where: { salesOrderId: one.id } })
      await Promise.all([ports.save(rowOf(one.id, { kind: 'REPLAY', status: 'FAIL' })), ports.save(skippedRow())])
      assert.equal((await stored()).status, 'FAIL', `run ${i}`)
    }
  })

  await t.test('rate, surcharges and trade roles', async () => {
    await setting(SURCHARGES, '{"EUR":"2"}')
    assert.deepEqual(await ports.imsSurcharges(), { EUR: '2' })
    await setting(SURCHARGES, 'not json')
    assert.equal(await ports.imsSurcharges(), null)
    await setting(SURCHARGES, null)
    assert.deepEqual(await ports.imsSurcharges(), {})
    await setting(ROLES, ' wholesale, ,trade ')
    assert.deepEqual(await ports.tradeRoles(), ['wholesale', 'trade'])
    await setting(ROLES, null)
    assert.deepEqual(await ports.tradeRoles(), [])
    for (const code of ['GBP', 'NOK']) {
      if (await db.currency.findUnique({ where: { code } })) continue
      await db.currency.create({ data: { code, name: code, symbol: code } })
      made.currencies.push(code)
    }
    const fx = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: '13.50000000', fetchedAt: new Date('2026-12-01T00:00:00Z'), source: 'manual', manualOverride: true } })
    made.fx.push(fx.id)
    assert.equal(await ports.imsFxRate('NOK', new Date('2026-12-02T00:00:00Z')), '13.50000000')
    assert.equal(await ports.imsFxRate('NOK', new Date('2020-01-01T00:00:00Z')), null)
  })

  await t.test('a run writes its rows, the observations and the start setting, and nothing else', async () => {
    await setting(STARTED, null)
    const counts = async () => Promise.all([db.salesOrder.count(), db.salesOrderLine.count(), db.accountingSyncLog.count(), db.activityLog.count(), db.shoppingSyncLog.count()])
    const product = await db.product.create({ data: { sku: `${RUN}-RUN`, name: 'run', type: 'SIMPLE', salesPriceBase: '100.0000' }, select: { id: true } })
    made.products.push(product.id)
    const first = await order({ created: '2026-12-29T10:00:00Z' })
    const second = await order({ created: '2026-12-29T11:00:00Z' })
    const before = await counts()
    const wcOrder = {
      id: 1, status: 'completed', currency: 'GBP', customer_id: 0, created_via: 'checkout', date_created_gmt: '2026-12-29T10:00:00', total: '126.00', total_tax: '21.00',
      meta_data: [], billing: { country: 'GB' }, shipping: { country: 'GB' }, line_items: [{ subtotal: '100.00', total: '100.00', product_id: 1, quantity: 1 }],
      shipping_lines: [{ method_id: 'calcurates', instance_id: '1', method_title: 'Courier', total: '5.00' }], fee_lines: [], coupon_lines: [], refunds: [],
    }
    const shop = {
      missingSetting: async () => null,
      fixedPriceProducts: async () => new Map<string, string[]>(),
      aeliaMarkups: async () => ({}),
      readOrder: async () => ({ ok: true as const, order: wcOrder as never }),
      catalogue: async () => ({ ok: true as const, value: { productIdByExternal: { '1': product.id }, categoryIdByExternal: {}, brandIdByExternal: {}, sellableProductIds: [product.id], products: {}, ruleRows: [], coupons: {}, roles: {}, taxRates: [], settings: {}, deletedExternalIds: [], virtualProductIds: [] } }),
      liveDeps: async () => ({
        // The VAT rate is stated here: the database of a test run holds none, or one of another test.
        db: {
          product: db.product, setting: db.setting, fxRate: db.fxRate, organisation: db.organisation,
          taxRate: { findMany: async () => [{ id: 'vat-gb', name: 'GB VAT', rate: new Prisma.Decimal('0.2'), accountingTaxType: null, countryCode: 'GB', taxCategory: 'STANDARD', usedFor: 'BOTH', isCompound: false, reverseCharge: false, reportingCategory: null, components: [] }] },
        } as unknown as typeof db,
        shipping: fixedShipping([{ id: 'calcurates:1', label: 'Courier', courierKey: null, net: '5.00', dutiesIncluded: false, source: 'provider' }]),
        duty: fixedDuty({ state: 'none', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }),
        balances: fixedBalances([]), businessIds: fixedBusinessId({ state: 'not_checked' }),
        catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([[product.id, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }]]) } }),
        rules: async () => ({ ok: true as const, rules: [] }), coupons: async () => [], roles: async () => [],
      }),
    }
    // The replay catalogue needs a product for the line.
    const catalogue = await shop.catalogue()
    // The fact still holds `oversellAllowed`, which the engine no longer knows: facts recorded before are read all the same.
    ;(catalogue.value.products as Record<string, unknown>)[product.id] = {
      regular: '100', sale: null, saleFrom: null, saleTo: null,
      fact: { productId: product.id, sku: 'x', name: 'x', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: null, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD', parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, oversellAllowed: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false },
    }
    const all = { ...comparisonDbPorts(), ...shop, catalogue: async () => catalogue }
    const go = () => runCartComparison(all, { kind: 'LIVE', maxOrders: 200, now: new Date('2026-12-29T00:00:00Z') })
    const [a, b] = await Promise.all([go(), go()])
    assert.deepEqual([a.errors, b.errors, a.stopped, b.stopped], [0, 0, null, null])
    const stored = () => db.cartComparisonResult.findMany({ where: { salesOrderId: { in: [first.id, second.id] } } })
    assert.equal((await stored()).length, 2, JSON.stringify([a, b]))
    // The order as the fake shop has it is what the engine quotes: both are a MATCH, on every part.
    assert.deepEqual((await stored()).map((row) => [row.status, row.cause]), [['MATCH', null], ['MATCH', null]], JSON.stringify((await stored()).map((row) => row.parts)))
    const again = await go()
    assert.equal(again.compared + again.skipped + again.errors, 0, JSON.stringify(again))
    assert.equal((await stored()).length, 2)
    assert.deepEqual(await counts(), before)
    assert.equal(await db.cartPriceObservation.count({ where: { productId: product.id } }), 1)
  })
})
