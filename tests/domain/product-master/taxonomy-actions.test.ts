import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * EVERY ACTION OF THE TAXONOMY needs inventory.edit and is not found while product_editor_enabled is off (app/actions/product-taxonomy.ts).
 */
let allowed = true
let enabled = false
const asked: string[] = []
const reached: string[] = []

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      asked.push(permission)
      if (!allowed) throw new Error('Forbidden')
      return { user: { id: 'u1', role: 'ADMIN' } }
    },
  },
})
mock.module('@/lib/domain/product-master/settings', { namedExports: { isProductEditorEnabled: async () => enabled } })
mock.module('@/lib/products/categories', { namedExports: { listProductCategoryNodes: async () => [] } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
const services = {
  brands: ['saveBrand', 'deleteBrand', 'setProductBrand', 'listBrands'],
  tags: ['saveTag', 'deleteTag', 'setProductTags', 'listTags'],
  categories: ['setProductCategories', 'saveCategoryCopy', 'removeCategoryCopy', 'getCategoryCopies', 'productCategoriesOf'],
  attributes: ['saveAttribute', 'deleteAttribute', 'saveAttributeValue', 'deleteAttributeValue', 'setProductAttributes', 'listAttributes'],
  'of-product': ['productTaxonomyOf'],
}
for (const [file, names] of Object.entries(services)) {
  mock.module(`@/lib/domain/product-master/taxonomy/${file}`, {
    namedExports: Object.fromEntries(names.map((name) => [name, async () => {
      reached.push(name)
      return { ok: true, value: undefined }
    }])),
  })
}

/** The two that refuse, before any service, a call that does not say what the screen showed. */
const loadedArgs: Record<string, unknown[]> = { setProductTags: ['p', [], []], setProductCategories: ['p', [], null, { categoryIds: [], primaryCategoryId: null }] }

test('the taxonomy actions', async () => {
  const actions = (await import('@/app/actions/product-taxonomy')) as unknown as Record<string, (...args: unknown[]) => Promise<{ ok: boolean; code?: string }>>
  const all = Object.values(services).flat()
  const named = Object.keys(actions).filter((name) => typeof actions[name] === 'function')
  assert.equal(named.length, all.length, named.join(', '))
  for (const name of named) {
    const args = loadedArgs[name] ?? [{}, {}]
    asked.length = 0
    reached.length = 0
    allowed = false
    enabled = true
    await assert.rejects(actions[name](...args), /Forbidden/, name)
    allowed = true
    enabled = false
    const off = await actions[name](...args)
    assert.deepEqual([off.ok, off.code], [false, 'not_found'], name)
    assert.deepEqual(reached, [], name)
    enabled = true
    assert.equal((await actions[name](...args)).ok, true, name)
    assert.equal(reached.length, 1, name)
    assert.deepEqual([...new Set(asked)], ['inventory.edit'], name)
    if (loadedArgs[name]) {
      reached.length = 0
      assert.equal((await actions[name](...loadedArgs[name].slice(0, -1))).code, 'invalid', name)
      assert.deepEqual(reached, [], name)
    }
  }
})
