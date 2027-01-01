import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { FAILED_MS, freeze, READ_LIMIT_MS, Remembered, REMEMBERED_MS, REFRESH_AFTER_MS } from '../../../lib/domain/cart/providers/remembered'

/** What the shop's baskets remember of a read: for how long, one read for all who ask at once, and never a failure. */

type Answer = { ok: boolean; n: number; list: string[] }

const warnings: string[] = []
mock.method(console, 'warn', (line: string) => void warnings.push(line))
test.beforeEach(() => { warnings.length = 0 })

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

test('a failed read, thrown or not ok, is answered again for 10 seconds, then asked again', async () => {
  assert.equal(FAILED_MS, 10_000)
  const s = setup()
  const thrown = s.get()
  await settled()
  s.reads[0]!.reject()
  await assert.rejects(thrown, /down/)
  s.clock.at = FAILED_MS - 1
  await assert.rejects(s.get(), /down/)
  assert.equal(s.reads.length, 1)
  s.clock.at = FAILED_MS
  const refused = s.get()
  await settled()
  s.reads[1]!.resolve(false)
  assert.equal((await refused).ok, false)
  s.clock.at = 2 * FAILED_MS - 1
  assert.equal((await s.get()).ok, false)
  assert.equal(s.reads.length, 2)
  s.clock.at = 2 * FAILED_MS
  assert.equal(await read(s), 3)
})

test('the 10 seconds count from the failure, not from the asking', async () => {
  const s = setup()
  const thrown = s.get()
  await settled()
  s.clock.at = 60_000
  s.reads[0]!.reject()
  await assert.rejects(thrown)
  s.clock.at = 60_000 + FAILED_MS - 1
  await assert.rejects(s.get())
  assert.equal(s.reads.length, 1)
})

test('a failed background refresh keeps the old value until its 5 minutes are over, never longer, and is not asked again for 10 seconds', async () => {
  for (const fail of ['reject', 'resolve'] as const) {
    const s = setup()
    await read(s)
    s.clock.at = REFRESH_AFTER_MS
    await s.get()
    await settled()
    if (fail === 'reject') s.reads[1]!.reject()
    else s.reads[1]!.resolve(false)
    await settled()
    s.clock.at = REFRESH_AFTER_MS + FAILED_MS - 1
    assert.equal((await s.get()).n, 1, fail)
    await settled()
    assert.equal(s.reads.length, 2, 'not asked again')
    s.clock.at = REMEMBERED_MS - 1
    assert.equal((await s.get()).n, 1, fail)
    await settled()
    assert.equal(s.reads.length, 3)
    s.reads[2]!.reject()
    await settled()
    // The value is over: what is answered now is the failure, and the old value never.
    s.clock.at = REMEMBERED_MS
    await assert.rejects(s.get(), /down/, fail)
    s.clock.at = REMEMBERED_MS - 1 + FAILED_MS
    assert.equal(await read(s), 4)
  }
})

test('a read that hangs is given up at the limit like one that threw; the next caller asks again after the 10 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(READ_LIMIT_MS, 75_000)
  const s = setup()
  const asked = [s.get(), s.get()]
  const outcomes = Promise.allSettled(asked)
  await settled()
  t.mock.timers.tick(READ_LIMIT_MS)
  assert.deepEqual((await outcomes).map((o) => o.status), ['rejected', 'rejected'])
  assert.deepEqual(warnings, ['[cart] a remembered read did not answer in time'])
  await assert.rejects(s.get())
  assert.equal(s.reads.length, 1)
  s.clock.at = FAILED_MS
  assert.equal(await read(s), 2)
})

test('a background refresh that hangs leaves the old value to its 5 minutes, then a new read starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup()
  await read(s)
  s.clock.at = REFRESH_AFTER_MS
  await s.get()
  await settled()
  t.mock.timers.tick(READ_LIMIT_MS)
  await settled()
  assert.equal(warnings.length, 1)
  s.clock.at = REFRESH_AFTER_MS + 5000
  assert.equal((await s.get()).n, 1)
  assert.equal(s.reads.length, 2)
  s.clock.at = REMEMBERED_MS
  assert.equal(await read(s), 3)
})

test('an answer that comes after the limit is dropped and replaces nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup()
  const first = assert.rejects(s.get())
  await settled()
  t.mock.timers.tick(READ_LIMIT_MS)
  await first
  s.clock.at = FAILED_MS
  assert.equal(await read(s), 2)
  s.reads[0]!.resolve()
  await settled()
  assert.equal((await s.get()).n, 2)
  assert.equal(s.reads.length, 2)
})

test('a negative age counts as expired, for a value and for a failure', async () => {
  const s = setup()
  s.clock.at = 100_000
  await read(s)
  s.clock.at = 99_999
  assert.equal(await read(s), 2)
  const t = setup()
  t.clock.at = 100_000
  const failing = t.get()
  await settled()
  t.reads[0]!.reject()
  await assert.rejects(failing)
  t.clock.at = 99_999
  assert.equal(await read(t), 2)
})

test('at most so many keys are remembered, failures among them, and the oldest goes first', async () => {
  const s = setup(2)
  await read(s, 'a')
  await read(s, 'b')
  const failing = s.get('x')
  await settled()
  s.reads.at(-1)!.reject()
  await assert.rejects(failing) // takes a place: 'a' goes
  const reads = s.reads.length
  await read(s, 'b')
  await assert.rejects(s.get('x'))
  assert.equal(s.reads.length, reads, 'b and the failure of x are held')
  await read(s, 'a') // 'b', now the oldest, goes
  assert.equal(s.reads.length, reads + 1)
  await read(s, 'c') // the failure of x goes
  s.clock.at = 1
  assert.equal(await read(s, 'x'), reads + 3)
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

test('a kept failure that is over takes no place, so it cannot push out a good value', async () => {
  const s = setup(2)
  await read(s, 'a')
  const failing = s.get('x')
  await settled()
  s.reads.at(-1)!.reject()
  await assert.rejects(failing)
  s.clock.at = FAILED_MS
  await read(s, 'b')
  const reads = s.reads.length
  await read(s, 'a')
  await read(s, 'b')
  assert.equal(s.reads.length, reads, 'a and b are both held')
})
