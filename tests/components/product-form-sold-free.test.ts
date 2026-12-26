import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The product form: the box "Sold free of charge" beside the prices.

mock.module('@/components/providers/base-currency-provider', { namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'before' }) } })

async function render(defaultValues: Record<string, unknown>, canEditPrices = true) {
  const { ProductForm } = await import('@/components/inventory/product-form')
  return renderToStaticMarkup(React.createElement(ProductForm, { action: async () => ({}), variableProducts: [], defaultValues: { type: 'SIMPLE', ...defaultValues }, inline: true, canEditPrices }))
}
const box = (html: string) => html.match(/<input[^>]*id="soldFree"[^>]*>/)?.[0] ?? ''
const posted = (html: string) => html.match(/<input[^>]*name="soldFree"[^>]*>/)?.[0] ?? ''
const WARNING = /This product has a price of 0 and is not marked, so the webshop refuses it\./

test('the box, its help line, and the value the form posts', async () => {
  const html = await render({ salesPriceBase: '5' })
  assert.match(html, /Sold free of charge/)
  assert.match(html, /The webshop refuses a product with a price of 0 unless this is ticked\./)
  assert.doesNotMatch(box(html), /checked/)
  assert.match(posted(html), /value="false"/)
  assert.doesNotMatch(html, WARNING)
  const marked = await render({ salesPriceBase: '0', soldFree: true })
  assert.match(box(marked), /checked/)
  assert.match(posted(marked), /value="true"/)
  assert.doesNotMatch(marked, WARNING)
})

test('a price of 0 with the box empty is said, also for a sale price of 0 and an amount that rounds to 0', async () => {
  for (const values of [{ salesPriceBase: '0' }, { salesPriceBase: '5', salePriceBase: '0' }, { salesPriceBase: '0.004' }]) {
    assert.match(await render(values), WARNING, JSON.stringify(values))
  }
  for (const values of [{}, { salePriceBase: '0' }, { salesPriceBase: '0.01' }]) {
    assert.doesNotMatch(await render(values), WARNING, JSON.stringify(values))
  }
})

test('without the price permission there is no box, as the prices are withheld, and nothing is posted', async () => {
  const html = await render({ soldFree: true }, false)
  assert.equal(box(html), '')
  assert.equal(posted(html), '')
  assert.doesNotMatch(html, /Sold free of charge/)
  assert.doesNotMatch(html, WARNING)
})

test('a variable product has no box: its variants have their own', async () => {
  assert.equal(box(await render({ type: 'VARIABLE' })), '')
})

test('the product page shows the mark as it shows the prices: to people with the price permission only', () => {
  const page = readFileSync('app/(dashboard)/inventory/[id]/page.tsx', 'utf8')
  assert.match(page, /\['Sold free of charge', canSeeStockValue \? \(product\.soldFree \? 'Yes' : 'No'\) : dash\]/)
})
