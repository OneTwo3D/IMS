import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { atMost, startDeadline } from '@/lib/connectors/deadline'

/** The rejections nobody handled while `run` ran, and for a moment after. */
async function unhandled(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = []
  const note = (reason: unknown) => seen.push(reason)
  process.on('unhandledRejection', note)
  try {
    await run()
    await sleep(20)
  } finally {
    process.off('unhandledRejection', note)
  }
  return seen
}

const rejectsAfter = (ms: number) => sleep(ms).then(() => { throw new Error('late failure') })

test('atMost gives up at the limit and ignores what the work does later', async () => {
  assert.deepEqual(await unhandled(async () => {
    // The work fails well after the limit: on a busy machine a short gap lets both timers fire in one turn, the work's first.
    await assert.rejects(atMost(rejectsAfter(250), 10), /slow/)
    assert.equal(await atMost(Promise.resolve('in time'), 1000), 'in time')
    await sleep(300)
  }), [])
})

test('within a deadline, a late rejection of the work is ignored', async () => {
  assert.deepEqual(await unhandled(async () => {
    const deadline = startDeadline(10)
    await assert.rejects(deadline.within(rejectsAfter(250)), /timeout/)
    assert.equal(deadline.late(), true)
    assert.equal(deadline.left(), 0)
    deadline.stop()
    await sleep(300)
  }), [])
})

test('a limit that passes with nothing waiting on it raises nothing', async () => {
  assert.deepEqual(await unhandled(async () => {
    const deadline = startDeadline(2)
    await sleep(15)
    assert.equal(deadline.signal.aborted, true)
    deadline.stop()
  }), [])
})

test('after stop the signal is never aborted: the timer is cleared', async () => {
  const deadline = startDeadline(10)
  assert.equal(deadline.late(), false)
  assert.ok(deadline.left() > 0)
  deadline.stop()
  await sleep(30)
  assert.equal(deadline.signal.aborted, false)
})

test('atMost clears its timer: a finished call does not keep the process waiting', async (t) => {
  const cleared: unknown[] = []
  const real = globalThis.clearTimeout
  t.mock.method(globalThis, 'clearTimeout', (timer: ReturnType<typeof setTimeout>) => { cleared.push(timer); real(timer) })
  await atMost(Promise.resolve(1), 60_000)
  assert.equal(cleared.length, 1)
})

// A timer can fire a millisecond before the clock says the limit has passed: the clock is held just short of it here.
test('once the limit has fired nothing is left, whatever the clock says', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const deadline = startDeadline(5)
  await new Promise((resolve) => deadline.signal.addEventListener('abort', resolve, { once: true }))
  assert.equal(deadline.late(), true)
  assert.equal(deadline.left(), 0)
  deadline.stop()
})
