import assert from 'node:assert/strict'
import test from 'node:test'

import {
  afterSave, approveWarning, canTakeOff, canUnlock, carried, conflicting, copyNotes, copyState, differences, discontinuedChanged, discontinuedProblem, pickAfterSave, draftAfter, fieldsOfCopy, planLines,
  plainRefusal, publishedText, readOnlyNames, rebased, unsavedOf, waitingChanges,
} from '@/components/inventory/editor/editor-model'
import { copy, editor } from '@/tests/support/product-editor-fixtures'

// The rules the product editor's screen decides (the data's own rules are tested with the actions, tests/db/product-master-actions.test.ts).

test('an edit waits only while it differs from what is stored, and remembers what it was typed over', () => {
  const stored = copy('de', { version: 3, sourceHash: 'a'.repeat(64), currentSourceHash: 'e'.repeat(64) })
  const english = copy('en', { currentSourceHash: 'e'.repeat(64) })
  const typed = { ...fieldsOfCopy(stored), name: 'Neu' }
  const draft = draftAfter(undefined, stored, english, typed)!
  // I7: an edit of a stored translation keeps the English text it was made from; a new one takes the one on the screen.
  assert.deepEqual([draft.baseVersion, draft.sourceHash], [3, 'a'.repeat(64)])
  assert.equal(draftAfter(undefined, null, english, typed)!.sourceHash, 'e'.repeat(64))
  assert.equal(draftAfter(draft, stored, english, fieldsOfCopy(stored)), undefined, 'typed back')
  assert.equal(draftAfter(undefined, stored, english, { ...fieldsOfCopy(stored), shortDescription: '' }), undefined, 'an empty box is nothing')
  // The English text moves while the translation is being typed: the edit still names the one it was made from.
  assert.equal(draftAfter(draft, stored, copy('en', { currentSourceHash: 'f'.repeat(64) }), typed)!.sourceHash, 'a'.repeat(64))
  assert.equal(draftAfter(undefined, null, null, { ...fieldsOfCopy(null), name: 'x' })!.baseVersion, 0)
})

test('a stored copy that moved under an edit is a conflict that loses neither text', () => {
  const stored = copy('en', { version: 3 })
  const draft = draftAfter(undefined, stored, stored, { ...fieldsOfCopy(stored), name: 'Mine', specs: [{ label: 'a', value: '1' }] })!
  assert.equal(conflicting(draft, stored), false)
  const theirs = copy('en', { version: 4, name: 'Theirs' })
  assert.equal(conflicting(draft, theirs), true)
  assert.deepEqual(differences(draft.fields, fieldsOfCopy(theirs)).map((row) => [row.label, row.mine, row.stored]), [['Name', 'Mine', 'Theirs'], ['Specifications', 'a: 1', '']])
  // The other save said what mine says: still shown as a conflict, not silently dropped.
  assert.equal(draftAfter(draft, copy('en', { version: 4, name: 'Mine' }), stored, draft.fields)!.baseVersion, 3)
  const kept = rebased({ ...draft, sourceHash: 'a'.repeat(64) }, theirs)
  assert.equal(kept.sourceHash, 'a'.repeat(64), 'I7: keeping mine does not say it was checked')
  assert.deepEqual([kept.fields.name, kept.baseVersion, conflicting(kept, theirs)], ['Mine', 4, false])
})

test('states and notes are said in plain words', () => {
  assert.deepEqual([null, copy('en'), copy('en', { state: 'IN_REVIEW' }), copy('en', { state: 'APPROVED' })].map((each) => copyState(each).text), ['Not started', 'Draft', 'In review', 'Approved'])
  const notes = (over: Parameters<typeof copy>[1]) => copyNotes(copy('de', over)).map((note) => note.text).join(' ')
  assert.match(notes({ stale: true, changedSourceFields: ['name', 'seo.description'] }), /out of date.*Changed in English: Name, Description in search results\./)
  assert.match(notes({ stale: true, changedSourceFields: null }), /not recorded/)
  assert.match(notes({ lock: 'edited_here' }), /Typed here/)
  assert.match(notes({ lock: 'edited_in_shop' }), /Edited in the shop.*import still brings/)
  assert.match(notes({ lock: 'origin_unknown' }), /could not say where/)
  assert.match(notes({ temporarySlug: true }), /temporary.*moving-/)
  assert.doesNotMatch(notes({ touchedHere: true }), /./, 'a copy merely touched is not shown as protected')
})

test('a language that is only no longer approved is not a change to publish', () => {
  const none = { version: 2, texts: [], removed: [], media: false, slugOnly: [], notApproved: [], taxonomy: false, product: false }
  assert.deepEqual([waitingChanges(null).publishable, waitingChanges({ ...none, notApproved: ['de'] }).publishable], [false, false])
  assert.match(waitingChanges({ ...none, notApproved: ['de'] }).notes.join(), /German.*no longer approved/)
  const all = waitingChanges({ ...none, texts: ['en', 'de', 'fr'], slugOnly: ['fr'], media: true, taxonomy: true, product: true }, 'de')
  assert.equal(all.publishable, true)
  assert.deepEqual(all.lines.slice(0, 2), ['Text: English', 'Address only: French'])
  assert.equal(all.lines.length, 5)
  assert.equal(waitingChanges({ ...none, texts: ['de'] }, 'de').publishable, false, 'taking German off publishes nothing else')
})

test('the approval warning is given where the shop can take the approval back', () => {
  const woo = editor({ masters: [], copies: { en: copy('en'), de: copy('de', { lock: 'edited_here' }), fr: copy('fr', { lock: 'edited_in_shop' }) } })
  assert.match(approveWarning(woo, 'en')!, /only while the shop shows the English page/)
  assert.equal(approveWarning(woo, 'de'), null, 'typed here')
  assert.ok(approveWarning(woo, 'fr'))
  assert.equal(approveWarning(woo, 'es'), null, 'no copy')
  assert.equal(approveWarning(editor({ masters: ['content', 'translations'], copies: { en: copy('en') } }), 'en'), null)
})

test('giving back and taking off are offered only where they can be done', () => {
  const state = editor({ masters: ['media'], copies: { en: copy('en'), de: copy('de', { lock: 'edited_here' }), fr: copy('fr', { touchedHere: true }) }, publication: { version: 1, publishedAt: '2026-01-01T00:00:00.000Z', languages: ['en', 'de'] } })
  assert.deepEqual((['en', 'de', 'fr', 'es'] as const).map((locale) => canUnlock(state, locale)), [false, true, true, false])
  assert.deepEqual((['en', 'de', 'fr', 'es'] as const).map((locale) => canTakeOff(state, locale)), [false, true, false, false])
  assert.equal(canUnlock(editor({ masters: ['translations'], copies: { de: copy('de', { lock: 'edited_here' }) } }), 'de'), false)
})

test('a redirect without a successor is something to put right', () => {
  assert.match(discontinuedProblem({ rule: 'redirect', successorProductId: null })!, /To put right/)
  assert.equal(discontinuedProblem({ rule: 'redirect', successorProductId: 'x' }), null)
  assert.equal(discontinuedProblem({ rule: 'gone', successorProductId: null }), null)
})

test('I7, M14: what is typed while a save runs stays, over the version the save made', () => {
  const sent = { ...fieldsOfCopy(copy('en', { version: 2 })), name: 'Sent' }
  const saved = copy('en', { version: 3, name: 'Sent' })
  const same = afterSave({ fields: sent, baseVersion: 2, sourceHash: null }, sent, saved)
  assert.deepEqual([same.savedAs, same.baseVersion, same.fields.name], [3, 3, 'Sent'])
  const more = afterSave({ fields: { ...sent, name: 'Sent and more' }, baseVersion: 2, sourceHash: null }, sent, saved)
  assert.deepEqual([more.savedAs, more.baseVersion, more.fields.name], [undefined, 3, 'Sent and more'])
  // Not a conflict while the page still shows the older version.
  assert.equal(conflicting(more, copy('en', { version: 2 })), false)
  // A state change of one's own carries an edit begun meanwhile; an edit over another version stays where it is.
  // N3: and the English text the copy now says it was made from.
  const checked = { version: 3, sourceHash: 'e'.repeat(64) }
  assert.deepEqual(carried({ fields: sent, baseVersion: 2, sourceHash: null }, 2, checked), { fields: sent, baseVersion: 3, sourceHash: 'e'.repeat(64) })
  assert.equal(carried({ fields: sent, baseVersion: 1, sourceHash: null }, 2, checked)!.baseVersion, 1)
  assert.equal(carried(undefined, 2, checked), undefined)
  // N4: a choice made while a save runs stays.
  const picked = { rule: 'keep' as const, successor: null }
  assert.equal(pickAfterSave(picked, picked), null)
  const since = { rule: 'gone' as const, successor: null }
  assert.equal(pickAfterSave(since, picked), since)
})

test('M2, I3: what counts as not saved', () => {
  const copies = { en: copy('en', { version: 3 }), de: null, fr: null, es: null }
  const draft = { fields: fieldsOfCopy(null), baseVersion: 3, sourceHash: null }
  const items = [{ id: 'm1' }]
  const nothing = unsavedOf({ drafts: {}, copies, mediaDrafts: {}, items, discontinued: false })
  assert.deepEqual([nothing.page, [...nothing.languages]], [false, []])
  assert.deepEqual([...unsavedOf({ drafts: { en: draft, de: draft }, copies, mediaDrafts: {}, items, discontinued: false }).languages], ['en', 'de'])
  assert.equal(unsavedOf({ drafts: { en: { ...draft, savedAs: 4 } }, copies, mediaDrafts: {}, items, discontinued: false }).page, false)
  assert.equal(unsavedOf({ drafts: {}, copies, mediaDrafts: { 'gone:en': { base: '', value: 'x' } }, items, discontinued: false }).page, false, 'the item was removed by somebody')
  assert.equal(unsavedOf({ drafts: {}, copies, mediaDrafts: { 'm1:en': { base: '', value: 'x' } }, items, discontinued: false }).page, true)
  assert.equal(unsavedOf({ drafts: {}, copies, mediaDrafts: {}, items, discontinued: true }).page, true)
  const stored = { rule: null, successorProductId: null }
  assert.equal(discontinuedChanged(null, stored), false)
  assert.equal(discontinuedChanged({ rule: 'none', successor: null }, stored), false)
  assert.equal(discontinuedChanged({ rule: 'gone', successor: null }, stored), true)
})

test('M4, M5: refusals and read-only groups are said by the names on the screen', () => {
  assert.equal(readOnlyNames(['content', 'seo']), 'the name and descriptions, the address and search fields')
  assert.equal(plainRefusal('fields.name: Too small: expected string to have >=1 characters'), 'Name: must not be empty')
  assert.equal(plainRefusal('fields.seo.titleOverride: Too big: expected string to have <=500 characters; fields.specs.1.label: Too small: expected string to have >=1 characters'),
    'Title in search results: at most 500 characters; Specifications, row 2, label: must not be empty')
  assert.equal(plainRefusal('fields.slug: lower case a-z, 0-9 and hyphens, 1 to 200 characters'), 'Address (slug): lower case a-z, 0-9 and hyphens, 1 to 200 characters')
  assert.equal(plainRefusal('Not published: the English copy is not approved.'), 'Not published: the English copy is not approved.')
})

test('I6: what goes out is said a line each, and the result names every product', () => {
  const plan = {
    productId: 'p1', sku: 'A-1', name: 'A', first: false, changed: true, token: 't',
    languages: [{ locale: 'en' as const, what: 'address' as const }, { locale: 'de' as const, what: 'kept' as const }, { locale: 'fr' as const, what: 'new' as const }],
    stayOut: [{ locale: 'es' as const, why: 'not_approved' as const }], media: true, taxonomy: false, product: false,
  }
  assert.deepEqual(planLines(plan), [
    'English: only the address changes', 'German: stays as published, the working copy is not approved', 'French: new on the page',
    'Spanish: stays out, not approved', 'Pictures and downloads change',
  ])
  assert.deepEqual(planLines({ ...plan, changed: false, media: false }).at(-1), 'Nothing new: no new version.')
  assert.equal(publishedText([{ productId: 'p1', version: 2, changed: true }], [plan], 'p1'), 'Published, version 2.')
  assert.equal(publishedText([{ productId: 'p1', version: 2, changed: false }], [plan], 'p1'), 'Nothing had changed since the last publication.')
  assert.equal(publishedText([{ productId: 'p1', version: 2, changed: true }, { productId: 'p2', version: 5, changed: false }], [plan, { ...plan, productId: 'p2', sku: 'B-2' }], 'p1'),
    'Published: A-1 version 2. Nothing new for B-2.')
})

test('M6: no claim is made about languages the shop no longer shows', () => {
  const waiting = { version: 2, texts: [], removed: ['de' as const], media: false, slugOnly: [], notApproved: [], taxonomy: false, product: false }
  assert.deepEqual(waitingChanges(waiting).notes, [])
})
