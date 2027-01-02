import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { StartHereCard } from '@/components/dashboard/start-here-card'
import { startHereChecklist, type StartHereFacts } from '@/lib/domain/dashboard/start-here'

/** The fresh-install checklist: shown only before the first purchase or sales order. */

const FRESH: StartHereFacts = { hasSupplier: false, hasProduct: false, hasStockMovement: false, hasPurchaseOrder: false, hasSalesOrder: false }

test('a trading installation gets no checklist, whatever else is missing', () => {
  assert.equal(startHereChecklist({ ...FRESH, hasPurchaseOrder: true }, 'ADMIN'), null)
  assert.equal(startHereChecklist({ ...FRESH, hasSalesOrder: true }, 'ADMIN'), null)
})

test('a fresh install lists supplier, products, opening stock and purchase order, ticked by what exists', () => {
  const items = startHereChecklist({ ...FRESH, hasSupplier: true }, 'ADMIN')!
  assert.deepEqual(items.map((i) => [i.key, i.done]), [
    ['supplier', true], ['products', false], ['opening-stock', false], ['purchase-order', false],
  ])
  assert.ok(items.every((i) => i.href))
})

test('a role is offered no link to something it may not do', () => {
  const items = startHereChecklist(FRESH, 'READONLY')!
  assert.equal(items.find((i) => i.key === 'purchase-order')!.href, undefined)
  assert.equal(items.find((i) => i.key === 'opening-stock')!.href, undefined)
})

test('the card says done or to do in words', () => {
  const html = renderToStaticMarkup(createElement(StartHereCard, { items: startHereChecklist({ ...FRESH, hasProduct: true }, 'ADMIN')! }))
  assert.match(html, /Start here/)
  assert.match(html, /Done/)
  assert.match(html, /To do/)
  assert.match(html, /href="\/purchase-orders\/suppliers"/)
})
