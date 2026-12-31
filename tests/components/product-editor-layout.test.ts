import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { copy, editor, productData } from '../support/product-editor-fixtures'

/** The rules the webshop tab's layout decides, seen in what it renders. Opening, closing, tabs by keyboard and the jump to a field are e2e/product-editor.spec.ts. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-picker', { namedExports: { searchPickerProducts: async () => ({}) } })

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const nothing = () => {}
/** React joins neighbouring texts with comments; a reader sees none. */
const text = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')

test('a box is a real button with aria-expanded; a closed one says in its heading what it holds that is not saved or refused', async () => {
  const { Box } = await import('@/components/inventory/editor/box')
  const open = html(React.createElement(Box, { id: 'gallery', title: 'Gallery', count: 11, notes: ['not saved'] } as never, 'inside'))
  assert.match(open, /<span[^>]*>11<\/span>/)
  assert.match(open, /<h2[^>]*><button[^>]*aria-expanded="true"[^>]*aria-controls="box-gallery-content"/)
  assert.doesNotMatch(open, /id="box-gallery-content"[^>]*hidden/)
  assert.doesNotMatch(text(open), /not saved/)
  const closed = html(React.createElement(Box, { id: 'gallery', title: 'Gallery', notes: ['not saved', 'refused'], defaultOpen: false } as never, 'inside'))
  assert.match(closed, /aria-expanded="false"/)
  assert.match(closed, /id="box-gallery-content"[^>]*hidden=""/)
  // Kept in the document while closed: what is typed in it, and a jump to a field, need it there.
  assert.match(closed, /inside/)
  assert.match(text(closed), /Gallery.*not saved, refused/)
})

test('each language is a tab with a drawn flag and its name; missing, out of date and not saved are said in words, and there is a way back to English', async () => {
  const { LanguageBox, LanguageRoot } = await import('@/components/inventory/editor/language-box')
  const box = (locale: 'en' | 'de') => html(React.createElement(LanguageRoot, { value: locale }, React.createElement(LanguageBox, {
    locale, onChange: nothing, copies: editor({ copies: { en: copy('en', { state: 'APPROVED' }), fr: copy('fr', { stale: true }) } }).copies, unsaved: new Set(['de' as const]),
  })))
  const markup = box('en')
  assert.equal((markup.match(/<svg[^>]*data-flag=/g) ?? []).length, 4)
  assert.doesNotMatch(markup, /\p{Regional_Indicator}/u)
  for (const name of ['English: Approved', 'German: not started, not saved', 'French: Draft, out of date', 'Spanish: not started']) assert.match(markup, new RegExp(`aria-label="${name}"`))
  assert.match(text(markup), /German: not started, not saved/)
  assert.match(text(markup), /French: out of date/)
  assert.doesNotMatch(markup, />Back to English</)
  assert.match(box('de'), />Back to English</)
})

test('the search preview is what the fields say, and what the page has where they are empty; showing in search engines is the reverse of noindex', async () => {
  const { SeoPanel } = await import('@/components/inventory/editor/seo-panel')
  const panel = (over: Record<string, unknown> = {}) => html(React.createElement(SeoPanel, {
    fields: copy('en', { name: 'Brass nozzle', slug: 'brass-nozzle', shortDescription: '<p>A <strong>hard</strong> wearing &amp; small nozzle.</p>' }),
    onChange: nothing, readOnly: new Set<string>(), shopHost: 'shop.example', pictures: [], findings: [], ...over,
  }))
  const empty = text(panel())
  assert.match(empty, /shop\.example › … › brass-nozzle/)
  assert.match(empty, /Brass nozzle/)
  assert.match(empty, /A hard wearing &amp; small nozzle\./)
  assert.match(empty, /Empty: the product name is used\./)
  assert.match(panel(), /role="switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="switch"/)
  const filled = panel({ fields: copy('en', { seo: { titleOverride: 'Own title', description: 'Own words', shareImageMediaId: null, noindex: true, canonicalOverride: null, focusKeyphrase: null } }) })
  assert.match(text(filled), /Own title/)
  assert.match(text(filled), /Own words/)
  assert.match(filled, /role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/)
  assert.match(filled, /placeholder="This page"/)
})

test('a finding of the SEO check stands at its field; a read-only field is disabled', async () => {
  const { SeoPanel } = await import('@/components/inventory/editor/seo-panel')
  const markup = html(React.createElement(SeoPanel, {
    fields: copy('en'), onChange: nothing, readOnly: new Set(['seo.titleOverride']), shopHost: null, pictures: [],
    findings: [{ code: 'canonical_invalid', severity: 'block' as const, detail: 'Not an address.' }],
  }))
  assert.match(markup, /id="copy-title"[^>]*disabled=""|disabled=""[^>]*id="copy-title"/)
  assert.match(markup, /aria-describedby="copy-canonical-finding"/)
  assert.match(text(markup.slice(markup.indexOf('id="copy-canonical"'))), /Blocks approval.*Not an address\./)
})

test('the product tab’s facts are shown read only with the VAT basis, without a cost, and with the way back', async () => {
  const { FromProductPanel } = await import('@/components/inventory/editor/from-product-panel')
  const data = productData({ salesPrice: '19.96', salePrice: null, taxInclusive: false, barcode: '1040000055', hsCode: '85312040', countryOfOrigin: 'CN', weight: '0.03', widthCm: '5', heightCm: '3', depthCm: '5', oversellAllowed: true })
  const markup = html(React.createElement(FromProductPanel, { product: editor().product, data, currency: 'GBP' }))
  const seen = text(markup)
  for (const part of ['Regular price (GBP, ex VAT) £19.96', 'Sale price (GBP, ex VAT) None', 'Barcode / EAN 1040000055', 'Weight 0.03 kg', 'Size (W × H × D) 5 × 3 × 5 cm', 'HS code 85312040', 'Country of origin CN', 'When out of stock Orders allowed', 'Status Active', 'Type Simple', 'SKU SKU-1']) {
    assert.ok(seen.includes(part), `missing: ${part} in ${seen}`)
  }
  assert.doesNotMatch(seen, /cost/i)
  assert.doesNotMatch(markup, /<input|<select|<textarea/)
  assert.match(markup, /href="\/inventory\/p1"[^>]*>Change in the Product tab/)
})

test('variants and kit components are listed likewise', async () => {
  const { FromProductPanel } = await import('@/components/inventory/editor/from-product-panel')
  const data = productData({ variants: [{ id: 'v1', sku: 'V-1', name: 'Red', status: 'ACTIVE', salesPrice: '2', salePrice: null, taxInclusive: false, barcode: null }], components: [{ id: 'c1', sku: 'C-1', name: 'Screw', qty: '4' }] })
  const markup = html(React.createElement(FromProductPanel, { product: { ...editor().product, type: 'VARIABLE' }, data, currency: 'GBP' }))
  // The name first, then the SKU, in the one component every staff list uses; money as money.
  assert.match(text(markup), /Variants Product .*Red V-1 .*£2\.00 ex VAT/)
  assert.match(text(markup), /Components Product .*Screw C-1 4/)
  assert.match(markup, /class="text-sm font-semibold[^"]*">Red</)
})

test('the successor of a discontinued product is named first, with its SKU under it', async () => {
  const { DiscontinuedRuleForm } = await import('@/components/inventory/editor/discontinued-rule')
  const shown = { ...editor(), successor: { id: 'p2', sku: 'NEW-1', name: 'Newer thing' }, discontinued: { rule: 'redirect' as const, successorProductId: 'p2' } }
  const markup = html(React.createElement(DiscontinuedRuleForm, { editor: shown, pick: null, onPick() {}, pending: false, onSave() {} }))
  assert.match(markup, /href="\/inventory\/p2\/editor"[^]*?class="text-sm font-semibold[^"]*">Newer thing<[^]*?>NEW-1</)
})

test('the product data box has a tablist at its side and keeps every panel in the document', async () => {
  const { ProductData } = await import('@/components/inventory/editor/product-data')
  const markup = html(React.createElement(ProductData, {
    tabs: [{ id: 'product', label: 'From the product tab', content: 'facts' }, { id: 'seo', label: 'Search engines (SEO)', content: 'fields', notes: ['not saved'] }],
  }))
  assert.match(markup, /role="tablist"[^>]*aria-orientation="vertical"|aria-orientation="vertical"[^>]*role="tablist"/)
  assert.match(markup, /facts/)
  assert.match(markup, /fields/)
  assert.match(text(markup), /Search engines \(SEO\).*not saved/)
})
