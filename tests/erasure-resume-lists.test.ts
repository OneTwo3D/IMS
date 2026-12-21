import assert from 'node:assert/strict'
import test from 'node:test'

import { buildResumeLists, resumeAnonymiseAllowed } from '@/lib/domain/erasure/resume-lists'

const people = new Map([
  ['a', { label: 'A', erased: false }],
  ['b', { label: 'B', erased: true }],
  ['spared', { label: 'Spared', erased: false }],
  ['held', { label: 'Held', erased: false }],
  ['late', { label: 'Late', erased: false }],
  ['lateErased', { label: 'Late erased', erased: true }],
])

test('resume lists: the saved live records, the spared ones AND the records that joined since are each listed, apart', () => {
  const lists = buildResumeLists({
    memberIds: ['a', 'b'],
    excludedMemberIds: ['spared'],
    memberIdentityKeys: { 'heldEmail:held': 'x', 'sparedEmail:spared': 'y' },
    joinedIds: ['a', 'spared', 'held', 'late', 'lateErased'],
    currentId: 'a',
    people,
  })
  assert.deepEqual(lists.toErase.map((m) => m.id), ['a'], 'an erased saved record is not listed')
  assert.deepEqual(lists.spared.map((m) => m.id), ['spared'])
  assert.deepEqual(lists.held.map((m) => m.id), ['held'])
  assert.deepEqual(lists.joined.map((m) => m.id), ['late'], 'a live record that joined after the request was saved is listed; an erased one is not')
})

test('resume lists: a record the resume holds back is listed as held and never counted as joined, even if the caller also passes it as joined', () => {
  const lists = buildResumeLists({ memberIds: ['a'], excludedMemberIds: ['spared'], memberIdentityKeys: {}, joinedIds: ['late', 'held'], heldIds: ['held'], currentId: 'a', people })
  assert.deepEqual(lists.joined.map((m) => m.id), ['late'])
  assert.deepEqual(lists.held.map((m) => m.id), ['held'])
})

test('resume lists: nothing joined and nothing spared gives empty lists', () => {
  const lists = buildResumeLists({ memberIds: ['a'], excludedMemberIds: [], memberIdentityKeys: {}, joinedIds: ['a'], currentId: 'a', people })
  assert.deepEqual([lists.joined, lists.spared, lists.held], [[], [], []])
})

test('resume dialog: renders the joined record under "will be anonymised" and the spared record apart under "NOT anonymised"', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { ErasureResumeLists } = await import('@/app/(dashboard)/sales/contacts/[id]/erasure-resume-lists')
  const lists = buildResumeLists({ memberIds: ['a'], excludedMemberIds: ['spared'], memberIdentityKeys: {}, joinedIds: ['a', 'spared', 'late'], currentId: 'a', people })
  const html = renderToStaticMarkup(createElement(ErasureResumeLists, { lists, currentId: 'a' }))
  const erase = /data-testid="gdpr-resume-erase">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? ''
  const spared = /data-testid="gdpr-resume-spared">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? ''
  assert.match(erase, /Late/, 'the joined record is listed with the records that will be anonymised')
  assert.match(erase, /joined this person after the erasure was requested/)
  assert.doesNotMatch(erase, /Spared/)
  assert.match(spared, /Spared/)
  assert.match(html, /2 records will be anonymised/)
})

test('resume dialog: on a spared or joined record\'s own page it does not promise that Anonymise resumes the request', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { ErasureResumeLists } = await import('@/app/(dashboard)/sales/contacts/[id]/erasure-resume-lists')
  for (const currentId of ['spared', 'late']) {
    const lists = buildResumeLists({ memberIds: ['a'], excludedMemberIds: ['spared'], memberIdentityKeys: {}, joinedIds: ['a', 'spared', 'late'], currentId, people })
    assert.equal(lists.resumableHere, false)
    const html = renderToStaticMarkup(createElement(ErasureResumeLists, { lists, currentId }))
    assert.match(html, /gdpr-resume-elsewhere/)
    assert.match(html, /Open one of the records listed below to resume it/)
    assert.doesNotMatch(html, /Anonymise resumes it/)
  }
  const mine = buildResumeLists({ memberIds: ['a'], excludedMemberIds: [], memberIdentityKeys: {}, joinedIds: ['a'], currentId: 'a', people })
  assert.equal(mine.resumableHere, true)
  assert.match(renderToStaticMarkup(createElement(ErasureResumeLists, { lists: mine, currentId: 'a' })), /Anonymise resumes it/)
})

test('resume gate: Anonymise stays off while the preview loads or has failed, is on when no erasure is open, and follows resumableHere once loaded', () => {
  const lists = (resumableHere: boolean) => ({ ...buildResumeLists({ memberIds: ['a'], excludedMemberIds: [], memberIdentityKeys: {}, joinedIds: [], currentId: 'a', people }), resumableHere })
  assert.equal(resumeAnonymiseAllowed({ status: 'loading' }), false)
  assert.equal(resumeAnonymiseAllowed({ status: 'error' }), false, 'a failed preview never enables Anonymise')
  assert.equal(resumeAnonymiseAllowed({ status: 'none' }), true, 'no open erasure: a first-time Anonymise is allowed')
  assert.equal(resumeAnonymiseAllowed({ status: 'ready', lists: lists(true) }), true)
  assert.equal(resumeAnonymiseAllowed({ status: 'ready', lists: lists(false) }), false)
})
