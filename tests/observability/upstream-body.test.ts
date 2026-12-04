import assert from 'node:assert/strict'
import test from 'node:test'

import { describeUpstreamBody } from '@/lib/observability/upstream-body'

test('caps the excerpt and marks the cut', () => {
  const out = describeUpstreamBody('x'.repeat(5000), { max: 50 })
  assert.equal(out, `${'x'.repeat(50)}…`)
})

test('defaults to 200 characters', () => {
  assert.equal(describeUpstreamBody('y'.repeat(300)).length, 201)
})

test('a short body is kept whole, with whitespace collapsed', () => {
  assert.equal(describeUpstreamBody('  bad\n\n request   here '), 'bad request here')
})

test('credential patterns and e-mail addresses are scrubbed before the cut', () => {
  const out = describeUpstreamBody('{"error":"nope","api_key":"abc123secret"} contact jane@example.com Bearer abcdefghijkl')
  assert.ok(!out.includes('abc123secret'))
  assert.ok(!out.includes('jane@example.com'))
  assert.ok(!out.includes('abcdefghijkl'))
})

test('a secret straddling the cut point is not left half-visible', () => {
  const out = describeUpstreamBody(`${'a'.repeat(190)} password=hunter2hunter2hunter2`, { max: 200 })
  assert.ok(!out.includes('hunter2'))
})

test('non-string bodies are JSON-encoded; empty and absent bodies give an empty string', () => {
  assert.equal(describeUpstreamBody({ a: 1 }), '{"a":1}')
  assert.equal(describeUpstreamBody(null), '')
  assert.equal(describeUpstreamBody(undefined), '')
  assert.equal(describeUpstreamBody('   '), '')
})

test('never throws on an unserialisable body', () => {
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.equal(describeUpstreamBody(cyclic), '[unreadable body]')
})
