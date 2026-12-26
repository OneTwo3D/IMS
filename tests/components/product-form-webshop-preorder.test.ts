import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The product form: the box "Webshop pre-order" beside what happens when a product is out of stock.

mock.module('@/components/providers/base-currency-provider', { namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'before' }) } })

async function render(defaultValues: Record<string, unknown>, canEditPrices = true) {
  const { ProductForm } = await import('@/components/inventory/product-form')
  return renderToStaticMarkup(React.createElement(ProductForm, { action: async () => ({}), variableProducts: [], defaultValues: { type: 'SIMPLE', ...defaultValues }, inline: true, canEditPrices }))
}
const box = (html: string) => html.match(/<input[^>]*id="webshopPreorder"[^>]*>/)?.[0] ?? ''
const posted = (html: string) => html.match(/<input[^>]*name="webshopPreorder"[^>]*>/)?.[0] ?? ''

test('the box, its help line, and the value the form posts, with and without the price permission', async () => {
  for (const canEditPrices of [true, false]) {
    const html = await render({}, canEditPrices)
    assert.match(html, /Webshop pre-order/)
    assert.match(html, /When sold out, the webshop still sells this product as a pre-order\. Without the tick it shows as out of stock\./)
    assert.doesNotMatch(box(html), /checked|disabled/)
    assert.match(posted(html), /value="false"/)
    const marked = await render({ webshopPreorder: true }, canEditPrices)
    assert.match(box(marked), /checked/)
    assert.match(posted(marked), /value="true"/)
  }
})

test('a variable product has no box: its variants have their own', async () => {
  const html = await render({ type: 'VARIABLE' })
  assert.equal(box(html), '')
  assert.equal(posted(html), '')
})

test('the field "When out of stock" says that the webshop does not go by it', async () => {
  assert.match(await render({}), /For backorders of orders in IMS\. The webshop goes by Webshop pre-order instead\./)
})

test('the product page shows the mark to everybody, as it shows overselling', () => {
  const page = readFileSync('app/(dashboard)/inventory/[id]/page.tsx', 'utf8')
  assert.match(page, /\['Webshop pre-order', product\.webshopPreorder \? 'Yes' : 'No'\]/)
})
