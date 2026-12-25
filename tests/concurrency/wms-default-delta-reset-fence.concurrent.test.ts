/**
 * THE RESET GENERATION FENCE UNDER THE DEFAULT SCOPE LOCK, ON A REAL POSTGRES.
 *
 * For a connector that declares no `hooks.deltaScopeLock` the scope token is the constant `unbound`,
 * so the save-time scope comparison in `saveWmsDeltaCursors` always passes. The reset generation is
 * then the only thing that stops a sweep which started before `resetWmsDeltaCursors`, and finishes
 * after it, from writing its old watermark back. These cases show that it is enough, PROVIDED the
 * reset runs in a transaction that has taken the same default lock first (`resetUnderTheDefaultLock`
 * below). The lock's own read-then-write ordering is proved in
 * wms-default-delta-scope-lock.concurrent.test.ts and is not repeated here.
 *
 * The sweep's read and save are the production wiring (`createPrismaDispatchDeps` for a connector id
 * with no registry definition, so it gets the default lock). No shipped path resets a default-lock
 * connector's cursors, so the reset caller here is written out as such a caller would have to be.
 *
 * Every overlap is forced: one transaction is held open on a gate, and the gate is released only
 * after pg_blocking_pids shows the other parked behind it.
 *
 * NOT PROVED: anything about a reset that does not take the lock, or cursor rows cleared by any route
 * other than `resetWmsDeltaCursors` (neither moves, or safely moves, the generation).
 */
import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import { config } from 'dotenv'

import type { WmsConnector, WmsConnectorId } from '../../lib/connectors/wms/types.ts'

const SKIP = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const OLD_WATERMARK = '2026-01-01T00:00:00.000Z'
const STALE_WATERMARK = '2026-01-02T00:00:00.000Z'
const NEW_WATERMARK = '2026-01-03T00:00:00.000Z'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db/index.ts')
  const sweep = await import('../../lib/domain/wms/dispatch-sweep.ts')
  const cursors = await import('../../lib/domain/wms/delta-cursor-generation.ts')
  const scopeLock = await import('../../lib/domain/wms/delta-scope-lock.ts')
  return { db, ...sweep, ...cursors, ...scopeLock }
}

after(async () => {
  if (SKIP) return
  const { db } = await load()
  await db.$disconnect()
})

type Gate = { reached: Promise<number>; release: () => void; done: Promise<unknown> }
type Tx = Parameters<Parameters<Awaited<ReturnType<typeof load>>['db']['$transaction']>[0]>[0]

/** A fresh connector with no registry definition, its production deps, and the actors that race it. */
async function fixture() {
  const m = await load()
  const { db } = m
  const connectorId = `resetfence_${randomUUID().replaceAll('-', '')}` as WmsConnectorId
  const keys = m.wmsDeltaCursorKeys(connectorId)
  const rowKeys = [...m.wmsDeltaStateRowKeys(keys)]
  const lock = m.defaultWmsDeltaScopeLock(rowKeys)
  const connector = { fetchOrderDelta: async () => [] } as unknown as WmsConnector
  const deps = m.createPrismaDispatchDeps(connectorId, connector)

  const read = async () => {
    const state = await deps.getDeltaState!()
    assert.equal(state.scope, m.WMS_DELTA_SCOPE_UNBOUND, 'fixture: this connector is on the DEFAULT lock')
    return state
  }
  /** What a sweep hands back: the scope and generation it read, with the watermark it established. */
  const save = (from: Awaited<ReturnType<typeof read>>, watermark: string) =>
    deps.saveDeltaState!({ watermark, scope: from.scope, generation: from.generation })

  const resetUnderTheDefaultLock = () => db.$transaction(async (tx) => {
    await lock(tx)
    return m.resetWmsDeltaCursors(tx, keys)
  })

  /** Open a transaction, run `body`, keep it open until released, then run `beforeCommit`. */
  function held(body: (tx: Tx) => Promise<unknown>, beforeCommit?: (tx: Tx) => Promise<unknown>): Gate {
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let arrived!: (pid: number) => void
    let failed!: (error: unknown) => void
    const reached = new Promise<number>((resolve, reject) => { arrived = resolve; failed = reject })
    const done = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      await body(tx)
      arrived(pid)
      await released
      await beforeCommit?.(tx)
    }, { timeout: 30_000 })
    done.catch(failed)
    return { reached, release, done }
  }

  /**
   * Hold `holder` open, start `waiter`, wait until the database shows it parked behind the holder,
   * then commit the holder and let the waiter finish. Returns the statement it was parked on.
   */
  async function overlap(holder: Gate, waiter: () => Promise<unknown>): Promise<string> {
    let waiting: Promise<unknown> | undefined
    try {
      const holderPid = await holder.reached
      let finished = false
      waiting = waiter().finally(() => { finished = true })
      waiting.catch(() => {})
      let seen: string | undefined
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const rows = await db.$queryRaw<Array<{ query: string }>>`
          SELECT query FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`
        // Twice running: pg_blocking_pids is live while the statement text is a snapshot, so a single
        // sample can pair a fresh wait with the statement before it.
        const query = rows[0]?.query
        if (query !== undefined && query === seen) return query.replace(/\s+/g, ' ').trim()
        seen = query
        assert.equal(finished, false, 'the second transaction finished without ever waiting for the first')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.fail('the second transaction was never seen waiting on the first')
    } finally {
      holder.release()
      await Promise.all([holder.done, waiting])
    }
  }

  const stored = async () => Object.fromEntries(
    (await db.setting.findMany({ where: { key: { in: rowKeys } } })).map((row) => [row.key, row.value]),
  )
  const rowCount = async () => Object.keys(await stored()).length
  const deleteRows = () => db.setting.deleteMany({ where: { key: { in: rowKeys } } })

  /** The reset stands: its generation is in force and no cursor, raw or decoded, survived it. */
  async function assertResetStands(label: string) {
    const rows = await stored()
    assert.equal(rows[keys.generation], '1', `${label}: the reset's generation`)
    assert.equal(rows[keys.since] ?? '', '', `${label}: no watermark was written back over the reset`)
    assert.equal((await read()).watermark, null, `${label}: the next sweep restarts from the lookback window`)
  }

  /** A connector that has swept before: all three rows committed, a watermark in force, generation 0. */
  async function sweptBefore() {
    const first = await read()
    await save(first, OLD_WATERMARK)
    const state = await read()
    assert.equal(state.watermark, OLD_WATERMARK, 'fixture: a normal save is accepted')
    assert.equal(state.generation, 0, 'fixture: no reset yet')
    return state
  }

  return {
    m, keys, lock, read, save, resetUnderTheDefaultLock, held, overlap, stored, rowCount, deleteRows,
    assertResetStands, sweptBefore,
  }
}

async function withFixture(body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try {
    await body(f)
  } finally {
    await f.deleteRows()
  }
}

test('reset fence: a reset committing between a sweep\'s read and its save refuses the save', { skip: SKIP }, () =>
  withFixture(async (f) => {
    const sweep = await f.sweptBefore()
    await f.resetUnderTheDefaultLock()
    await f.save(sweep, STALE_WATERMARK)
    await f.assertResetStands('read, reset, save')
  }))

test('reset fence: the FIRST-EVER sweep, with no rows at all beforehand, is refused after a reset', { skip: SKIP }, () =>
  withFixture(async (f) => {
    assert.equal(await f.rowCount(), 0, 'fixture: no cursor or generation row exists')
    const sweep = await f.read()
    assert.equal(sweep.generation, 0)
    await f.resetUnderTheDefaultLock()
    await f.save(sweep, STALE_WATERMARK)
    await f.assertResetStands('first ever sweep')
  }))

for (const rows of ['present', 'absent'] as const) {
  // 'absent' is the rows having been removed since the sweep read them: nothing is there to row-lock,
  // and the two sides meet on the unique index instead.
  test(`reset fence: reset first, save overlapping it (cursor and generation rows ${rows})`, { skip: SKIP }, () =>
    withFixture(async (f) => {
      const sweep = await f.sweptBefore()
      if (rows === 'absent') await f.deleteRows()
      const parkedOn = await f.overlap(
        f.held(async (tx) => {
          await f.lock(tx)
          await f.m.resetWmsDeltaCursors(tx, f.keys)
        }),
        () => f.save(sweep, STALE_WATERMARK),
      )
      assert.match(parkedOn, /INSERT INTO settings/i, 'the save waited inside its scope lock')
      await f.assertResetStands(`reset first, rows ${rows}`)
    }))

  test(`reset fence: save first, reset overlapping it (cursor and generation rows ${rows})`, { skip: SKIP }, () =>
    withFixture(async (f) => {
      const sweep = await f.sweptBefore()
      if (rows === 'absent') await f.deleteRows()
      // The save is accepted, rightly: the reset has not happened yet. What must hold is that the
      // reset, queued behind it, removes what it wrote. This order rests on the lock, not on the
      // generation comparison.
      await f.overlap(
        f.held((tx) => f.m.saveWmsDeltaCursors(tx, f.keys, {
          watermark: STALE_WATERMARK, scope: sweep.scope, generation: sweep.generation,
        }, f.lock).then((result) => assert.deepEqual(result, { written: true }))),
        f.resetUnderTheDefaultLock,
      )
      await f.assertResetStands(`save first, rows ${rows}`)
    }))
}

test('reset fence: a save that queues before the reset has written anything still sees its generation', { skip: SKIP }, () =>
  withFixture(async (f) => {
    // A different wait from the one above: the reset holds only its row locks, so the save passes its
    // INSERT and parks on FOR UPDATE. Postgres must then hand it the NEW version of the generation row.
    const sweep = await f.sweptBefore()
    const parkedOn = await f.overlap(
      f.held(f.lock, (tx) => f.m.resetWmsDeltaCursors(tx, f.keys)),
      () => f.save(sweep, STALE_WATERMARK),
    )
    assert.match(parkedOn, /FOR UPDATE/i)
    await f.assertResetStands('save queued on FOR UPDATE')
  }))

test('reset fence: a first-ever read overlapping the first-ever reset waits and reads the new generation', { skip: SKIP }, () =>
  withFixture(async (f) => {
    let state: Awaited<ReturnType<typeof f.read>> | undefined
    await f.overlap(
      f.held(async (tx) => {
        await f.lock(tx)
        await f.m.resetWmsDeltaCursors(tx, f.keys)
      }),
      async () => { state = await f.read() },
    )
    assert.equal(state?.generation, 1)
    assert.equal(state?.watermark, null)
  }))

test('reset fence: a second sweep started after the reset saves first, and the old sweep cannot replace it', { skip: SKIP }, () =>
  withFixture(async (f) => {
    const old = await f.sweptBefore()
    await f.resetUnderTheDefaultLock()
    const fresh = await f.read()
    assert.equal(fresh.generation, 1)
    await f.save(fresh, NEW_WATERMARK)
    await f.save(old, STALE_WATERMARK)
    assert.equal((await f.read()).watermark, NEW_WATERMARK, 'the newer sweep\'s watermark stands')
  }))

test('reset fence: the old sweep\'s save queued behind the newer sweep\'s uncommitted save is still refused', { skip: SKIP }, () =>
  withFixture(async (f) => {
    const old = await f.sweptBefore()
    await f.resetUnderTheDefaultLock()
    const fresh = await f.read()
    await f.overlap(
      f.held((tx) => f.m.saveWmsDeltaCursors(tx, f.keys, {
        watermark: NEW_WATERMARK, scope: fresh.scope, generation: fresh.generation,
      }, f.lock).then((result) => assert.deepEqual(result, { written: true }))),
      () => f.save(old, STALE_WATERMARK),
    )
    assert.equal((await f.read()).watermark, NEW_WATERMARK)
  }))
