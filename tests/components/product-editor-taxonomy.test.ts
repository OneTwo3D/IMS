import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { ProductTaxonomy } from '@/lib/domain/product-master/taxonomy/of-product'

/** What the categories, tags, brand and attributes boxes decide, seen in what they render. Saving is tests/db/product-editor-actions.test.ts and e2e/product-editor.spec.ts. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-taxonomy', { namedExports: { setProductCategories: async () => ({}), setProductBrand: async () => ({}), setProductTags: async () => ({}), setProductAttributes: async () => ({}) } })
mock.module('@/app/actions/product-picker', { namedExports: { searchPickerProducts: async () => ({}) } })

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const text = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
const inside = (markup: string) => markup.replace(/<h2[\s\S]*?<\/h2>/, '')

const categories = [{ id: 'a', path: 'Parts > Nozzles' }, { id: 'b', path: 'Parts > Other' }, { id: 'c', path: 'Printers > Voron' }]
const taxonomy = (over: Partial<ProductTaxonomy> = {}): ProductTaxonomy => ({
  brandId: 'b1', brands: [{ id: 'b1', name: 'Bigtree' }, { id: 'b2', name: 'Other brand' }], tagIds: ['t1'], tags: [{ id: 't1', name: 'Screen' }, { id: 't2', name: 'Klipper' }],
  attributes: [
    { id: 'colour', label: 'Colour', type: 'list', unit: null, usedForVariations: true, values: [{ id: 'red', label: 'Red' }, { id: 'blue', label: 'Blue' }] },
    { id: 'volt', label: 'Voltage', type: 'number', unit: 'V', usedForVariations: false, values: [] },
    { id: 'note', label: 'Note', type: 'text', unit: null, usedForVariations: false, values: [] },
    { id: 'wifi', label: 'Wireless', type: 'yes_no', unit: null, usedForVariations: false, values: [] },
    { id: 'fits', label: 'Fits', type: 'product', unit: null, usedForVariations: false, values: [] },
  ],
  held: [{ attributeId: 'colour', valueId: 'red' }, { attributeId: 'volt', number: '5' }, { attributeId: 'note', text: { en: 'Hello', de: 'Hallo' } }, { attributeId: 'wifi', yesNo: true }, { attributeId: 'fits', linkedProductId: 'p9' }],
  variant: false, parentHeld: [], linked: [{ id: 'p9', sku: 'V-24', name: 'Voron 2.4' }], ...over,
})

test('categories are a searchable tick list of full paths, the ticked ones first, the main one marked and changeable', async () => {
  const { ProductCategories } = await import('@/components/inventory/editor/product-categories')
  const markup = html(React.createElement(ProductCategories, { productId: 'p1', categories, selected: ['a', 'c'], primaryId: 'c', readOnly: false }))
  assert.match(markup, /type="search"[^>]*aria-label="Search categories"|aria-label="Search categories"[^>]*type="search"/)
  assert.equal((markup.match(/type="checkbox"/g) ?? []).length, 3)
  assert.equal((markup.match(/type="checkbox"[^>]*checked=""/g) ?? []).length, 2)
  assert.match(text(markup), /Parts &gt; Nozzles.*Printers &gt; Voron main.*Parts &gt; Other/)
  assert.match(markup, /aria-label="Make Parts &gt; Nozzles the main category"/)
  assert.doesNotMatch(markup, /aria-label="Make Printers &gt; Voron the main category"/)
  assert.match(text(markup), /saved at once/)
})

test('a tick list of 219 categories is one checkbox each', async () => {
  const { ProductCategories } = await import('@/components/inventory/editor/product-categories')
  const many = Array.from({ length: 219 }, (_, index) => ({ id: `c${index}`, path: `Shelf > Item ${index}` }))
  const markup = html(React.createElement(ProductCategories, { productId: 'p1', categories: many, selected: ['c200'], primaryId: 'c200', readOnly: false }))
  assert.equal((markup.match(/type="checkbox"/g) ?? []).length, 219)
  assert.ok(markup.indexOf('Item 200<') < markup.indexOf('Item 0<'), 'the ticked one comes first')
})

test('tags and brand: a tick list and a choice that save at once; read only with the reason where WooCommerce masters them', async () => {
  const { ProductTags } = await import('@/components/inventory/editor/product-tags')
  const { ProductBrand } = await import('@/components/inventory/editor/product-brand')
  const { tags, tagIds, brands, brandId } = taxonomy()
  const writable = html(React.createElement(ProductTags, { productId: 'p1', tags, selected: tagIds, readOnly: false }))
  assert.equal((writable.match(/type="checkbox"/g) ?? []).length, 2)
  assert.match(writable, /aria-label="Search tags"/)
  assert.match(text(writable), /saved at once/)
  const readOnly = html(React.createElement(ProductTags, { productId: 'p1', tags, selected: tagIds, readOnly: true }))
  assert.match(text(readOnly), /Read only: WooCommerce is the master.*Screen/)
  assert.doesNotMatch(inside(readOnly), /<input|<button|Klipper/)
  const brand = html(React.createElement(ProductBrand, { productId: 'p1', brands, brandId, readOnly: false }))
  assert.match(brand, /<option value="b1" selected="">Bigtree<\/option>/)
  assert.match(text(brand), /saved at once/)
  const off = html(React.createElement(ProductBrand, { productId: 'p1', brands, brandId, readOnly: true }))
  assert.match(text(off), /Read only: WooCommerce is the master.*Bigtree/)
  assert.doesNotMatch(inside(off), /<select/)
})

test('attributes: each type has its own input, in English; saving is off until something is changed', async () => {
  const { AttributesPanel } = await import('@/components/inventory/editor/attributes-panel')
  const panel = (over: Partial<ProductTaxonomy> = {}, extra: Record<string, unknown> = {}) => html(React.createElement(AttributesPanel, {
    taxonomy: taxonomy(over), locale: 'en', drafts: {}, onDraft: () => {}, pending: false, readOnly: false, error: null, onSave: () => {}, ...extra,
  }))
  const markup = panel()
  assert.match(markup, /type="checkbox"[^>]*checked=""[^>]*\/>Red/)
  assert.match(markup, /value="5"/)
  assert.match(text(markup), /Voltage \(V\)/)
  assert.match(markup, /value="Hello"/)
  assert.doesNotMatch(markup, /Hallo/)
  assert.match(text(markup), /V-24, Voron 2\.4/)
  assert.match(markup, /<button[^>]*aria-label="Save Colour"[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-label="Save Colour"|<button[^>]*aria-label="Save Colour"[^>]*aria-disabled="true"/)
  assert.match(markup, /aria-label="Remove Colour"/)
  const typed = panel({}, { drafts: { volt: { base: [{ attributeId: 'volt', number: '5' }], entries: [{ attributeId: 'volt', number: '12' }] } } })
  assert.doesNotMatch(typed, /<button[^>]*aria-label="Save Voltage"[^>]*(disabled=""|aria-disabled="true")/)
  assert.match(panel({}, { locale: 'de' }), /value="Hallo"/)
})

test('a variant takes only its parent’s values of an attribute used for variations, and cannot remove it', async () => {
  const { AttributesPanel } = await import('@/components/inventory/editor/attributes-panel')
  const markup = html(React.createElement(AttributesPanel, {
    taxonomy: taxonomy({ variant: true, held: [{ attributeId: 'colour', valueId: 'red' }], parentHeld: [{ attributeId: 'colour', valueId: 'red' }] }), locale: 'en', drafts: {}, onDraft: () => {}, pending: false, readOnly: false, error: null, onSave: () => {},
  }))
  assert.match(markup, />Red</)
  assert.doesNotMatch(markup, />Blue</)
  assert.doesNotMatch(markup, /aria-label="Remove Colour"/)
  assert.match(text(markup), /used for variations/)
})

test('attributes WooCommerce masters are read only with the reason', async () => {
  const { AttributesPanel } = await import('@/components/inventory/editor/attributes-panel')
  const markup = html(React.createElement(AttributesPanel, { taxonomy: taxonomy(), locale: 'en', drafts: {}, onDraft: () => {}, pending: false, readOnly: true, error: null, onSave: () => {} }))
  assert.match(text(markup), /Read only: WooCommerce is the master.*Colour.*Red/)
  assert.doesNotMatch(markup, /<input|<select|<button/)
})
