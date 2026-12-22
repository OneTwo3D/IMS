import assert from 'node:assert/strict'
import test from 'node:test'

import { runKeyedAction, UnresolvedActions } from '../lib/domain/inventory/keyed-action.ts'

type Payload = { qty: number }
type Reply = { ok: true } | { ok: false; message: string }

/** A server that books once per key; `drop` loses the next reply after booking. */
function harness() {
  const store = new UnresolvedActions<Payload>()
  const booked = new Map<string, Payload>()
  const sent: Array<{ key: string; payload: Payload }> = []
  const server = { drop: false, refuse: null as string | null, refreshFails: false }
  let keys = 0
  const run = (itemId: string, payload?: Payload) => runKeyedAction({
    store,
    itemId,
    payload,
    newKey: () => `key-${++keys}`,
    action: async (key, p): Promise<Reply> => {
      sent.push({ key, payload: p })
      if (server.refuse) return { ok: false, message: server.refuse }
      if (!booked.has(key)) booked.set(key, p)
      if (server.drop) {
        server.drop = false
        throw new Error('dropped')
      }
      return { ok: true }
    },
    onBooked: () => undefined,
    refresh: async () => {
      if (server.refreshFails) throw new Error('refresh failed')
    },
  })
  return { store, booked, sent, server, run }
}

test('a lost reply, another item selected, then a retry: one booking, with the original key and payload', async () => {
  const h = harness()
  h.server.drop = true
  assert.deepEqual(await h.run('a', { qty: 2 }), { kind: 'no-answer' })
  assert.deepEqual(await h.run('b', { qty: 1 }), { kind: 'done', refreshed: true })
  // Back on item a: a new booking is blocked, whatever it says.
  assert.deepEqual(await h.run('a', { qty: 2 }), { kind: 'blocked' })
  assert.deepEqual(await h.run('a', { qty: 5 }), { kind: 'blocked' })
  assert.deepEqual(await h.run('a'), { kind: 'done', refreshed: true })
  assert.deepEqual(h.sent.filter((s) => s.key === 'key-1'), [{ key: 'key-1', payload: { qty: 2 } }, { key: 'key-1', payload: { qty: 2 } }])
  assert.equal(h.booked.size, 2)
  assert.equal(h.store.get('a'), null)
})

test('a booked action whose refresh fails is reported as booked and cannot be retried', async () => {
  const h = harness()
  h.server.refreshFails = true
  assert.deepEqual(await h.run('a', { qty: 2 }), { kind: 'done', refreshed: false })
  assert.deepEqual(await h.run('a'), { kind: 'blocked' })
  assert.equal(h.booked.size, 1)
})

test('a refusal is an answer: the key is spent and a new booking is allowed', async () => {
  const h = harness()
  h.server.refuse = 'no'
  assert.deepEqual(await h.run('a', { qty: 2 }), { kind: 'refused', message: 'no' })
  h.server.refuse = null
  assert.deepEqual(await h.run('a', { qty: 2 }), { kind: 'done', refreshed: true })
  assert.deepEqual(h.sent.map((s) => s.key), ['key-1', 'key-2'])
})
