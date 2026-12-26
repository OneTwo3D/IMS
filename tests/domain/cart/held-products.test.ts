import assert from 'node:assert/strict'
import test from 'node:test'

import { heldProducts } from '../../../lib/domain/cart/checkout/holds'

/**
 * THE COMPONENT GRAPH OF A CHECKOUT'S KITS (lib/domain/cart/checkout/holds.ts), read through a stand-in for the database: what happens where a
 * reading fails, and how often the graph is read.
 */

type Components = Record<string, string[]>

/** `recipes` is asked at each walk of a product, so a test can move a recipe between two readings. */
function client(recipes: () => Components, marked: string[] = [], deleted: string[] = []) {
  const walked: string[] = []
  const tx = {
    product: {
      findMany: async ({ where, select }: { where: { id: { in: string[] } }; select: Record<string, unknown> }) => {
        const now = recipes()
        if (select.productComponents) walked.push(...where.id.in)
        return where.id.in.filter((id) => !select.webshopPreorder || !deleted.includes(id)).map((id) => ({
          id, type: now[id] ? 'KIT' : 'SIMPLE', fulfillmentGraphVersion: 0, oversellAllowed: false, webshopPreorder: marked.includes(id),
          productComponents: (now[id] ?? []).map((componentId) => ({ componentId, qty: '1', component: { sku: componentId, type: now[componentId] ? 'KIT' : 'SIMPLE', oversellAllowed: false } })),
        }))
      },
    },
  }
  return { tx: tx as never, walked }
}

const line = (productId: string, quantity = 1) => ({ productId, quantity })
const GOOD: Components = { kit: ['part'] }
const CYCLE: Components = { kit: ['part'], broken: ['broken'] }

test('the line whose kit cannot be expanded is named, the others are not', async () => {
  const { tx } = client(() => CYCLE)
  assert.deepEqual(await heldProducts(tx, [line('kit'), line('broken'), line('plain')]), { ok: false, lineIndexes: [1] })
})

test('a reading that fails once and no line fails on the next: the start goes on with that reading', async () => {
  let readings = 0
  const { tx } = client(() => (readings++ === 0 ? CYCLE : GOOD))
  // The first walk meets the cycle; by the time the products are read one by one it is gone.
  const held = await heldProducts(tx, [line('broken'), line('kit', 2)])
  assert.ok(held.ok, JSON.stringify(held))
  assert.deepEqual(held.products.map((product) => [product.productId, product.quantity.toFixed(), product.lineIndexes]), [['broken', '1', [0]], ['part', '2', [1]]])
})

test('a kit on many lines is read once when a basket is examined line by line', async () => {
  const { tx, walked } = client(() => CYCLE)
  await heldProducts(tx, [line('kit'), line('broken'), line('kit'), line('kit')])
  // Once for all lines together, then once for each product.
  assert.equal(walked.filter((id) => id === 'kit').length, 2, walked.join(','))
})

// The mark is that of the product of each basket line: nothing is inherited, and a component needs every line that needs it to be marked.
const unmarked = async (marked: string[], deleted: string[] = []) => {
  const { tx } = client(() => GOOD, marked, deleted)
  const held = await heldProducts(tx, [line('kit'), line('part')])
  assert.ok(held.ok, JSON.stringify(held))
  return held.products.map((product) => [product.productId, product.lineIndexes, product.unmarkedLineIndexes])
}

test('a held product names the lines that need it without the pre-order mark', async () => {
  assert.deepEqual(await unmarked([]), [['part', [0, 1], [0, 1]]])
  assert.deepEqual(await unmarked(['kit']), [['part', [0, 1], [1]]])
  assert.deepEqual(await unmarked(['part']), [['part', [0, 1], [0]]])
  assert.deepEqual(await unmarked(['kit', 'part']), [['part', [0, 1], []]])
})

test('a line whose product is gone counts as unmarked', async () => {
  assert.deepEqual(await unmarked(['kit', 'part'], ['kit']), [['part', [0, 1], [0]]])
})
