import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { tagDraftOf, tagInputOf } from '@/components/taxonomy/payloads'
import { copy, editor } from '../support/product-editor-fixtures'

/** The rules the editor's screens decide, seen in what they render. Browser behaviour (typing, dialogs, focus) is e2e/product-editor.spec.ts. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-taxonomy', { namedExports: { setProductCategories: async () => ({}), saveTag: async () => ({}), deleteTag: async () => ({}) } })
mock.module('@/app/actions/product-picker', { namedExports: { searchPickerProducts: async () => ({}) } })

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
/** The opening tag of the button that reads `label`, or null where there is none. */
const button = (markup: string, label: string): string | null => {
  for (const match of markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)) {
    // The heading of a box is a button too.
    if (match[0].slice(0, match[0].indexOf('>')).includes('aria-controls="box-')) continue
    if (match[1]!.replace(/<[^>]*>/g, '') === label) return match[0].slice(0, match[0].indexOf('>') + 1)
  }
  return null
}
const enabled = (markup: string, label: string) => {
  const found = button(markup, label)
  assert.ok(found, `no button "${label}"`)
  // A button that keeps the focus says it with aria-disabled.
  return !/\sdisabled=""|\saria-disabled="true"/.test(found)
}
const nothing = () => {}

async function bar(over: Record<string, unknown> = {}) {
  const { PublishBar } = await import('@/components/inventory/editor/publish-bar')
  return html(React.createElement(PublishBar, {
    editor: editor({ copies: { en: copy('en') } }), locale: 'en', unsaved: false, canSave: false, pending: false, message: null, error: null, findings: [], together: [], takeOff: null,
    onSave: nothing, onSubmit: nothing, onApprove: nothing, onReturnToDraft: nothing, checked: false, onChecked: nothing, onMarkChecked: nothing, onPublish: nothing, onAskTakeOff: nothing, onTakeOff: nothing, onCancelTakeOff: nothing, onHidden: nothing, onShown: nothing, onUnlock: nothing,
    ...over,
  }))
}

test('shown in shop lists is a switch in the publish box; while WooCommerce masters content it is read only with the reason', async () => {
  const product = { ...editor().product, catalogueVisible: false }
  const writable = await bar({ editor: editor({ product, copies: { en: copy('en') } }) })
  assert.match(writable, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Shown in shop lists"|aria-label="Shown in shop lists"[^>]*aria-checked="false"|aria-checked="false"[^>]*aria-label="Shown in shop lists"/)
  const readOnly = await bar({ editor: editor({ product, masters: ['seo'], copies: { en: copy('en') } }) })
  assert.doesNotMatch(readOnly, /role="switch"/)
  assert.match(readOnly.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), /Shown in shop lists No .*WooCommerce is the master/)
})

test('nothing is sent on, approved or published over something typed and not saved', async () => {
  const saved = await bar()
  for (const label of ['Send to review', 'Approve', 'Publish']) assert.equal(enabled(saved, label), true, label)
  assert.equal(enabled(saved, 'Save draft'), false)
  const typed = await bar({ unsaved: true, canSave: true })
  for (const label of ['Send to review', 'Approve', 'Publish', 'Hide from the webshop']) assert.equal(enabled(typed, label), false, label)
  assert.equal(enabled(typed, 'Save draft'), true)
})

test('a language is taken off only where the published page shows it, never English', async () => {
  const published = editor({ copies: { en: copy('en'), de: copy('de'), fr: copy('fr') }, publication: { version: 2, publishedAt: '2026-12-01T00:00:00.000Z', languages: ['en', 'de'] } })
  assert.ok(button(await bar({ editor: published, locale: 'de' }), 'Take German off the page'))
  assert.equal(button(await bar({ editor: published, locale: 'fr' }), 'Take French off the page'), null)
  assert.equal(button(await bar({ editor: published, locale: 'en' }), 'Take English off the page'), null)
})

test('publishing and taking off are refused while WooCommerce masters every group, and the reason is said', async () => {
  const published = editor({ masters: [], copies: { en: copy('en'), de: copy('de') }, publication: { version: 1, publishedAt: '2026-12-01T00:00:00.000Z', languages: ['en', 'de'] } })
  const markup = await bar({ editor: published, locale: 'de' })
  assert.equal(enabled(markup, 'Publish'), false)
  assert.equal(enabled(markup, 'Take German off the page'), false)
  assert.match(markup, /WooCommerce is the master of every group/)
})

test('a language that is only no longer approved is not offered as a change to publish', async () => {
  const waiting = { version: 1, texts: [], removed: [], media: false, slugOnly: [], notApproved: ['de' as const], taxonomy: false, product: false }
  const markup = await bar({ editor: editor({ copies: { en: copy('en') }, publication: { version: 1, publishedAt: '2026-12-01T00:00:00.000Z', languages: ['en', 'de'] }, changesWaiting: waiting }) })
  assert.doesNotMatch(markup, /Changes waiting|Publishing would change/)
  assert.match(markup, /German: published, but the working copy is no longer approved/)
  const texts = await bar({ editor: editor({ changesWaiting: { ...waiting, texts: ['en'], notApproved: [] } }) })
  assert.match(texts, /Changes waiting/)
})

test('a published Component is not offered changes to publish: its page is not shown', async () => {
  const changesWaiting = { version: 1, texts: ['en' as const], removed: [], media: false, slugOnly: [], notApproved: [], taxonomy: false, product: false }
  const published = { copies: { en: copy('en') }, publication: { version: 1, publishedAt: '2026-12-01T00:00:00.000Z', languages: ['en' as const] }, changesWaiting }
  assert.match(await bar({ editor: editor(published) }), /Changes waiting[\s\S]*Publishing would change/)
  const component = await bar({ editor: editor({ ...published, component: true }) })
  assert.doesNotMatch(component, /Changes waiting|Publishing would change/)
  assert.match(component, />Not shown, version 1</)
})

test('the reasons a product is not shown, a hidden product and the warning at the approve button', async () => {
  const markup = await bar({
    editor: editor({
      masters: ['media'], copies: { en: copy('en', { lock: null }) }, hidden: { since: '2026-12-01T00:00:00.000Z', byUserId: 'u' },
      notShown: [{ code: 'hidden_by_person', why: 'a person hid it' }, { code: 'archived', why: 'it is archived' }],
    }),
  })
  assert.match(markup, /a person hid it[\s\S]*it is archived/)
  assert.ok(button(markup, 'Show in the webshop again'))
  assert.equal(button(markup, 'Hide from the webshop'), null)
  assert.match(markup, /<p id="approve-warning"[^>]*>WooCommerce is the master of this text\. The approval lasts only while the shop shows/)
  assert.match(button(markup, 'Approve')!, /aria-describedby="approve-warning"/)
})

test('a refused address names the product that holds it and offers publishing both; findings are listed with their weight', async () => {
  const markup = await bar({
    together: [{ holderId: 'p2', sku: 'OTHER-2', name: 'Other nozzle', slug: 'brass-nozzle', locale: 'de', shown: false, notShown: [{ code: 'archived', why: 'it is archived' }] }],
    findings: [{ code: 'a', severity: 'block', detail: 'No name.' }, { code: 'b', severity: 'warn', detail: 'No description.' }],
  })
  // The name first, the SKU after it.
  assert.match(markup, /href="\/inventory\/p2\/editor"[^>]*>(?:<[^>]*>)*Other nozzle(?:<[^>]*>)*OTHER-2(?:<[^>]*>)*<\/a> has the address brass-nozzle in German/)
  assert.match(markup, /It is not shown \(it is archived\) and keeps the address/)
  assert.ok(button(markup, 'Publish together with Other nozzle (OTHER-2)'))
  assert.match(markup, /Blocks approval[\s\S]*No name\.[\s\S]*Warning[\s\S]*No description\./)
})

test('the preview frame has the one sandbox token the staff pictures need and never scripts, and offers downloads outside it', async () => {
  const { PreviewFrame } = await import('@/components/inventory/editor/preview-frame')
  const downloads = [{ id: 'm1', kind: 'download' as const, position: 0, name: 'manual.pdf', bytes: 10, width: null, alt: {}, title: { en: 'Manual' }, shareIn: [], publicUrl: null }]
  const markup = html(React.createElement(PreviewFrame, { productId: 'p1', locale: 'en', version: 3, downloads }))
  assert.match(markup, /sandbox="allow-same-origin"/)
  assert.doesNotMatch(markup, /allow-scripts/)
  assert.match(markup, /src="\/api\/preview\/product\/p1\?locale=en&amp;v=3"/)
  assert.match(markup.slice(markup.indexOf('</iframe>')), /href="\/api\/product-media\/m1"[^>]*>Manual<\/a>/)
  assert.doesNotMatch(html(React.createElement(PreviewFrame, { productId: 'p1', locale: 'fr', version: null, downloads: [] })), /<iframe/)
})

test('the two tabs of a product are full page loads, so that the editor gets its own policy', async () => {
  const { ProductTabs } = await import('@/components/inventory/editor/product-tabs')
  const markup = html(React.createElement(ProductTabs, { productId: 'p1', current: 'editor' }))
  assert.match(markup, /<a[^>]*href="\/inventory\/p1"/)
  assert.match(markup, /<a[^>]*aria-current="page"[^>]*>Webshop<\/a>|<a[^>]*href="\/inventory\/p1\/editor"[^>]*aria-current="page"/)
})

test('categories: the first added is the primary, a removed primary passes on, and nothing is offered while WooCommerce masters them', async () => {
  const { ProductCategories, withCategory } = await import('@/components/inventory/editor/product-categories')
  assert.deepEqual(withCategory([], null, 'a', true), { ids: ['a'], primaryId: 'a' })
  assert.deepEqual(withCategory(['a', 'b'], 'a', 'a', false), { ids: ['b'], primaryId: 'b' })
  assert.deepEqual(withCategory(['a'], 'a', 'a', false), { ids: [], primaryId: null })
  const props = { productId: 'p1', categories: [{ id: 'a', path: 'Parts > Nozzles' }, { id: 'b', path: 'Tools' }], selected: ['a'], primaryId: 'a' }
  const readOnly = html(React.createElement(ProductCategories, { ...props, readOnly: true }))
  assert.match(readOnly, /Parts &gt; Nozzles/)
  assert.match(readOnly, /Read only: WooCommerce is the master/)
  assert.doesNotMatch(readOnly.replace(/<h2[\s\S]*?<\/h2>/, ''), /<select|<button/)
  const writable = html(React.createElement(ProductCategories, { ...props, readOnly: false }))
  // Ticking adds and unticking removes; the one that is not main can be made it.
  assert.equal((writable.match(/type="checkbox"/g) ?? []).length, 2)
  assert.match(writable, /type="checkbox"[^>]*checked=""/)
  assert.doesNotMatch(writable, /aria-label="Make Parts &gt; Nozzles the main category"/)
})

test('tags: read only with the reason while WooCommerce masters the taxonomy', async () => {
  const { TagsTable } = await import('@/components/taxonomy/tags-table')
  const tags = [{ id: 't1', name: 'Brass', copy: {}, productCount: 2 }]
  const readOnly = html(React.createElement(TagsTable, { tags, taxonomyReadOnly: true, translationsReadOnly: true }))
  assert.match(readOnly, /Read only: WooCommerce is the master/)
  assert.equal(button(readOnly, 'New tag'), null)
  assert.doesNotMatch(readOnly, /aria-label="Delete Brass"/)
  const writable = html(React.createElement(TagsTable, { tags, taxonomyReadOnly: false, translationsReadOnly: false }))
  assert.ok(button(writable, 'New tag'))
  assert.match(writable, /aria-label="Delete Brass"/)
})

test('a tag save sends only the languages that were changed, and refuses texts without an address', () => {
  const stored = tagDraftOf({ id: 't1', name: 'Brass', productCount: 0, copy: { de: { name: 'Messing', slug: 'messing', description: null, seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } } } })
  const renamed = tagInputOf({ ...stored, name: 'Brass alloy' }, stored)
  assert.deepEqual(renamed, { ok: true, value: { id: 't1', name: 'Brass alloy', copy: {} } })
  const removed = tagInputOf({ ...stored, copy: { ...stored.copy, de: tagDraftOf().copy.de } }, stored)
  assert.equal(removed.ok && removed.value.copy.de, null)
  const noAddress = tagInputOf({ ...stored, copy: { ...stored.copy, fr: { ...stored.copy.fr, name: 'Laiton' } } }, stored)
  assert.equal(noAddress.ok, false)
})

test('I5, I7: back to draft is offered for a copy that is not one; the tick is offered for an out-of-date translation, unticked', async () => {
  assert.equal(button(await bar(), 'Back to draft'), null)
  for (const state of ['IN_REVIEW', 'APPROVED'] as const) assert.equal(enabled(await bar({ editor: editor({ copies: { en: copy('en', { state }) } }) }), 'Back to draft'), true)
  const stale = editor({ copies: { en: copy('en'), de: copy('de', { stale: true }) } })
  const markup = await bar({ editor: stale, locale: 'de' })
  assert.match(markup, /<input type="checkbox"[^>]*>Checked against the English text/)
  assert.doesNotMatch(markup, /checked=""/)
  assert.equal(enabled(markup, 'Mark as checked'), false)
  assert.equal(enabled(await bar({ editor: stale, locale: 'de', checked: true }), 'Mark as checked'), true)
  assert.doesNotMatch(await bar({ editor: stale, locale: 'en' }), /Checked against/)
})

test('M4: read-only fields name their groups in words, and only those of this language', async () => {
  const none = { fields: [], groups: [], note: null }
  const markup = await bar({ editor: editor({ masters: ['content'], copies: { en: copy('en') }, readOnly: { en: { fields: ['slug'], groups: ['seo'], note: null }, de: none, fr: none, es: none } }) })
  assert.match(markup, /master of them: the address and search fields\./)
})

test('I6: the list before a publication names each product and what goes out of it', async () => {
  const { PlanList } = await import('@/components/inventory/editor/publish-dialog')
  const plan = { productId: 'p2', sku: 'B-2', name: 'Other', first: true, changed: true, token: 't', languages: [{ locale: 'en' as const, what: 'new' as const }], stayOut: [{ locale: 'de' as const, why: 'no_text' as const }], media: false, taxonomy: false, product: false }
  const markup = html(React.createElement(PlanList, { plans: [{ ...plan, productId: 'p1', sku: 'A-1' }, plan] }))
  assert.match(markup, />Other<[^]*?>A-1<[^]*?first publication[^]*?>B-2<[\s\S]*English: new on the page[\s\S]*German: stays out, there is no text/)
})
