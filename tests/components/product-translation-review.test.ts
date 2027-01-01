import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { fieldId, listedFindings, nextAfter, reviewFields, screenAddress } from '@/components/inventory/translations/review-model'
import type { CopyFields } from '@/lib/domain/product-master/copy/types'
import type { TranslationReview } from '@/lib/domain/product-master/translate/review'

import { copy, editor } from '../support/product-editor-fixtures'

/** What the translation review screen decides, seen in its model and in what it renders. Typing, focus and dialogs are e2e/product-translations.spec.ts. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-translations', {
  namedExports: { approveTranslation: async () => ({}), saveTranslation: async () => ({}), sendTranslationBack: async () => ({}), draftTranslationAgain: async () => ({}) },
})

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const words = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
const button = (markup: string, label: string): string | null => {
  for (const match of markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)) {
    if (match[1]!.replace(/<[^>]*>/g, '') === label) return match[0].slice(0, match[0].indexOf('>') + 1)
  }
  return null
}
const disabled = (markup: string, label: string) => {
  const found = button(markup, label)
  assert.ok(found, `no button "${label}"`)
  return /\sdisabled=""|\saria-disabled="true"/.test(found)
}

const fields = (over: Partial<CopyFields> = {}): CopyFields => {
  const { name, slug, shortDescription, description, specs, seo } = copy('en')
  return { name, slug, shortDescription, description, specs, seo, ...over }
}

test('a field is folded away only where nothing differs, its English stands and no check found anything', () => {
  const published = fields({ name: 'Düse', slug: 'duese', shortDescription: 'Alt' })
  const draft = fields({ name: 'Düse', slug: 'duese', shortDescription: 'Neu' })
  const english = fields({ name: 'Nozzle', slug: 'nozzle', shortDescription: 'Short' })
  const of = (over: object) => Object.fromEntries(reviewFields({ english, draft, published, changedSourceFields: [], findings: [], ...over }).map((row) => [row.field, row]))

  const plain = of({})
  assert.equal(plain.name!.folded, true)
  assert.equal(plain.shortDescription!.changed, 'changed')
  assert.equal(plain.shortDescription!.folded, false)
  // A field that nobody fills is left out.
  assert.equal(plain.description, undefined)
  assert.equal(of({ changedSourceFields: ['name'] }).name!.folded, false)
  assert.equal(of({ changedSourceFields: null }).slug!.folded, false, 'where it was not recorded, nothing is folded')
  assert.equal(of({ findings: [{ code: 'too_long' as const, field: 'name', detail: 'x' }] }).name!.folded, false)
  assert.equal(of({ published: null }).name!.changed, 'new')
})

test('every finding is listed with where it is and a link to it; a picture text by the picture name', () => {
  const listed = listedFindings(
    [{ code: 'too_long', field: 'seo.description', detail: 'one' }, { code: 'empty', field: 'specs', row: 2, detail: 'two' }, { code: 'empty', field: 'alt', mediaId: 'm1', detail: 'three' }, { code: 'empty', field: 'title', mediaId: 'gone', detail: 'four' }],
    [{ mediaId: 'm1', name: 'side.jpg' }],
  )
  assert.deepEqual(listed.map((each) => each.href), [`#${fieldId('seo.description')}`, '#review-specs', '#review-media-m1', '#review-media'])
  assert.match(listed[1]!.where, /row 2/)
  assert.equal(listed[2]!.where, 'Picture text of side.jpg')
  assert.equal(listed[3]!.where, 'Download title')
})

test('after a decision the next of the list opens, else the one before, else the list', () => {
  const rows = [{ productId: 'a', locale: 'de' }, { productId: 'a', locale: 'fr' }, { productId: 'b', locale: 'de' }]
  assert.equal(nextAfter(rows, rows[0]!), rows[1])
  assert.equal(nextAfter(rows, rows[2]!), rows[1])
  assert.equal(nextAfter([rows[0]!], rows[0]!), null)
  assert.equal(nextAfter([], rows[0]!), null)
  assert.equal(screenAddress({ locale: null, view: 'in_review', page: 1 }), '/inventory/translations')
  assert.equal(screenAddress({ locale: 'de', view: 'sent_back', page: 2 }, { productId: 'p 1', locale: 'fr' }), '/inventory/translations?lang=de&view=sent_back&page=2&open=p+1&of=fr')
})

function review(over: Partial<TranslationReview> = {}, german: Parameters<typeof copy>[1] = {}): TranslationReview {
  return {
    editor: editor({ copies: { en: copy('en', { name: 'Brass nozzle' }), de: copy('de', { name: 'Messingdüse', state: 'IN_REVIEW', origin: 'machine', ...german }) } }),
    locale: 'de', published: null, proposals: [], held: null, ...over,
  }
}
const item = async (given: TranslationReview) => {
  const { ReviewItem } = await import('@/components/inventory/translations/review-item')
  return html(React.createElement(ReviewItem, { review: given, onDone: () => {} }))
}

test('one translation: English beside the draft, what can be done, and that approving does not publish', async () => {
  const markup = await item(review())
  assert.match(words(markup), /English Brass nozzle German Messingdüse/)
  assert.match(words(markup), /Approving does not publish\./)
  assert.match(markup, /href="\/inventory\/p1\/editor#box-publish-title"/)
  for (const label of ['Approve', 'Edit', 'Send back', 'Draft again']) assert.equal(disabled(markup, label), false, label)
  assert.doesNotMatch(markup, /type="checkbox"/)
})

test('with open findings approval waits for the tick', async () => {
  const markup = await item(review({}, { findings: [{ code: 'too_long' as const, field: 'name', detail: 'Longer than the field takes.' }] }))
  assert.equal(disabled(markup, 'Approve'), true)
  assert.match(markup, /type="checkbox"/)
  assert.equal(words(markup).split('Longer than the field takes.').length - 1, 2, 'said at the top and at the field')
  assert.match(markup, /href="#review-name"/)
  assert.match(markup, /id="review-name"/)
})

test('a copy held by a person is not drafted again and says why; a sent back one has no second send back', async () => {
  const held = await item(review({ held: 'A person has typed this text, so a machine does not replace it.' }, { state: 'DRAFT' }))
  assert.equal(disabled(held, 'Draft again'), true)
  assert.match(held, /A person has typed this text/)
  assert.equal(button(held, 'Send back'), null)
})

test('formatted text is shown cleaned, with links that leave this page where it is', async () => {
  const markup = await item(review({}, { description: '<p>Hart <a href="https://example.com/x">mehr</a></p><script>alert(1)</script>' }))
  assert.doesNotMatch(markup, /<script/)
  assert.match(markup, /<a target="_blank" rel="noopener noreferrer"[^>]*href="https:\/\/example\.com\/x"/)
})

test('proposed picture texts are shown with their picture and can be typed over', async () => {
  const markup = await item(review({ proposals: [{ mediaId: 'm1', field: 'alt', source: 'Side view', text: 'Seitenansicht', name: 'side.jpg', thumb: '/api/product-media/m1' }] }))
  assert.match(markup, /<img[^>]*src="\/api\/product-media\/m1"/)
  assert.match(words(markup), /Side view/)
  assert.match(markup, /German alt text of side\.jpg/)
  assert.match(markup, /value="Seitenansicht"/)
})

test('the list names the product and the language and holds no translated text', async () => {
  const { ReviewRows, ReviewFilters } = await import('@/components/inventory/translations/review-list')
  const filter = { locale: null, view: 'in_review' as const, page: 1 }
  const markup = html(React.createElement(ReviewRows, {
    filter, list: { total: 1, page: 1, pages: 1, rows: [{ productId: 'p1', locale: 'de', sku: 'SKU-1', name: 'Brass nozzle', findings: 2, waitingSince: '2031-03-04T10:00:00.000Z' }] },
  }))
  assert.match(words(markup), /Brass nozzle SKU-1 German 2 findings Waiting since 4 Mar 2031/)
  assert.match(markup, /data-flag="de"/)
  assert.match(markup, /href="\/inventory\/translations\?open=p1&amp;of=de"/)
  const filters = html(React.createElement(ReviewFilters, { filter }))
  assert.match(filters, /aria-current="true"[^>]*>All languages/)
  for (const locale of ['de', 'fr', 'es']) assert.match(filters, new RegExp(`data-flag="${locale}"`))
})

test('the editor language box: a machine draft in review shows its findings and the way to the screen, and nothing otherwise', async () => {
  const { LanguageBox, LanguageRoot } = await import('@/components/inventory/editor/language-box')
  const box = (locale: 'en' | 'de', de: Parameters<typeof copy>[1], reviewOf?: string) => html(React.createElement(LanguageRoot, { value: locale },
    React.createElement(LanguageBox, { locale, onChange: () => {}, copies: editor({ copies: { en: copy('en'), de: copy('de', de) } }).copies, unsaved: new Set<never>(), reviewOf })))
  const draft = { state: 'IN_REVIEW' as const, origin: 'machine' as const, findings: [{ code: 'too_long' as const, field: 'name' as const, detail: 'Too long.' }] }
  const shown = box('de', draft, 'p1')
  assert.match(words(shown), /machine draft waiting for review\..*Name : Too long\.|machine draft waiting for review\..*Name: Too long\./)
  assert.match(shown, /href="\/inventory\/translations\?open=p1&amp;of=de"/)
  for (const other of [box('de', draft), box('en', draft, 'p1'), box('de', { ...draft, origin: 'person' }, 'p1'), box('de', { ...draft, state: 'APPROVED' }, 'p1')]) {
    assert.doesNotMatch(other, /Translations screen|machine draft/)
  }
})
