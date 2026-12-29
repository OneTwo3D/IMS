import assert from 'node:assert/strict'
import test from 'node:test'

import {
  approveWarning, canTakeOff, canUnlock, conflicting, copyNotes, copyState, differences, discontinuedProblem, draftAfter, fieldsOfCopy, rebased, waitingChanges,
} from '@/components/inventory/editor/editor-model'
import { copy, editor } from '@/tests/support/product-editor-fixtures'

// The rules the product editor's screen decides (the data's own rules are tested with the actions, tests/db/product-master-actions.test.ts).

test('an edit waits only while it differs from what is stored, and remembers what it was typed over', () => {
  const stored = copy('de', { version: 3, currentSourceHash: 'a'.repeat(64) })
  const english = copy('en', { currentSourceHash: 'e'.repeat(64) })
  const typed = { ...fieldsOfCopy(stored), name: 'Neu' }
  const draft = draftAfter(undefined, stored, english, typed)!
  assert.deepEqual([draft.baseVersion, draft.sourceHash], [3, 'e'.repeat(64)])
  assert.equal(draftAfter(draft, stored, english, fieldsOfCopy(stored)), undefined, 'typed back')
  assert.equal(draftAfter(undefined, stored, english, { ...fieldsOfCopy(stored), shortDescription: '' }), undefined, 'an empty box is nothing')
  // The English text moves while the translation is being typed: the edit still names the one it was made from.
  assert.equal(draftAfter(draft, stored, copy('en', { currentSourceHash: 'f'.repeat(64) }), typed)!.sourceHash, 'e'.repeat(64))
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
  const kept = rebased(draft, theirs, theirs)
  assert.deepEqual([kept.fields.name, kept.baseVersion, conflicting(kept, theirs)], ['Mine', 4, false])
})

test('states and notes are said in plain words', () => {
  assert.deepEqual([null, copy('en'), copy('en', { state: 'IN_REVIEW' }), copy('en', { state: 'APPROVED' })].map((each) => copyState(each).text), ['Not started', 'Draft', 'In review', 'Approved'])
  const notes = (over: Parameters<typeof copy>[1]) => copyNotes(copy('de', over)).map((note) => note.text).join(' ')
  assert.match(notes({ stale: true, changedSourceFields: ['name', 'seo.description'] }), /out of date.*Changed in English: Name, Search description\./)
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
