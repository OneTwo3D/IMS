import assert from 'node:assert/strict'
import test from 'node:test'

import { freeze, Remembered, REMEMBERED_MS, REFRESH_AFTER_MS } from '../../../lib/domain/cart/providers/remembered'

/** What the shop's baskets remember of a read: for how long, one read for all who ask at once, and never a failure. */

type Answer = { ok: boolean; n: number; list: string[] }

function setup(maxKeys = 1) {
  const clock = { at: 0 }
  const reads: { key: string; resolve: (ok?: boolean) => void; reject: () => void }[] = []
  const memory = new Remembered<Answer>(maxKeys, (answer) => answer.ok)
  const get = (key = '') =>
    memory.get(
      key,
      () => new Promise<Answer>((resolve, reject) => {
        const n = reads.length + 1
        reads.push({ key, resolve: (ok = true) => resolve({ ok, n, list: ['a'] }), reject: () => reject(new Error('down')) })
      }),
      () => clock.at,
    )
  return { clock, reads, get }
}
const settled = () => new Promise((resolve) => setImmediate(resolve))
/** Asks and answers the read that the asking started. */
async function read(s: ReturnType<typeof setup>, key = '') {
  const before = s.reads.length
  const asked = s.get(key)
  await settled()
  if (s.reads.length > before) s.reads.at(-1)!.resolve()
  return (await asked).n
}

test('a read is remembered for 5 minutes from the moment it was asked', async () => {
  assert.equal(REMEMBERED_MS, 300_000)
  const s = setup()
  assert.equal(await read(s), 1)
  s.clock.at = REFRESH_AFTER_MS - 1
  assert.equal(await read(s), 1)
  assert.equal(s.reads.length, 1)
  s.clock.at = REMEMBERED_MS
  assert.equal(await read(s), 2)
})

test('any number of callers at the same moment share one read', async () => {
  const s = setup()
  const asked = [s.get(), s.get(), s.get()]
  await settled()
  assert.equal(s.reads.length, 1)
  s.reads[0]!.resolve()
  assert.deepEqual((await Promise.all(asked)).map((a) => a.n), [1, 1, 1])
})

test('from 4 minutes a caller gets the remembered value at once while one read runs behind it', async () => {
  assert.equal(REFRESH_AFTER_MS, 240_000)
  const s = setup()
  await read(s)
  s.clock.at = REFRESH_AFTER_MS
  assert.equal((await s.get()).n, 1)
  assert.equal((await s.get()).n, 1)
  await settled()
  assert.equal(s.reads.length, 2)
  s.reads[1]!.resolve()
  await settled()
  assert.equal((await s.get()).n, 2)
  assert.equal(s.reads.length, 2)
})

test('from 5 minutes callers wait for the one read, also for one already running behind them', async () => {
  const s = setup()
  await read(s)
  s.clock.at = REFRESH_AFTER_MS
  await s.get()
  s.clock.at = REMEMBERED_MS
  const asked = [s.get(), s.get()]
  await settled()
  assert.equal(s.reads.length, 2)
  s.reads[1]!.resolve()
  assert.deepEqual((await Promise.all(asked)).map((a) => a.n), [2, 2])
})

test('a failed read, thrown or not ok, is never remembered', async () => {
  const s = setup()
  const thrown = s.get()
  await settled()
  s.reads[0]!.reject()
  await assert.rejects(thrown, /down/)
  const refused = s.get()
  await settled()
  s.reads[1]!.resolve(false)
  assert.equal((await refused).ok, false)
  assert.equal(await read(s), 3)
})

test('a failed background refresh keeps the old value until its 5 minutes are over, never longer', async () => {
  for (const fail of ['reject', 'resolve'] as const) {
    const s = setup()
    await read(s)
    s.clock.at = REFRESH_AFTER_MS
    await s.get()
    await settled()
    if (fail === 'reject') s.reads[1]!.reject()
    else s.reads[1]!.resolve(false)
    await settled()
    s.clock.at = REMEMBERED_MS - 1
    assert.equal((await s.get()).n, 1, fail)
    await settled()
    s.reads.at(-1)!.reject() // the refresh that this caller started
    await settled()
    s.clock.at = REMEMBERED_MS
    const waiting = s.get()
    await settled()
    s.reads.at(-1)!.reject()
    await assert.rejects(waiting, /down/, fail)
  }
})

test('at most so many keys are remembered and the oldest goes first; a failed read takes no place', async () => {
  const s = setup(2)
  await read(s, 'a')
  await read(s, 'b')
  const failing = s.get('x')
  await settled()
  s.reads.at(-1)!.reject()
  await assert.rejects(failing)
  const reads = s.reads.length
  await read(s, 'a')
  await read(s, 'b')
  assert.equal(s.reads.length, reads, 'the failed one pushed nothing out')
  await read(s, 'c')
  await read(s, 'b')
  assert.equal(s.reads.length, reads + 1, 'b is still there')
  await read(s, 'a')
  assert.equal(s.reads.length, reads + 2, 'a, the oldest, was gone')
})

test('a remembered value cannot be changed by a caller, maps and sets included', async () => {
  const value = freeze({ rows: [{ a: '1' }], map: new Map([['k', { list: ['x'] }]]), set: new Set(['y']) })
  assert.throws(() => value.rows.push({ a: '2' }), TypeError)
  assert.throws(() => { value.rows[0]!.a = '2' }, TypeError)
  assert.throws(() => value.map.set('k', { list: [] }), TypeError)
  assert.throws(() => value.map.delete('k'), TypeError)
  assert.throws(() => value.map.clear(), TypeError)
  assert.throws(() => value.set.add('z'), TypeError)
  assert.throws(() => value.map.get('k')!.list.sort().push('z'), TypeError)
  assert.deepEqual([value.map.get('k')!.list, [...value.set]], [['x'], ['y']])
  const s = setup()
  await read(s)
  const held = await s.get()
  assert.throws(() => held.list.push('b'), TypeError)
})
