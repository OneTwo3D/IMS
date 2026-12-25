import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { serveWcOrders, type StoreOrder } from '../helpers/wc-order-store'

/**
 * A RECONCILE CLOSES A WIDENED POLL SELECTION BY BACK-READING THE NEWLY SELECTED STATUSES (real database).
 *
 * Once a status is added to the poll selection the poll's stored fingerprint no longer covers it, and the reconcile used to skip its carry on
 * every clean run. In webhook-primary mode no poll runs, so the poll cursor stayed old and the first poll after webhooks stopped could need more
 * pages than the walk ceiling. The reconcile now reads ONLY the newly selected statuses (GET) from the poll cursor, to a proven empty page, and
 * then carries with the widened fingerprint. A window wider than the ceiling is worked through a ceiling at a time.
 *
 * GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error(
    'REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in '
    + 'tests/db/wc-reconcile-widened-backread.test.ts would have been skipped. Fix the invocation (npm run test:db).',
  )
}

const CEILING = 3
let storeOrders: StoreOrder[] = []
const orderReads: Array<{ status: string; page: string; after: string | undefined }> = []
const nonGetCalls: string[] = []
const imported: number[] = []
let failImportId: number | null = null
let throwImportId: number | null = null

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      if (path !== '/orders') return { data: [], totalPages: 1, totalItems: 0 }
      const wanted = String(params.status ?? '').split(',')
      // The cancellation backstop reads cancelled/trash; it is not what is under test.
      if (wanted.length === 1 && (wanted[0] === 'cancelled' || wanted[0] === 'trash')) return { data: [], totalPages: 1, totalItems: 0 }
      orderReads.push({ status: params.status ?? '', page: params.page ?? '1', after: params.modified_after })
      const rows = serveWcOrders(storeOrders.filter((order) => wanted.includes(String(order.status))), params)
      return { data: rows, totalPages: 1, totalItems: rows.length, error: null }
    },
    wcPut: async (path: string) => { nonGetCalls.push(`PUT ${path}`); return { data: null } },
    wcPost: async (path: string) => { nonGetCalls.push(`POST ${path}`); return { data: null } },
    wcDelete: async (path: string) => { nonGetCalls.push(`DELETE ${path}`); return { data: null } },
    MAX_WC_PAGE_WALK_PAGES: CEILING,
    describeWcPageWalkCeilingStall: (collection: string, cursorKey: string) => `The WooCommerce ${collection} walk stalled at its page ceiling (${cursorKey}).`,
    describeUnendedWcPageWalk: (collection: string, pagesRead: number) => `The WooCommerce ${collection} walk did not reach an empty page within ${pagesRead} page(s).`,
  },
})

// The per-order import is stubbed at the boundary the sweep calls it through, so the page walk and the commit are what is under test.
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', {
  namedExports: {
    getWithdrawalStatuses: async () => ({ submitted: 'pending-wdraw', approved: 'withdrawn' }),
    importWcOrderGuarded: async (order: { id: number }) => {
      imported.push(order.id)
      if (throwImportId === order.id) throw new Error('boom (test)')
      if (failImportId === order.id) return { outcome: 'imported', result: { success: false, error: 'import failed (test)' }, compensationFailed: false, suppressionHandled: false }
      return { outcome: 'skipped-withdrawal' }
    },
  },
})

// The poll's resolved list always carries the withdrawal statuses.
const NARROW = JSON.stringify(['pending-wdraw', 'processing', 'withdrawn'])
const WIDE = JSON.stringify(['on-hold', 'pending-wdraw', 'processing', 'withdrawn'])
const POLL = 'last_wc_order_sync_at'
const RECON = 'last_wc_order_reconcile_at'
const KEYS = [
  POLL, `${POLL}_statuses`, `${POLL}_withdrawal_dropped`, `${POLL}_backread`,
  RECON, `${RECON}_statuses`, `${RECON}_withdrawal_dropped`,
  'wc_initial_import_completed', 'wc_sync_order_statuses', 'wc_order_sweep_last_success_at', 'wc_order_admission_refused_since',
]

async function getDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const db = (await import('../../lib/db')).db
  const [row] = await db.$queryRaw<Array<{ n: string }>>`SELECT current_database()::text AS n`
  const name = row!.n
  if (/^(postgres|template|pg_)|onetwo3d|onetwoinventory|prod|live/i.test(name) || !/scratch|_ci$|_test$/i.test(name)) {
    throw new Error(`refusing to run against database "${name}": it is not a scratch/CI database (name must contain "scratch" or end in _ci/_test)`)
  }
  return db
}

async function put(key: string, value: string) {
  const db = await getDb()
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}
async function get(key: string): Promise<string | null> {
  const db = await getDb()
  return (await db.setting.findUnique({ where: { key } }))?.value ?? null
}
async function reconcile() {
  orderReads.length = 0
  imported.length = 0
  const { syncNewWcOrders } = await import('../../lib/connectors/woocommerce/sync/order-import')
  return syncNewWcOrders({ mode: 'reconcile' })
}

async function withSettings(fn: () => Promise<void>) {
  const db = await getDb()
  const saved = await db.setting.findMany({ where: { key: { in: KEYS } }, select: { key: true, value: true } })
  // The sweep ignores its cursor on an install with no order at all (a fresh install imports everything), so the scenario needs one row.
  const hadOrder = await db.salesOrder.findFirst({ select: { id: true } })
  const created = hadOrder ? null : await db.salesOrder.create({ data: { subtotalForeign: 0, totalForeign: 0, subtotalBase: 0, totalBase: 0 }, select: { id: true } })
  await db.setting.deleteMany({ where: { key: { in: KEYS } } })
  nonGetCalls.length = 0
  failImportId = null
  throwImportId = null
  try {
    await fn()
  } finally {
    await db.setting.deleteMany({ where: { key: { in: KEYS } } })
    for (const row of saved) await db.setting.create({ data: row })
    if (created) await db.salesOrder.delete({ where: { id: created.id } })
  }
}

const iso = (ms: number) => new Date(ms).toISOString()
function onHold(id: number, modifiedMs: number): StoreOrder {
  return { id, number: String(id), status: 'on-hold', line_items: [], date_modified_gmt: iso(modifiedMs).replace(/\.\d{3}Z$/, '') }
}

async function seed(pollCursorMs: number) {
  await put('wc_initial_import_completed', 'true')
  // The poll earned its cursor under ["processing"]; the operator has since added on-hold. The reconcile's own cursor is recent.
  await put('wc_sync_order_statuses', JSON.stringify(['processing', 'on-hold']))
  await put(POLL, iso(pollCursorMs))
  await put(`${POLL}_statuses`, NARROW)
  await put(RECON, iso(Date.now() - 60 * 60 * 1000))
  await put(`${RECON}_statuses`, JSON.stringify(['completed', 'on-hold', 'pending-wdraw', 'processing', 'withdrawn']))
}

test('widened selection: a reconcile back-reads the new status past the ceiling, resumes, then carries with the widened fingerprint', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 30 * 24 * 60 * 60 * 1000
    // 500 on-hold orders one minute apart: far more than CEILING pages of 100 can cover in one run.
    storeOrders = Array.from({ length: 500 }, (_, i) => onHold(1000 + i, pollCursorMs + (i + 1) * 60 * 1000))
    await seed(pollCursorMs)
    const pollCursorBefore = await get(POLL)

    let runs = 0
    let carried = false
    while (runs < 40 && !carried) {
      runs++
      const result = await reconcile()
      assert.deepEqual(result.errors, [], `run ${runs} is clean`)
      carried = (await get(`${POLL}_statuses`)) === WIDE
      if (!carried) {
        assert.equal(await get(POLL), pollCursorBefore, 'the poll cursor does not move before the back-read is proven complete')
        assert.equal(await get(`${POLL}_statuses`), NARROW, 'and neither does its fingerprint')
        assert.ok(await get(`${POLL}_backread`), 'the back-read progress is saved so the next run resumes')
        assert.ok(orderReads.length <= CEILING * 2 + 2, 'each run stays within a ceiling of reads per walk')
      }
    }
    assert.ok(runs > 2, `the window needed several reconciles (took ${runs})`)
    assert.ok(carried, 'the widened fingerprint is carried once the back-read completed')
    assert.ok(Date.parse((await get(POLL))!) > Date.parse(pollCursorBefore!), 'the poll cursor moved with it')
    assert.equal(await get(`${POLL}_backread`), null, 'the progress row is cleaned up')
    // Every on-hold order was read (and handed to the import) by some reconcile.
    assert.equal(nonGetCalls.length, 0, 'READ-ONLY against WooCommerce: no PUT/POST/DELETE')

    // Repeated reconciles after the carry: the plain carry (no back-read, no on-hold-only read) as before.
    const again = await reconcile()
    assert.deepEqual(again.errors, [])
    assert.equal(orderReads.filter((read) => read.status === 'on-hold').length, 0, 'no further back-read once the fingerprint covers the selection')
    assert.equal(await get(`${POLL}_statuses`), WIDE)
  })
})

test('widened selection with a small window: one reconcile back-reads from the poll cursor and carries in the same run', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = [onHold(2001, pollCursorMs + 60_000), onHold(2002, pollCursorMs + 120_000)]
    await seed(pollCursorMs)
    const result = await reconcile()
    assert.deepEqual(result.errors, [])
    const backread = orderReads.filter((read) => read.status === 'on-hold')
    assert.ok(backread.length > 0, 'the newly selected status alone was read')
    assert.ok(imported.includes(2001) && imported.includes(2002), 'its orders went through the import')
    assert.equal(await get(`${POLL}_statuses`), WIDE)
    assert.ok(Date.parse((await get(POLL))!) > pollCursorMs)
  })
})

test('unchanged selection: no back-read, the carry is as it was', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = []
    await put('wc_initial_import_completed', 'true')
    await put('wc_sync_order_statuses', JSON.stringify(['processing', 'on-hold']))
    await put(POLL, iso(pollCursorMs))
    await put(`${POLL}_statuses`, WIDE)
    await put(RECON, iso(Date.now() - 60 * 60 * 1000))
    await put(`${RECON}_statuses`, JSON.stringify(['completed', 'on-hold', 'pending-wdraw', 'processing', 'withdrawn']))
    const result = await reconcile()
    assert.deepEqual(result.errors, [])
    assert.equal(orderReads.length, 1, 'only the reconcile\'s own single read; no extra back-read walk')
    assert.ok(Date.parse((await get(POLL))!) > pollCursorMs, 'the poll cursor is carried')
    assert.equal(await get(`${POLL}_backread`), null)
  })
})

test('a back-read import error does NOT hold the reconcile: it still commits its own cursor and liveness; the carry waits, escalating after repeated failures', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = [onHold(3001, pollCursorMs + 60_000), onHold(3002, pollCursorMs + 120_000)]
    failImportId = 3001
    await seed(pollCursorMs)
    const seededRecon = (await get(RECON))!
    for (let run = 1; run <= 3; run++) {
      const result = await reconcile()
      assert.deepEqual(result.errors, [], `run ${run}: the reconcile is clean`)
      assert.ok(Date.parse((await get(RECON))!) > Date.parse(seededRecon), `run ${run}: its own cursor still advanced`)
      assert.ok(await get('wc_order_sweep_last_success_at'), 'and its liveness stamp was written')
      assert.equal(await get(`${POLL}_statuses`), NARROW, 'but the poll was not carried')
      assert.equal(JSON.parse((await get(`${POLL}_backread`))!).failures, run)
      assert.equal((result.warnings ?? []).length, run >= 3 ? 1 : 0, 'escalated to the run result only after repeated failures')
    }
    failImportId = null
    const ok = await reconcile()
    assert.deepEqual(ok.errors, [])
    assert.equal(await get(`${POLL}_statuses`), WIDE, 'once the order imports, the poll is carried')
    assert.equal(await get(`${POLL}_backread`), null)
  })
})

test('a stalled back-read does not repeat every run: it backs off for 20 hours, then retries and escalates after repeated stalls', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    // 400 on-hold orders in one modified second: more than the 3-page budget, and the position cannot advance.
    storeOrders = Array.from({ length: 400 }, (_, i) => onHold(4000 + i, pollCursorMs + 10 * 60 * 1000))
    await seed(pollCursorMs)
    let result = await reconcile()
    assert.deepEqual(result.errors, [])
    assert.ok(orderReads.some((read) => read.status === 'on-hold'), 'first run walked')
    assert.equal(await get(`${POLL}_statuses`), NARROW)
    assert.equal(JSON.parse((await get(`${POLL}_backread`))!).stalls, 1)
    assert.ok(Date.parse((await get(RECON))!) > Date.now() - 5 * 60 * 1000, 'the reconcile itself committed')

    result = await reconcile()
    assert.equal(orderReads.filter((read) => read.status === 'on-hold').length, 0, 'backed off: no walk the next run')
    assert.equal(JSON.parse((await get(`${POLL}_backread`))!).stalls, 1)

    for (const expectedStalls of [2, 3]) {
      const row = JSON.parse((await get(`${POLL}_backread`))!)
      await put(`${POLL}_backread`, JSON.stringify({ ...row, stalledAt: new Date(Date.now() - 21 * 60 * 60 * 1000).toISOString() }))
      result = await reconcile()
      assert.ok(orderReads.some((read) => read.status === 'on-hold'), 'the backoff elapsed: walked again')
      assert.equal(JSON.parse((await get(`${POLL}_backread`))!).stalls, expectedStalls)
      assert.equal((result.warnings ?? []).length, expectedStalls >= 3 ? 1 : 0)
    }
    assert.deepEqual(result.errors, [])
  })
})

test('a progress row earned under another poll fingerprint is discarded: the back-read restarts from the poll cursor', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = [onHold(5001, pollCursorMs + 60_000)]
    await seed(pollCursorMs)
    await put(`${POLL}_backread`, JSON.stringify({
      statuses: ['on-hold'], position: iso(Date.now() - 60 * 60 * 1000), fingerprint: JSON.stringify(['something', 'else']), pollCursor: iso(pollCursorMs), stalls: 0, failures: 0,
    }))
    const result = await reconcile()
    assert.deepEqual(result.errors, [])
    const back = orderReads.find((read) => read.status === 'on-hold')
    assert.ok(back?.after && Math.abs(Date.parse(`${back.after}Z`) - pollCursorMs) < 2000, 'the stale position was ignored')
    assert.ok(imported.includes(5001))
    assert.equal(await get(`${POLL}_statuses`), WIDE)
  })
})

test('when the reconcile\'s own walk already covers the back-read range, there is no second walk and the poll is carried', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = [onHold(6001, pollCursorMs + 60_000)]
    await seed(pollCursorMs)
    await put(RECON, iso(pollCursorMs - 60 * 60 * 1000)) // the reconcile's own read reaches back before the poll cursor
    const result = await reconcile()
    assert.deepEqual(result.errors, [])
    assert.equal(orderReads.filter((read) => read.status === 'on-hold').length, 0, 'no on-hold-only back-read')
    assert.ok(imported.includes(6001), 'the order was imported by the reconcile\'s own walk')
    assert.equal(await get(`${POLL}_statuses`), WIDE)
  })
})

test('an exception thrown inside the back-read is a back-read failure: the reconcile still commits its own cursor and liveness', { skip }, async () => {
  await withSettings(async () => {
    const pollCursorMs = Date.now() - 3 * 24 * 60 * 60 * 1000
    storeOrders = [onHold(7001, pollCursorMs + 60_000)]
    throwImportId = 7001
    await seed(pollCursorMs)
    const seededRecon = (await get(RECON))!
    const result = await reconcile()
    assert.deepEqual(result.errors, [])
    assert.ok(Date.parse((await get(RECON))!) > Date.parse(seededRecon), 'its own cursor advanced')
    assert.ok(await get('wc_order_sweep_last_success_at'))
    assert.equal(await get(`${POLL}_statuses`), NARROW, 'the poll was not carried')
    assert.equal(JSON.parse((await get(`${POLL}_backread`))!).failures, 1)
  })
})
