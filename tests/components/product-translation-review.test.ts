import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { fieldId, listedFindings, nextAfter, readsAgain, reviewFields, mayApprove, screenAddress, typedPictureTexts } from '@/components/inventory/translations/review-model'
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
    locale: 'de', published: null, proposals: [], refused: [], held: null, ...over,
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
    filter, list: { total: 1, page: 1, pages: 1, rows: [{ productId: 'p1', locale: 'de', sku: 'SKU-1', name: 'Brass nozzle', findings: 2, changedAt: '2031-03-04T10:00:00.000Z' }] },
  }))
  assert.match(words(markup), /Brass nozzle SKU-1 German 2 findings Last changed 4 Mar 2031/)
  assert.match(markup, /data-flag="de"/)
  assert.match(markup, /href="\/inventory\/translations\?open=p1&amp;of=de"/)
  const filters = html(React.createElement(ReviewFilters, { filter }))
  assert.match(filters, /aria-current="true"[^>]*>All languages/)
  for (const locale of ['de', 'fr', 'es']) assert.match(filters, new RegExp(`data-flag="${locale}"`))
})

test('the editor language box: wherever a translation has findings or proposed picture texts, and for a machine draft in review, it leads to the screen', async () => {
  const { LanguageBox, LanguageRoot } = await import('@/components/inventory/editor/language-box')
  const box = (locale: 'en' | 'de', de: Parameters<typeof copy>[1], reviewOf?: string) => html(React.createElement(LanguageRoot, { value: locale },
    React.createElement(LanguageBox, { locale, onChange: () => {}, copies: editor({ copies: { en: copy('en'), de: copy('de', de) } }).copies, unsaved: new Set<never>(), reviewOf })))
  const findings = [{ code: 'too_long' as const, field: 'name' as const, detail: 'Too long.' }]
  const draft = { state: 'IN_REVIEW' as const, origin: 'machine' as const, findings }
  const link = /href="\/inventory\/translations\?open=p1&amp;of=de"/
  assert.match(words(box('de', draft, 'p1')), /machine draft waiting for review\..*Name ?: Too long\./)
  assert.match(box('de', draft, 'p1'), link)
  // A person's text, a draft set back, an approved one: the findings and the way to the screen wherever there are findings.
  for (const other of [{ ...draft, origin: 'person' as const }, { ...draft, state: 'DRAFT' as const }, { ...draft, state: 'APPROVED' as const }]) {
    const shown = box('de', other, 'p1')
    assert.match(words(shown), /1 finding.*Name ?: Too long\./)
    assert.doesNotMatch(shown, /machine draft waiting/)
    assert.match(shown, link)
  }
  const proposed = box('de', { origin: 'machine', state: 'APPROVED', proposedTexts: 2 }, 'p1')
  assert.match(words(proposed), /2 proposed picture texts or download titles have not been written\./)
  // An approved text has no Approve button on that screen: the way there is through a draft.
  assert.match(words(proposed), /This text is approved, so it has to go back to draft before the Translations screen can write them\./)
  assert.match(proposed, link)
  const waiting = box('de', { origin: 'machine', state: 'IN_REVIEW', proposedTexts: 1 }, 'p1')
  assert.match(words(waiting), /Only an approval on the Translations screen writes them\./)
  assert.doesNotMatch(words(waiting), /go back to draft/)
  for (const none of [box('de', draft), box('en', draft, 'p1'), box('de', { origin: 'person', state: 'APPROVED' }, 'p1')]) {
    assert.doesNotMatch(none, /Translations screen|machine draft|finding/)
  }
})

test('typed picture texts are kept apart from a proposal that has changed or gone', () => {
  const proposals = [{ mediaId: 'm1', field: 'alt' as const, text: 'Neu', name: 'a.png' }, { mediaId: 'm2', field: 'alt' as const, text: 'Zwei', name: 'b.png' }]
  const typed = {
    'm1 alt': { text: 'Mein Text', over: 'Alt', name: 'German alt text of a.png' },
    'm2 alt': { text: 'Mein zweiter', over: 'Zwei', name: 'German alt text of b.png' },
    'm3 title': { text: 'Weg', over: 'Fort', name: 'German title of c.pdf' },
  }
  const sorted = typedPictureTexts(typed, proposals)
  assert.deepEqual(sorted.current, { 'm2 alt': 'Mein zweiter' })
  assert.deepEqual(sorted.outdated.map((each) => [each.key, each.text, each.proposal]), [['m1 alt', 'Mein Text', 'Neu'], ['m3 title', 'Weg', null]])
  assert.deepEqual(sorted.names, ['German alt text of a.png', 'German alt text of b.png', 'German title of c.pdf'])
})

test('after a refusal that says the data moved the screen is read again', () => {
  for (const code of ['conflict', 'findings_open', 'busy', 'stopped']) assert.equal(readsAgain(code), true, code)
  for (const code of ['budget_spent', 'locked', 'invalid']) assert.equal(readsAgain(code), false, code)
})

test('approval waits while anything runs, while fields are edited, without English, on an outdated typed text and on open findings not ticked', () => {
  const ready = { pending: false, editing: false, english: true, outdated: 0, open: false, accepted: null, version: 3 }
  assert.equal(mayApprove(ready), true)
  assert.equal(mayApprove({ ...ready, open: true, accepted: 3 }), true)
  for (const not of [{ pending: true }, { editing: true }, { english: false }, { outdated: 1 }, { open: true }, { open: true, accepted: 2 }]) {
    assert.equal(mayApprove({ ...ready, ...not }), false, JSON.stringify(not))
  }
})

test('while a field is edited a finding links to the block that holds it', () => {
  const findings = [{ code: 'empty' as const, field: 'seo.description' as const, detail: 'x' }]
  assert.deepEqual(listedFindings(findings, [], true).map((each) => each.href), ['#review-seo-titleOverride'])
  assert.deepEqual(listedFindings(findings, []).map((each) => each.href), ['#review-seo-description'])
})

test('a refused picture text has a row of its own with its finding', async () => {
  const markup = await item(review({ refused: [{ mediaId: 'm9', field: 'alt', name: 'below.png', thumb: null, stale: false }] }, { findings: [{ code: 'html_changed', field: 'alt', mediaId: 'm9', detail: 'Adds an address.' }] }))
  assert.match(markup, /id="review-media-m9"/)
  assert.match(words(markup), /below\.png.*No text is proposed.*Adds an address\./)
  assert.match(markup, /href="#review-media-m9"/)
  // Where a proposal is there and can no longer be written, the row says that instead.
  const stale = words(await item(review({ refused: [{ mediaId: 'm9', field: 'alt', name: 'below.png', thumb: null, stale: true }] })))
  assert.match(stale, /below\.png.*The proposal no longer applies\./)
  assert.doesNotMatch(stale, /No text is proposed/)
})

test('an unapproved English text is said before a draft is made from it', async () => {
  const given = review()
  given.editor.copies.en = copy('en', { state: 'DRAFT' })
  assert.match(words(await item(given)), /The English text is not approved\./)
  given.editor.copies.en = copy('en', { state: 'APPROVED' })
  assert.doesNotMatch(words(await item(given)), /The English text is not approved\./)
})

test('in a narrow column a specification stacks its name and value, and a long name wraps', async () => {
  const { SectionSpecs } = await import('@/components/inventory/editor/section-specs')
  const { NameAndAddress } = await import('@/components/inventory/editor/section-description')
  const given = { fields: fields({ specs: [{ label: 'A', value: 'B' }] }), onChange: () => {}, readOnly: new Set<string>() }
  assert.match(html(React.createElement(SectionSpecs, given)), /sm:w-56/)
  assert.doesNotMatch(html(React.createElement(SectionSpecs, { ...given, narrow: true })), /sm:w-56/)
  assert.match(html(React.createElement(SectionSpecs, { ...given, narrow: true })), /<textarea[^>]*aria-label="Value of row 1"/)
  assert.match(html(React.createElement(SectionSpecs, given)), /<input[^>]*aria-label="Value of row 1"/)
  assert.match(html(React.createElement(NameAndAddress, { ...given, shopHost: null })), /<input[^>]*id="copy-name"/)
  assert.match(html(React.createElement(NameAndAddress, { ...given, shopHost: null, narrow: true })), /<textarea[^>]*id="copy-name"/)
})
