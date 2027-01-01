import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import type { CopyFields, CopyResult } from '@/lib/domain/product-master/copy/types'
import { PRODUCT_MASTER_GROUPS } from '@/lib/domain/product-master/groups'
import type { TranslateClient } from '@/lib/domain/product-master/translate/client'
import { effectiveStatus } from '@/lib/products/effective-status'
import { checkoutShop } from '../helpers/cart-checkout-fixtures'
import { type Cell, PARENTS, TABLE } from '../helpers/webshop-status-table'

/**
 * A VARIATION'S OWN STATUS COUNTS AS WELL AS THE EFFECTIVE ONE in the webshop, for every own status under every parent: sold, shown, publishable and
 * drafted, plus what a screen says about it. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
// GitHub sets no key for the database tiers, and the shop's settings are stored encrypted.
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-own-status.test.ts would have been skipped')
}

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const OWN = Object.keys(TABLE) as ProductLifecycleStatus[]
const CASES = OWN.flatMap((own) => PARENTS.map((parent, index) => ({
  own, parent, cell: TABLE[own as keyof typeof TABLE][index] as Cell,
  effective: effectiveStatus(own, parent),
  label: `own ${own}, parent ${parent}`,
})))

const SETTINGS: Readonly<Record<string, string>> = {
  product_editor_enabled: 'true', product_translation_enabled: 'true', product_translation_model: 'test-model', product_translation_input_usd_per_mtok: '1',
  product_translation_output_usd_per_mtok: '1', product_translation_daily_budget_usd: '1000', product_translation_api_key: `test-key-${randomUUID()}`,
}
const NOW = new Date('2031-06-09T10:00:00Z')

const fields = (slug: string): CopyFields => ({
  name: 'A screw', slug, shortDescription: '<p>Short</p>', description: '<p>Long</p>', specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
})
function ok<T>(result: CopyResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}
const translator: TranslateClient = async (request) => ({ segments: request.segments.map(({ id, text }) => ({ id, text: text.replace(/^(?:⟦\d+⟧)*/u, (start) => `${start}DE `) })), inputTokens: 1, outputTokens: 1 })

test('own status x parent status in the webshop', { skip }, async (t) => {
  const shop = await checkoutShop()
  const { db, RUN } = shop
  const settings = await import('@/lib/settings-store')
  const { saveCopyDraft, setCopyState } = await import('@/lib/domain/product-master/copy/service')
  const { publishProduct, publishImportedProduct, planPublication, isShownToPublic } = await import('@/lib/domain/product-master/copy/publish')
  const { setDiscontinued } = await import('@/lib/domain/product-master/copy/visibility')
  const { shopStatuses } = await import('@/lib/domain/product-master/list-status')
  const { getProductEditor } = await import('@/lib/domain/product-master/editor')
  const { runProductTranslateJob } = await import('@/lib/domain/product-master/translate/job')
  const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
  const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
  const { heldProducts } = await import('@/lib/domain/cart/checkout/holds')
  const { buildPickerSearchWhere } = await import('@/lib/products/picker-search')

  const keys = [...Object.keys(SETTINGS), 'product_master_groups']
  const previous = await db.setting.findMany({ where: { key: { in: keys } } })
  const set = async (key: string, value: string) => {
    const stored = settings.serializeSettingValue(key, value)
    await db.setting.upsert({ where: { key }, create: { key, value: stored }, update: { value: stored } })
  }
  for (const [key, value] of Object.entries(SETTINGS)) await set(key, value)
  const masters = (ims: boolean) => set('product_master_groups', JSON.stringify(Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, ims ? 'ims' : 'woo']))))
  await masters(true)
  t.after(async () => {
    await shop.cleanUp()
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    await db.productTranslationSpend.deleteMany({ where: { day: '2031-06-09' } })
  })

  const approve = async (productId: string) => {
    const saved = ok(await saveCopyDraft({ productId, locale: 'en', fields: fields(`${RUN}-${productId}`.toLowerCase()), expectedVersion: 0, userId: 'staff-1' }))
    ok(await setCopyState({ productId, locale: 'en', to: 'APPROVED', expectedVersion: saved.version, userId: 'staff-1' }))
  }
  const publishNow = (productId: string) => publishProduct({ productId, userId: 'staff-1', now: new Date() })
  /** As lib/products/status-inheritance.ts stores them. */
  const setStatuses = (id: string, own: ProductLifecycleStatus, effective: ProductLifecycleStatus) =>
    db.product.update({ where: { id }, data: { ownLifecycleStatus: own, lifecycleStatus: effective, active: effective !== 'ARCHIVED' } })

  // One product for every cell, published and approved while everything is Active, then given its statuses.
  const parents = new Map<string, string>()
  for (const parent of PARENTS) if (parent !== null) parents.set(parent, await shop.product(`p-${parent}`, { type: 'VARIABLE', salesPriceBase: null }))
  const ids = new Map<string, string>()
  for (const [index, each] of CASES.entries()) {
    const id = await shop.product(`v${index}`, each.parent === null ? {} : { type: 'VARIANT', parentId: parents.get(each.parent)! })
    ids.set(each.label, id)
    await shop.stock(id, 10)
    await approve(id)
    ok(await publishNow(id))
  }
  const successorOf = await shop.product('has-successor')
  for (const [status, id] of parents) await setStatuses(id, status as ProductLifecycleStatus, status as ProductLifecycleStatus)
  for (const each of CASES) await setStatuses(ids.get(each.label)!, each.own, each.effective)
  const allIds = CASES.map((each) => ids.get(each.label)!)
  const table = async (of: (id: string, each: (typeof CASES)[number]) => Promise<unknown>) => {
    const found: [string, unknown][] = []
    for (const each of CASES) found.push([each.label, await of(ids.get(each.label)!, each)])
    return found
  }
  const expected = (of: (cell: Cell) => unknown) => CASES.map((each) => [each.label, of(each.cell)])

  await t.test('sold: the cart quote', async () => {
    const cart = await shop.basket(allIds.map((productId) => ({ productId, quantity: 1 })))
    const priced = await quote(cartToQuoteInput(cart.view, new Date()), shop.deps()) as unknown as { details?: { productId: string; why: string }[] }
    const why = new Map((priced.details ?? []).map((detail) => [detail.productId, detail.why]))
    assert.deepEqual(await table(async (id) => why.get(id) ?? 'sold'), expected((cell) => (cell === 'sell' ? 'sold' : cell === 'part' ? 'component' : 'not_sellable')))
  })

  await t.test('shown to the public, and the Shop column of the product list', async () => {
    assert.deepEqual(await table((id) => isShownToPublic(id)), expected((cell) => cell === 'sell' || cell === 'show'))
    const column = await shopStatuses(allIds)
    assert.deepEqual(await table(async (id) => column[id] !== 'not_shown'), expected((cell) => cell === 'sell' || cell === 'show'))
  })

  await t.test('publishable by hand: the preview answers as the click does', async () => {
    const said = async (result: CopyResult<unknown>) => (result.ok ? 'ok' : /Component/.test(result.message) ? 'component' : result.message)
    const wanted = expected((cell) => (cell === 'part' ? 'component' : 'ok'))
    assert.deepEqual(await table(async (id) => said(await planPublication([id]))), wanted)
    assert.deepEqual(await table(async (id) => said(await publishNow(id))), wanted)
  })

  await t.test('publishable by the import', async () => {
    await masters(false)
    try {
      assert.deepEqual(await table(async (id) => (await publishImportedProduct({ productId: id, languages: ['en'], now: new Date() })).ok), expected((cell) => cell === 'sell' || cell === 'show'))
    } finally {
      await masters(true)
    }
  })

  await t.test('drafted by the translation job', async () => {
    const result = await runProductTranslateJob({ client: translator, clock: () => NOW, limit: 1000, runMs: 600_000, productIds: allIds })
    assert.ok(!('skipped' in result) && result.stopped === null, JSON.stringify(result))
    const drafted = new Set((await db.productCopy.findMany({ where: { productId: { in: allIds }, locale: 'de' }, select: { productId: true } })).map((row) => row.productId))
    assert.deepEqual(await table(async (id) => drafted.has(id)), expected((cell) => cell === 'sell' || cell === 'show'))
  })

  await t.test('a new successor that the webshop hides is refused; a stored one stays', async () => {
    assert.deepEqual(
      await table(async (id) => (await setDiscontinued({ productId: successorOf, rule: 'redirect', successorProductId: id })).ok),
      expected((cell) => cell === 'sell' || cell === 'show'),
    )
    // Offered by the picker only where the server takes it (Draft and Active products are offered as before).
    const offered = new Set((await db.product.findMany({ where: { AND: [buildPickerSearchWhere('webshop-successor', RUN), { id: { in: allIds } }] }, select: { id: true } })).map((row) => row.id))
    assert.deepEqual(await table(async (id) => offered.has(id)), expected((cell) => cell === 'sell' || cell === 'show'))
    const later = ids.get('own ACTIVE, parent ACTIVE')!
    ok(await setDiscontinued({ productId: successorOf, rule: 'redirect', successorProductId: later }))
    await setStatuses(later, 'COMPONENT', 'COMPONENT')
    assert.equal(ok(await setDiscontinued({ productId: successorOf, rule: 'redirect', successorProductId: later })).changed, false)
    assert.equal(ok(await setDiscontinued({ productId: successorOf, rule: 'keep', successorProductId: later })).changed, true)
    assert.equal(ok(await getProductEditor(successorOf)).successor?.id, later)
    await setStatuses(later, 'ACTIVE', 'ACTIVE')
  })

  await t.test('the editor shows the status as the IMS does and names the own status where that is what blocks', async () => {
    const view = async (label: string) => ok(await getProductEditor(ids.get(label)!))
    const drafted = await view('own DRAFT, parent EOL')
    assert.deepEqual([drafted.data.status, drafted.notSold, drafted.notShown], ['DRAFT', null, []])
    const part = await view('own COMPONENT, parent DRAFT')
    assert.deepEqual([part.data.status, part.notShown.map((reason) => reason.why)], ['DRAFT', ['its own status in the IMS is Component, a part that is never sold on its own']])
    assert.equal((await view('own EOL, parent EOL')).notSold, null)
    assert.equal((await view('own ACTIVE, parent DRAFT')).notSold, null)
    await db.product.update({ where: { id: ids.get('own EOL, parent EOL')! }, data: { name: `${RUN} 0 first by name` } })
    const family = ok(await getProductEditor(parents.get('EOL')!)).data.variants
    assert.equal(family[0]!.id, ids.get('own EOL, parent EOL'), 'the variants are listed by name, then SKU')
    const of = (label: string) => family.find((variant) => variant.id === ids.get(label))!
    assert.deepEqual([of('own DRAFT, parent EOL').status, of('own DRAFT, parent EOL').blockedByOwnStatus, of('own EOL, parent EOL').blockedByOwnStatus], ['DRAFT', null, null])
    // Ordered as the other lists are: capitals and accents do not count, and the SKU decides between equal names.
    const sorted = await shop.product('sorted-family', { type: 'VARIABLE', salesPriceBase: null })
    for (const [sku, name] of [['sort-1', 'zeta'], ['sort-2', 'Éclair'], ['sort-3', 'apple'], ['sort-4', 'Banana'], ['sort-5', 'Same name'], ['sort-6', 'same name']] as const) {
      await db.product.update({ where: { id: await shop.product(sku, { type: 'VARIANT', parentId: sorted }) }, data: { name } })
    }
    assert.deepEqual(ok(await getProductEditor(sorted)).data.variants.map((variant) => variant.name), ['apple', 'Banana', 'Éclair', 'Same name', 'same name', 'zeta'])
  })

  await t.test('the import does not count the choices of a variation archived itself, also where its row is not re-derived yet', async () => {
    const { readState } = await import('@/lib/domain/product-master/import/state')
    const parent = await shop.product('old-options', { type: 'VARIABLE', salesPriceBase: null })
    await db.productOption.create({ data: { productId: parent, name: 'Colour', values: 'Red,Blue', sortOrder: 0 } })
    const kept = await shop.product('old-kept', { type: 'VARIANT', parentId: parent })
    const gone = await shop.product('old-gone', { type: 'VARIANT', parentId: parent })
    await setStatuses(gone, 'ARCHIVED', 'DRAFT')
    const variants = (await readState([], [])).optionParents.find((row) => row.id === parent)!.variants.map((row) => row.id)
    assert.deepEqual(variants, [kept])
  })

  await t.test('a kit that holds such a variation is quoted and holds it: a Component as before, and so the others', async () => {
    const answers: unknown[] = []
    for (const label of ['own COMPONENT, parent null', 'own COMPONENT, parent EOL', 'own COMPONENT, parent DRAFT', 'own ARCHIVED, parent EOL', 'own ARCHIVED, parent DRAFT', 'own ACTIVE, parent ACTIVE']) {
      const part = ids.get(label)!
      const kit = await shop.kit(`kit-${label.replace(/\W+/g, '-')}`, [[part, '2']], { salesPriceBase: '5.0000' })
      const cart = await shop.basket([{ productId: kit, quantity: 1 }])
      const priced = await quote(cartToQuoteInput(cart.view, new Date()), shop.deps()) as unknown as { status: string }
      const held = await db.$transaction((tx) => heldProducts(tx, [{ productId: kit, quantity: 1 }]))
      answers.push([label, priced.status, held.ok && held.products.map((row) => [row.productId === part, row.quantity.toString()])])
    }
    assert.deepEqual(answers, ['own COMPONENT, parent null', 'own COMPONENT, parent EOL', 'own COMPONENT, parent DRAFT', 'own ARCHIVED, parent EOL', 'own ARCHIVED, parent DRAFT', 'own ACTIVE, parent ACTIVE']
      .map((label) => [label, 'complete', [[true, '2']]]))
  })
})
