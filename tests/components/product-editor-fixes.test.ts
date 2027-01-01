import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { MediaItem } from '@/components/inventory/editor/section-media'
import type { ProductTaxonomy } from '@/lib/domain/product-master/taxonomy/of-product'
import { copy, editor, productData } from '../support/product-editor-fixtures'

/** What the review of the two-column tab found, each rule as the screen decides it. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-picker', { namedExports: { searchPickerProducts: async () => ({}) } })
mock.module('@/app/actions/product-taxonomy', { namedExports: { setProductCategories: async () => ({}), setProductBrand: async () => ({}), setProductTags: async () => ({}), setProductAttributes: async () => ({}) } })

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const text = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
const model = () => import('@/components/inventory/editor/editor-model')
const nothing = () => {}
const picture = (id: string, alt: MediaItem['alt'] = {}): MediaItem => ({ id, kind: 'image', position: 0, name: `${id}.webp`, bytes: 10, width: 800, alt, title: {}, shareIn: [], publicUrl: null })
const props = (items: MediaItem[], over: Record<string, unknown> = {}) => ({
  items, locale: 'en' as const, drafts: {}, filesReadOnly: false, textsReadOnly: false, pending: false, error: null, message: null,
  onText: nothing, onSaveText: nothing, onOrder: nothing, onDelete: nothing, onUpload: nothing, onOpen: nothing, ...over,
})

test('what an action answers is said in the picture dialogs, where the person is', async () => {
  const { PictureDetails, ChoosePicture } = await import('@/components/inventory/editor/gallery')
  const items = [picture('one'), picture('two')]
  const failed = props(items, { error: 'The action did not get an answer.' })
  assert.match(html(React.createElement(PictureDetails, { ...failed, item: items[1]! })), /role="alert"[^>]*>The action did not get an answer\./)
  assert.match(html(React.createElement(PictureDetails, { ...props(items, { message: 'Saved.' }), item: items[1]! })), /role="status"[^>]*>Saved\./)
  assert.match(html(React.createElement(ChoosePicture, { ...props(items, { error: 'The file is larger than 10 MB.' }), onChosen: nothing })), /role="alert"[^>]*>The file is larger than 10 MB\./)
})

test('a picture box says of its own pictures what is not saved, refused or blocked by a check, and the jump goes to it', async () => {
  const { pictureNotes, findingField } = await model()
  const block = [{ code: 'alt_missing', severity: 'block' as const, detail: 'A picture has no alt text.' }]
  const main = [picture('one'), picture('two', { en: 'b' })]
  const other = [picture('one', { en: 'a' }), picture('two')]
  const notes = (box: 'picture' | 'gallery', items: MediaItem[], over: Record<string, unknown> = {}) => pictureNotes(box, { items, locale: 'en', drafts: {}, refused: false, findings: [], ...over })
  assert.deepEqual(notes('picture', main, { findings: block }), ['blocked by a check'])
  assert.deepEqual(notes('gallery', main, { findings: block }), [])
  assert.deepEqual(notes('picture', other, { findings: block }), [])
  assert.deepEqual(notes('gallery', other, { findings: block }), ['blocked by a check'])
  // Nothing to aim by any more: the gallery says it.
  assert.deepEqual(notes('gallery', [picture('one', { en: 'a' })], { findings: block }), ['blocked by a check'])
  assert.deepEqual(notes('picture', other, { findings: [{ ...block[0]!, severity: 'warn' as const }] }), [])
  const typed = { 'two:en': { base: '', value: 'x' } }
  assert.deepEqual(notes('picture', other, { drafts: typed }), [])
  assert.deepEqual(notes('gallery', other, { drafts: typed, refused: true }), ['not saved', 'refused'])
  assert.equal(findingField('alt_missing', { items: main, locale: 'en' }), 'box-picture-title')
  assert.equal(findingField('alt_missing', { items: other, locale: 'en' }), 'box-gallery-title')
})

test('a box says what it holds: typed and not saved, refused, blocked by a check', async () => {
  const { boxNotes, fieldsOfCopy } = await model()
  const stored = fieldsOfCopy(copy('en'))
  const state = { fields: stored, stored, typed: false, refused: new Set<string>(), findings: [] }
  assert.deepEqual(boxNotes(['seo'], state), [])
  assert.deepEqual(boxNotes(['seo'], { ...state, fields: { ...stored, seo: { ...stored.seo, titleOverride: 'x' } }, typed: true, refused: new Set(['seo']), findings: [{ code: 'title_too_long', severity: 'block', detail: '' }] }), ['not saved', 'refused', 'blocked by a check'])
  assert.deepEqual(boxNotes(['description'], { ...state, findings: [{ code: 'no_internal_link', severity: 'block', detail: '' }] }), ['blocked by a check'])
})

test('a jump to a field opens what hides it, then puts the focus on it', async () => {
  const { reveal, REVEAL } = await import('@/components/inventory/editor/box')
  const done: string[] = []
  const element = { dispatchEvent: (event: Event) => { done.push(event.type); return true }, scrollIntoView: () => done.push('scroll'), focus: () => done.push('focus') }
  const before = { document: (globalThis as Record<string, unknown>).document, window: (globalThis as Record<string, unknown>).window }
  Object.assign(globalThis, { document: { getElementById: (id: string) => (id === 'there' ? element : null) }, window: { setTimeout: (run: () => void) => run() } })
  try {
    reveal('there')
    reveal('gone')
  } finally {
    Object.assign(globalThis, before)
  }
  assert.deepEqual(done, [REVEAL, 'scroll', 'focus'])
})

test('a variant’s prices carry the variant’s own VAT basis', async () => {
  const { FromProductPanel } = await import('@/components/inventory/editor/from-product-panel')
  const variant = (sku: string, taxInclusive: boolean) => ({ id: sku, sku, name: `${sku} name`, status: 'ACTIVE' as const, salesPrice: '12.00', salePrice: '10.00', taxInclusive, barcode: null })
  const shown = text(html(React.createElement(FromProductPanel, {
    product: editor().product, currency: 'GBP', data: productData({ salesPrice: '9.00', salePrice: '8.00', taxInclusive: false, variants: [variant('V-ex', false), variant('V-inc', true)] }),
  })))
  assert.match(shown, /V-ex name V-ex .*£12\.00 ex VAT £10\.00 ex VAT/)
  assert.match(shown, /V-inc name V-inc .*£12\.00 inc VAT £10\.00 inc VAT/)
  assert.match(shown, /Sale price \(GBP, ex VAT\) £8\.00/)
})

test('messages name the fields as the screen does', async () => {
  const { FIELD_LABELS, differences, fieldsOfCopy } = await model()
  assert.deepEqual(['seo.titleOverride', 'seo.description', 'seo.shareImageMediaId', 'seo.noindex', 'description', 'shortDescription'].map((field) => FIELD_LABELS[field]),
    ['Title in search results', 'Description in search results', 'Picture when shared', 'Show in search engines', 'Product description', 'Product short description'])
  const stored = fieldsOfCopy(copy('en'))
  assert.deepEqual(differences({ ...stored, seo: { ...stored.seo, noindex: true } }, stored), [{ field: 'seo.noindex', label: 'Show in search engines', mine: 'no', stored: 'yes' }])
})

const taxonomy: ProductTaxonomy = {
  brandId: null, brands: [{ id: 'b1', name: 'Bigtree' }], tagIds: [], tags: [], variant: false, parentHeld: [], linked: [],
  attributes: [{ id: 'volt', label: 'Voltage', type: 'number', unit: 'V', usedForVariations: false, values: [] }, { id: 'wifi', label: 'Wireless', type: 'yes_no', unit: null, usedForVariations: false, values: [] }],
  held: [{ attributeId: 'volt', number: '3.5' }, { attributeId: 'wifi', yesNo: true }],
}

test('a draft of an attribute that is gone, or that cannot be written here, is not waiting to be saved', async () => {
  const { unsavedAttributes } = await import('@/components/inventory/editor/attribute-drafts')
  const drafts = { gone: { base: [], entries: [{ attributeId: 'gone', number: '1' }] } }
  assert.equal(unsavedAttributes(drafts, taxonomy, true), false)
  const volt = { volt: { base: [{ attributeId: 'volt', number: '3.5' }], entries: [{ attributeId: 'volt', number: '4' }] } }
  assert.equal(unsavedAttributes(volt, taxonomy, true), true)
  assert.equal(unsavedAttributes(volt, taxonomy, false), false)
  assert.equal(unsavedAttributes(volt, null, true), false)
})

test('numbers are compared by value: 3.50 saved as 3.5 is nobody else’s change', async () => {
  const { sameEntries } = await import('@/components/inventory/editor/attribute-drafts')
  const n = (number: string) => [{ attributeId: 'volt', number }]
  assert.ok(sameEntries(n('3.50'), n('3.5')))
  assert.ok(sameEntries(n('010'), n('10.000')))
  assert.ok(sameEntries(n('-0'), n('0')))
  assert.ok(!sameEntries(n('100'), n('1')))
  assert.ok(!sameEntries(n('3,5'), n('35')))
})

test('an emptied attribute says how it is removed', async () => {
  const { AttributesPanel } = await import('@/components/inventory/editor/attributes-panel')
  const panel = (drafts: Record<string, { base: { attributeId: string; yesNo?: boolean }[]; entries: { attributeId: string }[] }>) => text(html(React.createElement(AttributesPanel, { taxonomy, locale: 'en', drafts, onDraft: nothing, pending: false, readOnly: false, error: null, onSave: nothing })))
  assert.doesNotMatch(panel({}), /use Remove/)
  assert.match(panel({ wifi: { base: [{ attributeId: 'wifi', yesNo: true }], entries: [] } }), /To empty it, use Remove\./)
})

test('brand is searched and chosen, not stepped through with the arrow keys', async () => {
  const { ProductBrand } = await import('@/components/inventory/editor/product-brand')
  const markup = html(React.createElement(ProductBrand, { productId: 'p1', brands: taxonomy.brands, brandId: 'b1', readOnly: false }))
  assert.doesNotMatch(markup, /<select/)
  assert.match(markup, /aria-label="Search brands"/)
  assert.match(markup, /<button[^>]*aria-pressed="true"[^>]*>Bigtree</)
})

test('the paragraph style is a menu: a style is applied when it is chosen', async () => {
  const { RichTextField } = await import('@/components/inventory/editor/rich-text-field')
  const markup = html(React.createElement(RichTextField, { label: 'Product description', value: '<p>a</p>', onChange: nothing }))
  assert.doesNotMatch(markup, /<select/)
  assert.match(markup, /<button[^>]*aria-label="Paragraph style: Paragraph"[^>]*aria-haspopup="menu"|<button[^>]*aria-haspopup="menu"[^>]*aria-label="Paragraph style: Paragraph"/)
})

test('a closed Languages box says which languages have something to see to', async () => {
  const { languageNotes } = await import('@/components/inventory/editor/language-box')
  const copies = editor({ copies: { en: copy('en'), de: copy('de'), fr: copy('fr', { stale: true }), es: copy('es') } }).copies
  assert.deepEqual(languageNotes('de', copies, new Set(['de'] as const)), ['editing German', 'German: not saved', 'French: out of date'])
})

test('where brand, categories, tags and attributes cannot be read, the boxes are there and say why', async () => {
  const { EditorShell } = await import('@/components/inventory/editor/editor-shell')
  const markup = text(html(React.createElement(EditorShell, { editor: editor({ copies: { en: copy('en') } }), currency: 'GBP', categories: null, taxonomy: null, categoriesRefused: 'Reason one.', taxonomyRefused: 'Reason two.' })))
  for (const title of ['Categories', 'Tags', 'Brand', 'Attributes']) assert.match(markup, new RegExp(title))
  assert.match(markup, /Reason one\./)
  assert.equal((markup.match(/Reason two\./g) ?? []).length, 3)
})

test('a move is announced with the place among its own kind', async () => {
  const { movedText } = await model()
  const items = [{ id: 'd', kind: 'download', name: 'manual.pdf' }, { id: 'a', kind: 'image', name: 'a.webp' }, { id: 'b', kind: 'image', name: 'b.webp' }, { id: 'c', kind: 'image', name: 'c.webp' }]
  assert.equal(movedText(items, ['d', 'c', 'a', 'b'], 'c'), 'c.webp moved to position 1 of 3.')
  assert.equal(movedText(items, ['d', 'a', 'c', 'b'], 'b'), 'b.webp moved to position 3 of 3.')
  assert.equal(movedText(items, ['d', 'a', 'b', 'c'], 'd'), 'manual.pdf moved to position 1 of 1.')
  assert.equal(movedText(items, ['a'], 'gone'), 'Moved.')
})

test('an older answer of the page is not said in a picture dialog opened afterwards', async () => {
  const { PictureDetails, ChoosePicture } = await import('@/components/inventory/editor/gallery')
  const items = [picture('one'), picture('two')]
  const older = props(items, { quiet: true, error: 'Not uploaded.', failure: 'Not saved.', message: 'Saved.' })
  for (const element of [React.createElement(PictureDetails, { ...older, item: items[0]! }), React.createElement(ChoosePicture, { ...older, onChosen: nothing })]) {
    assert.doesNotMatch(html(element), /Not uploaded|Not saved\.|Saved\./)
  }
})

test('the question before a picture is deleted names the languages whose description shows it', async () => {
  const { deleteWarning } = await model()
  assert.equal(deleteWarning(undefined), null)
  assert.equal(deleteWarning([]), null)
  assert.equal(deleteWarning(['en', 'de']), 'A description of this product shows the picture (English, German). Deleting it here does not change the text: take it out there too.')
})

test('the editor as the server sends it takes nothing: what was typed before the page had started would be thrown away', async () => {
  const { EditorShell } = await import('@/components/inventory/editor/editor-shell')
  const markup = html(React.createElement(EditorShell, { editor: editor({ copies: { en: copy('en', {}) } }), currency: 'GBP', categories: null, taxonomy: null }))
  // Everything the editor draws is inside the one element that takes nothing.
  assert.match(markup, /^<div id="product-editor"[^>]* inert=""/)
  assert.match(markup, /^<div id="product-editor"[^>]* aria-busy="true"/)
  assert.ok(markup.endsWith('</div>'))
})
