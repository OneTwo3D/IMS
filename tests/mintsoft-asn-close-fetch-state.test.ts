import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyMintsoftAsnFetchByIdResult } from '@/lib/connectors/mintsoft/api/client'
import { liveAsnBody, liveAsnItem } from '@/tests/fixtures/mintsoft-live-asn-bodies'

const item = (id: number) => liveAsnItem({ id, sourceLineId: `pol-${id}`, sku: `S${id}`, expected: 10, booked: 4, received: 4, complete: false })

test('only an HTTP 404 is absent', () => {
  assert.deepEqual(classifyMintsoftAsnFetchByIdResult('1', { status: 404, data: null }), { kind: 'absent' })
})

test('a 200 the normaliser cannot read is unreadable, never absent', () => {
  assert.deepEqual(classifyMintsoftAsnFetchByIdResult('1', { status: 200, data: 'not an asn' }), { kind: 'unreadable' })
  assert.deepEqual(classifyMintsoftAsnFetchByIdResult('1', { status: 200, data: { Unexpected: true } }), { kind: 'unreadable' })
})

test('a transport or server failure throws (unreachable)', () => {
  assert.throws(() => classifyMintsoftAsnFetchByIdResult('1', { status: 500, data: null, error: 'boom' }))
})

test('a readable ASN is found; an item dropped for lacking its SourceLineId is flagged', () => {
  const ok = classifyMintsoftAsnFetchByIdResult('1', { status: 200, data: liveAsnBody({ poReference: '1', statusName: 'PARTIALLYBOOKED', statusId: 3, items: [item(1)] }) })
  assert.equal(ok.kind === 'found' && ok.itemsDropped, false)
  const body = liveAsnBody({ poReference: '1', statusName: 'PARTIALLYBOOKED', statusId: 3, items: [item(1), item(2)] })
  delete (body.Items as Record<string, unknown>[])[1]!.SourceLineId
  const dropped = classifyMintsoftAsnFetchByIdResult('1', { status: 200, data: body })
  assert.equal(dropped.kind === 'found' && dropped.itemsDropped, true)
})
