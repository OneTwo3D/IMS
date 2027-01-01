import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { buildProductListWhere } from '../../lib/products/list-filter.ts'

/**
 * THE GIFT CARD ANSWER on the product form: Not answered (null), Yes and No are three visible states. The form is rendered to markup
 * (no browser); what saving does with each is proved against the database in tests/db/gift-card-product-lines.test.ts.
 */
mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => undefined, push: () => undefined }) } })

async function giftCardField(giftCard: boolean | null | undefined): Promise<{ options: string[]; selected: string }> {
  const { ProductForm } = await import('../../components/inventory/product-form.tsx')
  const html = renderToStaticMarkup(createElement(ProductForm, {
    action: async () => ({}),
    variableProducts: [],
    inline: true,
    ...(giftCard === undefined ? {} : { defaultValues: { giftCard } }),
  }))
  assert.match(html, /<label[^>]*for="giftCard"[^>]*>Gift card<\/label>/)
  const select = /<select[^>]*id="giftCard"[^>]*>(.*?)<\/select>/.exec(html)
  assert.ok(select, 'the gift card field is a select')
  const options = [...select[1]!.matchAll(/<option value="[^"]*"( selected="")?>([^<]*)<\/option>/g)]
  return { options: options.map((o) => o[2]!), selected: options.find((o) => o[1])?.[2] ?? '' }
}

test('a new product and an unanswered one show Not answered, apart from No', async () => {
  for (const stored of [undefined, null]) {
    assert.deepEqual(await giftCardField(stored), { options: ['Not answered', 'Yes', 'No'], selected: 'Not answered' })
  }
})

test('an answered product shows its answer and does not offer to withdraw it', async () => {
  assert.deepEqual(await giftCardField(false), { options: ['Yes', 'No'], selected: 'No' })
  assert.deepEqual(await giftCardField(true), { options: ['Yes', 'No'], selected: 'Yes' })
})

test('the product page states the same three answers', async () => {
  const { GIFT_CARD_ANSWER_LABELS, giftCardAnswerOf } = await import('../../lib/products/gift-card-answer.ts')
  assert.deepEqual([null, true, false].map((v) => GIFT_CARD_ANSWER_LABELS[giftCardAnswerOf(v)]), ['Not answered', 'Yes', 'No'])
  const page = readFileSync('app/(dashboard)/inventory/[id]/page.tsx', 'utf8')
  assert.match(page, /\['Gift card', GIFT_CARD_ANSWER_LABELS\[giftCardAnswerOf\(product\.giftCard\)\]\]/)
})

test('the unanswered filter finds a product or a variation nobody has answered for, beside the search', () => {
  const where = buildProductListWhere({ search: 'x', giftCard: 'unanswered' })
  assert.deepEqual(where.AND, [{ OR: [{ giftCard: null }, { variants: { some: { giftCard: null } } }] }])
  assert.ok(where.OR, 'the search is still applied')
  assert.equal(buildProductListWhere({}).AND, undefined)
})

test('the gift card filter and the webshop visibility filter hold together', () => {
  for (const shopVisibility of ['listed', 'unlisted', 'hidden', 'withdrawn'] as const) {
    const both = JSON.stringify(buildProductListWhere({ search: 'x', shopVisibility, giftCard: 'unanswered' }))
    const alone = buildProductListWhere({ shopVisibility })
    const visibility = JSON.stringify(alone.AND ? (alone.AND as unknown[])[0] : { catalogueVisible: alone.catalogueVisible })
    assert.ok(both.includes('"giftCard":null'), `${shopVisibility}: the gift card filter is gone`)
    assert.ok(both.includes(visibility.replace(/^\{|\}$/g, '')), `${shopVisibility}: the visibility filter is gone`)
  }
})
