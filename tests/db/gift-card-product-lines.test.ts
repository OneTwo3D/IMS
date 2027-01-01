import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * EVERY NEW ORDER LINE OF A GIFT CARD PRODUCT CARRIES THE GIFT CARD MARK, against a real Postgres, through the real writers: a new order, a draft
 * and a confirmed edit, a clone and the WooCommerce import. Exchanges are in tests/concurrency/return-exchange.concurrent.test.ts.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). No network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/gift-card-product-lines.test.ts would have been skipped.')
}

const session: { user: { id: null; role: string } } = { user: { id: null, role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => session,
    requireAuth: async () => session,
    requireRole: async () => session,
    requireApiAuth: async () => session,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })

/** Both writers reserve stock, which needs a warehouse open for sale and synced to the store. Switched off again afterwards. */
async function openWarehouse(db: Awaited<ReturnType<typeof load>>['db'], run: string) {
  return db.warehouse.create({ data: { code: `GC${run}`, name: `cards ${run}`, active: true, availableForSale: true, syncToStore: true }, select: { id: true } })
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const actions = await import('../../app/actions/sales')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  return { db, actions, importWcOrder }
}

// The shared database may carry accounting settings an earlier file left, under which a gift card order is refused until its liability account is mapped:
// these tests start with none and put them back.
let leftover: Array<{ key: string; value: string }> = []
test.before(async () => {
  if (skip) return
  const { db } = await load()
  leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }] }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((row) => row.key) } } })
})
test.after(async () => {
  if (skip) return
  const { db } = await load()
  for (const row of leftover) await db.setting.upsert({ where: { key: row.key }, create: row, update: { value: row.value } })
  await db.$disconnect()
})

test('new, edited and cloned lines of a gift card product are marked; other lines and existing lines are left alone', { skip }, async () => {
  const { db, actions } = await load()
  const run = randomUUID().slice(0, 8)
  const mk = (key: string, data: Record<string, unknown> = {}) => db.product.create({ data: { sku: `GP-${key}-${run}`, name: `${key} ${run}`, type: 'NON_INVENTORY', ...data } })
  const card = await mk('card', { giftCard: true })
  const parent = await mk('parent', { type: 'VARIABLE', giftCard: true })
  const variation = await mk('variation', { parentId: parent.id, giftCard: true })
  // A gift card parent says nothing about a variation that has no mark of its own.
  const denied = await mk('denied', { parentId: parent.id })
  const goods = await mk('goods')
  const added = await mk('added')
  const warehouse = await openWarehouse(db, run)
  const ids: string[] = []
  const marks = async (orderId: string) => Object.fromEntries((await db.salesOrderLine.findMany({ where: { orderId }, select: { sku: true, giftCard: true } }))
    .map((line) => [line.sku!.split('-')[1]!, line.giftCard]))
  const line = (p: { id: string; sku: string }) => ({ productId: p.id, sku: p.sku, description: p.sku, qty: 1, unitPriceForeign: 10 })
  const input = (products: Array<{ id: string; sku: string }>, isDraft: boolean) => ({ customerName: `Cards ${run}`, currency: 'GBP', shippingForeign: 0, isDraft, lines: products.map(line) })
  const edit = async (orderId: string, added: { id: string; sku: string }) => {
    const saved = await db.salesOrderLine.findMany({ where: { orderId }, orderBy: { id: 'asc' } })
    const version = (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { updatedAt: true } })).updatedAt.toISOString()
    const lines = [...saved.map((l) => ({ ...line({ id: l.productId!, sku: l.sku! }), orderLineId: l.id })), line(added)]
    const result = await actions.updateSalesOrder(orderId, { ...input([], false), lines } as never, version)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  try {
    for (const isDraft of [true, false]) {
      const created = await actions.createSalesOrder(input([card, variation, denied, goods], isDraft) as never)
      assert.equal(created.success, true, created.error)
      const id = created.order!.id
      ids.push(id)
      assert.deepEqual(await marks(id), { card: true, variation: true, denied: null, goods: null }, `new order, draft ${isDraft}`)
      await edit(id, parent)
      assert.deepEqual(await marks(id), { card: true, variation: true, denied: null, goods: null, parent: true }, `edited order, draft ${isDraft}`)
      // Nobody has said of a product added by an edit either: its line says nothing, not no.
      await edit(id, added)
      assert.deepEqual(await marks(id), { card: true, variation: true, denied: null, goods: null, parent: true, added: null }, `a goods line added, draft ${isDraft}`)
      await db.salesOrderLine.deleteMany({ where: { orderId: id, productId: added.id } })
    }

    // Unmarking a product rewrites nothing; marking one changes no line already on a confirmed order.
    await db.product.update({ where: { id: card.id }, data: { giftCard: false } })
    await db.product.update({ where: { id: goods.id }, data: { giftCard: true } })
    const confirmed = ids[1]!
    await edit(confirmed, card)
    assert.equal((await db.salesOrderLine.count({ where: { orderId: confirmed, productId: card.id, giftCard: true } })), 1, 'the line already marked keeps its mark')
    assert.equal((await db.salesOrderLine.count({ where: { orderId: confirmed, productId: goods.id, giftCard: null } })), 1, 'the continued line is left alone')

    // A clone is a new document: a line that says nothing takes the product's fact.
    const clone = await actions.cloneSalesOrder(confirmed)
    assert.equal(clone.success, true, clone.error)
    ids.push(clone.newId!)
    assert.equal((await db.salesOrderLine.count({ where: { orderId: clone.newId!, productId: goods.id, giftCard: true } })), 1)
    assert.equal((await db.salesOrderLine.count({ where: { orderId: clone.newId!, productId: denied.id, giftCard: null } })), 1)
  } finally {
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
    await db.warehouse.update({ where: { id: warehouse.id }, data: { active: false, availableForSale: false, syncToStore: false } })
  }
})

test('a notes-only edit of a confirmed order with no invoice that the webshop did not make keeps its gift card line: amounts and rates', { skip }, async () => {
  const { db, actions } = await load()
  const run = randomUUID().slice(0, 8)
  const card = await db.product.create({ data: { sku: `GN-card-${run}`, name: `card ${run}`, type: 'NON_INVENTORY', giftCard: true } })
  const goods = await db.product.create({ data: { sku: `GN-goods-${run}`, name: `goods ${run}`, type: 'NON_INVENTORY' } })
  const warehouse = await openWarehouse(db, run)
  const ownRate = (name: string, rate: number, accountingTaxType: string, taxCategory: 'STANDARD' | 'ZERO') => db.taxRate.create({ data: { name: `${name} ${run}`, rate, accountingTaxType, taxCategory, usedFor: 'SALES' }, select: { id: true, name: true } })
  // Not of the standard category: a goods line must not be rated on it.
  const noVat = await ownRate('No VAT', 0, 'NONE', 'ZERO')
  const standard = await ownRate('Standard', 0.2, 'OUTPUT2', 'STANDARD')
  // A line sent without a rate is rated as the store rates it: this run's rate is the store's default while it runs.
  const defaults = (await db.taxRate.findMany({ where: { isDefault: true }, select: { id: true } })).map((r) => r.id)
  await db.taxRate.updateMany({ where: { id: { in: defaults } }, data: { isDefault: false } })
  await db.taxRate.update({ where: { id: standard.id }, data: { isDefault: true } })
  // The store has one No VAT rate while this runs: any other is put aside and back.
  const others = (await db.taxRate.findMany({ where: { active: true, rate: 0, accountingTaxType: 'NONE', id: { not: noVat.id } }, select: { id: true } })).map((r) => r.id)
  await db.taxRate.updateMany({ where: { id: { in: others } }, data: { active: false } })
  const ids: string[] = []
  const money = async (orderId: string) => {
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { totalForeign: true, taxForeign: true, lines: { orderBy: { id: 'asc' }, select: { sku: true, taxForeign: true, taxRateId: true } } } })
    return { total: order.totalForeign.toFixed(2), tax: order.taxForeign.toFixed(2), lines: order.lines.map((l) => [l.sku!.split('-')[1], l.taxForeign.toFixed(2), l.taxRateId]) }
  }
  const notesOnly = async (orderId: string) => {
    const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { id: 'asc' } } } })
    const result = await actions.updateSalesOrder(orderId, {
      customerName: stored.customerName!, currency: 'GBP', shippingForeign: 0, isDraft: stored.status === 'DRAFT', notes: 'checked',
      ...(stored.shippingAddress ? { shippingAddress: stored.shippingAddress, billingAddress: stored.shippingAddress } : {}),
      ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
      lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: 0 })),
    } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
    assert.equal(result.success, true, JSON.stringify(result))
  }
  try {
    // An order the shop sent: its card line carries the shop's VAT.
    const imported = async () => {
      const line = (p: { id: string; sku: string }, tax: number) => ({ productId: p.id, sku: p.sku, description: p.sku, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10, taxForeign: tax, taxBase: tax, taxRateId: standard.id, giftCard: p.id === card.id ? true : null })
      const order = await db.salesOrder.create({
        data: {
          status: 'PROCESSING', customerName: `Shop ${run}`, currency: 'GBP', taxRateName: standard.name, taxRatePercent: 0.2, subtotalForeign: 20, taxForeign: 4, totalForeign: 24, subtotalBase: 20, taxBase: 4, totalBase: 24,
          shippingAddress: { line1: '1 High Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' }, shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `gn-${run}` } }, lines: { create: [line(card, 2), line(goods, 2)] },
        },
        select: { id: true },
      })
      ids.push(order.id)
      return order.id
    }
    const shopOrder = await imported()
    const asImported = await money(shopOrder)
    await notesOnly(shopOrder)
    const kept = await money(shopOrder)
    assert.deepEqual([kept.total, kept.tax, kept.lines.map((l) => l[1])], [asImported.total, asImported.tax, ['2.00', '2.00']], 'the imported order keeps the shop\'s VAT')
    assert.ok(kept.lines.every((l) => l[2] !== null), 'and a rate on each line')

    // An order made by hand: the card line stands on the No VAT rate.
    const made = await actions.createSalesOrder({ customerName: `Hand ${run}`, currency: 'GBP', shippingForeign: 0, isDraft: false, lines: [card, goods].map((p) => ({ productId: p.id, sku: p.sku, description: p.sku, qty: 1, unitPriceForeign: 10 })) } as never)
    assert.equal(made.success, true, made.error)
    ids.push(made.order!.id)
    const asMade = await money(made.order!.id)
    assert.equal(asMade.lines[0]![2], noVat.id, 'PRECONDITION: the card line is on the No VAT rate')
    await notesOnly(made.order!.id)
    assert.deepEqual(await money(made.order!.id), asMade, 'the hand-made order is unchanged, rate ids included')
  } finally {
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
    await db.warehouse.update({ where: { id: warehouse.id }, data: { active: false, availableForSale: false, syncToStore: false } })
    await db.taxRate.updateMany({ where: { id: { in: others } }, data: { active: true } })
    await db.taxRate.updateMany({ where: { id: { in: [noVat.id, standard.id] } }, data: { active: false, isDefault: false } })
    await db.taxRate.updateMany({ where: { id: { in: defaults } }, data: { isDefault: true } })
  }
})

test('the product form changes the gift card answer only when it was changed there', { skip }, async () => {
  const { db } = await load()
  const { updateProduct } = await import('../../app/actions/products')
  const run = randomUUID().slice(0, 8)
  const product = await db.product.create({ data: { sku: `GF-${run}`, name: `Form ${run}`, type: 'NON_INVENTORY' } })
  const save = async (fields: Record<string, string>) => {
    const form = new FormData()
    for (const [key, value] of Object.entries({ sku: product.sku, name: product.name, type: 'NON_INVENTORY', ...fields })) form.set(key, value)
    // A saved form redirects, which is thrown.
    await updateProduct(product.id, {}, form).then(
      (state) => assert.deepEqual(state?.errors ?? state?.message, undefined),
      (error: { digest?: string }) => { if (!error.digest?.startsWith('NEXT_REDIRECT')) throw error },
    )
    return (await db.product.findUniqueOrThrow({ where: { id: product.id }, select: { giftCard: true } })).giftCard
  }
  assert.equal(await save({ giftCard: '', giftCardTouched: 'false' }), null, 'an untouched form keeps "nobody said"')
  assert.equal(await save({ giftCard: '', giftCardTouched: 'true' }), null, 'changed and put back to Not answered')
  assert.equal(await save({ giftCardTouched: 'true' }), null, 'a call without the field is not a No')
  assert.equal(await save({ giftCard: 'no', giftCardTouched: 'true' }), false, 'No in one save')
  assert.equal(await save({ giftCard: 'yes', giftCardTouched: 'true' }), true)
  assert.equal(await save({ giftCard: 'no', giftCardTouched: 'false' }), true, 'a form that did not show the mark yet does not undo it')
  assert.equal(await save({}), true, 'a call that omits the field leaves the stored value')
  assert.equal(await save({ giftCard: '', giftCardTouched: 'true' }), true, 'Not answered never withdraws an answer')

  const newProduct = async (key: string, fields: Record<string, string>) => {
    const { createProduct } = await import('../../app/actions/products')
    const form = new FormData()
    for (const [name, value] of Object.entries({ sku: `GF-${key}-${run}`, name: key, type: 'NON_INVENTORY', ...fields })) form.set(name, value)
    await createProduct({}, form).then(
      (state) => assert.deepEqual(state?.errors ?? state?.message, undefined),
      (error: { digest?: string }) => { if (!error.digest?.startsWith('NEXT_REDIRECT')) throw error },
    )
    return (await db.product.findUniqueOrThrow({ where: { sku: `GF-${key}-${run}` }, select: { giftCard: true } })).giftCard
  }
  assert.equal(await newProduct('unanswered', { giftCard: '' }), null)
  assert.equal(await newProduct('no', { giftCard: 'no' }), false)
  assert.equal(await newProduct('yes', { giftCard: 'yes' }), true)
})

test('a user who may not set the mark cannot change it by moving or creating a variation; one who may copies it to variations', { skip }, async () => {
  const { db } = await load()
  const { createProduct, updateProduct, generateVariantsFromOptions } = await import('../../app/actions/products')
  const { importProductsCsv } = await import('../../app/actions/import')
  const run = randomUUID().slice(0, 8)
  const mk = (key: string, data: Record<string, unknown>) => db.product.create({ data: { sku: `GR-${key}-${run}`, name: `${key} ${run}`, type: 'VARIANT', ...data } })
  const card = await mk('card', { type: 'VARIABLE', giftCard: true })
  const other = await mk('other', { type: 'VARIABLE' })
  const plain = await mk('plain', { parentId: other.id })
  const marked = await mk('marked', { parentId: card.id, giftCard: true })
  const form = (fields: Record<string, string>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) data.set(key, value)
    return data
  }
  const saved = async (work: Promise<{ errors?: unknown; message?: string }>) => work.then(
    (state) => assert.deepEqual(state?.errors ?? state?.message, undefined),
    (error: { digest?: string }) => { if (!error.digest?.startsWith('NEXT_REDIRECT')) throw error },
  )
  const markOf = async (sku: string) => (await db.product.findUniqueOrThrow({ where: { sku }, select: { giftCard: true } })).giftCard
  const lastLog = async (start: string) => (await db.activityLog.findFirstOrThrow({ where: { description: { startsWith: start } }, orderBy: { createdAt: 'desc' }, select: { description: true } })).description
  const generate = async (productId: string, value: string) => {
    await db.productOption.deleteMany({ where: { productId } })
    await db.productOption.create({ data: { productId, name: 'Colour', values: value, sortOrder: 0 } })
    const result = await generateVariantsFromOptions(productId)
    assert.equal(result.created, 1, JSON.stringify(result))
  }
  const marksOf = async (parentId: string, value: string) => (await db.product.findMany({ where: { parentId, name: { endsWith: value } }, select: { giftCard: true } })).map((p) => p.giftCard)
  const importCsv = async (text: string, mode: string) => {
    const data = new FormData()
    data.set('file', new File([text], 'p.csv', { type: 'text/csv' }))
    if (mode === 'preview') data.set('mode', 'preview')
    return await importProductsCsv(data) as { errors?: string[] }
  }
  const move = (product: { id: string; sku: string; name: string }, parentId: string) => saved(updateProduct(product.id, {}, form({ sku: product.sku, name: product.name, type: 'VARIANT', parentId })))
  try {
    session.user.role = 'WAREHOUSE'
    await move(plain, card.id)
    assert.equal(await markOf(plain.sku), null, 'moved under a gift card parent: still unmarked')
    await move(marked, other.id)
    assert.equal(await markOf(marked.sku), true, 'moved away: still marked')
    await saved(createProduct({}, form({ sku: `GR-new-${run}`, name: 'new', type: 'VARIANT', parentId: card.id, giftCard: 'yes' })))
    assert.equal(await markOf(`GR-new-${run}`), null)
    assert.match(await lastLog(`Created product GR-new-${run}`), /created unmarked/)
    await generate(card.id, 'Red')
    assert.deepEqual(await marksOf(card.id, 'Red'), [null])
    assert.match(await lastLog(`Generated 1 variants for SKU ${card.sku}`), /created unmarked/)

    // The CSV import: the same rule, and the row says so, in the preview too.
    const csv = (sku: string) => `sku,name,type,parentSku\n${sku},csv,VARIANT,${card.sku}\n`
    for (const mode of ['preview', 'apply']) {
      const imported = await importCsv(csv(`GR-csv-${run}`), mode)
      assert.match(JSON.stringify(imported.errors ?? imported), /created unmarked/, mode)
    }
    assert.equal(await markOf(`GR-csv-${run}`), null)
    await saved(updateProduct(card.id, {}, form({ sku: card.sku, name: card.name, type: 'VARIABLE', giftCard: 'no', giftCardTouched: 'true' })))
    assert.equal(await markOf(card.sku), true)

    session.user.role = 'ADMIN'
    await generate(card.id, 'Blue')
    assert.deepEqual(await marksOf(card.id, 'Blue'), [true])
    const csvMarked = await importCsv(csv(`GR-csv2-${run}`), 'apply')
    assert.doesNotMatch(JSON.stringify(csvMarked), /unmarked/)
    assert.equal(await markOf(`GR-csv2-${run}`), true)
    await saved(createProduct({}, form({ sku: `GR-admin-${run}`, name: 'admin', type: 'VARIANT', parentId: card.id })))
    assert.equal(await markOf(`GR-admin-${run}`), true)
    await saved(updateProduct(other.id, {}, form({ sku: other.sku, name: other.name, type: 'VARIABLE', giftCard: 'yes', giftCardTouched: 'true' })))
    assert.equal((await db.product.count({ where: { parentId: other.id, giftCard: true } })), await db.product.count({ where: { parentId: other.id } }))
  } finally {
    session.user.role = 'ADMIN'
  }
})

test('the WooCommerce import learns gift card products from the line flag and marks unflagged lines of one', { skip }, async () => {
  const { db, importWcOrder } = await load()
  const run = randomUUID().slice(0, 8)
  const mk = (key: string, giftCard?: boolean) => db.product.create({ data: { sku: `GW-${key}-${run}`, name: `${key} ${run}`, type: 'NON_INVENTORY', ...(giftCard === undefined ? {} : { giftCard }) } })
  const learned = await mk('learned')
  const denied = await mk('denied', false)
  const known = await mk('known', true)
  const wcId = 700_000_000 + Math.floor(Math.random() * 90_000_000)
  const flag = (value: string) => [{ key: '_o3d_is_voucher', value }]
  const items = [[learned, flag('yes')], [denied, flag('yes')], [known, []]] as const
  const order = {
    id: wcId, number: String(wcId), status: 'pending', currency: 'GBP', total: '30', total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
    date_created_gmt: '2026-11-10T10:00:00', date_modified_gmt: '2026-11-10T10:00:00', date_paid_gmt: null, customer_id: 0,
    billing: { first_name: 'Ada', last_name: 'Test', email: `gw-${run}@example.invalid`, country: 'GB' }, shipping: { country: 'GB' },
    payment_method: 'x', payment_method_title: 'X', meta_data: [], tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [], fee_lines: [],
    line_items: items.map(([product, meta], index) => ({ id: wcId + index + 1, name: product.name, product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku: product.sku, price: 10, taxes: [], meta_data: meta })),
  }
  const warehouse = await openWarehouse(db, run)
  const result = await importWcOrder(order as never, { createAdmission: 'preauthorised-by-status-query' } as never)
  assert.equal(result.success, true, JSON.stringify(result))
  const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } })
  try {
    const lines = await db.salesOrderLine.findMany({ where: { orderId: link.orderId }, orderBy: { externalLineItemId: 'asc' }, select: { giftCard: true } })
    assert.deepEqual(lines.map((l) => l.giftCard), [true, true, true])
    const products = await db.product.findMany({ where: { id: { in: [learned.id, denied.id] } }, select: { id: true, giftCard: true } })
    assert.equal(products.find((p) => p.id === learned.id)!.giftCard, true)
    assert.equal(products.find((p) => p.id === denied.id)!.giftCard, false, 'what staff said about the product stands')
    // Only the import teaches a product: the shadow report reads the same shop order and must write nothing.
    await db.product.update({ where: { id: learned.id }, data: { giftCard: null } })
    const { buildShadowWcSalesInvoice } = await import('../../lib/connectors/woocommerce/sync/order-import')
    await buildShadowWcSalesInvoice(link.orderId, order as never)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: learned.id }, select: { giftCard: true } })).giftCard, null)
  } finally {
    await db.salesOrder.update({ where: { id: link.orderId }, data: { status: 'CANCELLED' } })
    await db.warehouse.update({ where: { id: warehouse.id }, data: { active: false, availableForSale: false, syncToStore: false } })
  }
})

test('the migration fills products that already sold a marked line, and can run again', { skip }, async () => {
  const { db } = await load()
  const run = randomUUID().slice(0, 8)
  const mk = (key: string, giftCard?: boolean) => db.product.create({ data: { sku: `GM-${key}-${run}`, name: `${key} ${run}`, type: 'NON_INVENTORY', ...(giftCard === undefined ? {} : { giftCard }) } })
  const [sold, said, plain] = [await mk('sold'), await mk('said', false), await mk('plain')]
  const line = (productId: string, giftCard: boolean) => ({ productId, giftCard, sku: run, description: run, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 })
  const order = await db.salesOrder.create({
    data: { status: 'CANCELLED', customerName: `Cards ${run}`, currency: 'GBP', subtotalForeign: 30, totalForeign: 30, subtotalBase: 30, totalBase: 30, lines: { create: [line(sold.id, true), line(said.id, true), line(plain.id, false)] } },
  })
  const sql = readFileSync('prisma/migrations/20270101010000_product_gift_card/migration.sql', 'utf8')
  const backfill = sql.slice(sql.indexOf('UPDATE "products"'))
  await db.$executeRawUnsafe(backfill)
  assert.equal(await db.$executeRawUnsafe(backfill), 0)
  const after = await db.product.findMany({ where: { id: { in: [sold.id, said.id, plain.id] } }, select: { id: true, giftCard: true } })
  assert.deepEqual([sold, said, plain].map((p) => after.find((a) => a.id === p.id)!.giftCard), [true, false, null])
  assert.ok(order.id)
})

