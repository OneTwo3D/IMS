import assert from 'node:assert/strict'
import test from 'node:test'
import { walkWcModifiedKeyset, WC_KEYSET_OVERLAP_MS } from '@/lib/connectors/woocommerce/sync/modified-keyset-walk'

/**
 * The keyset walk over a WooCommerce product collection, against a FAKE STORE that behaves the way a live one can:
 *   (a) products are edited mid-walk (an edit re-stamps the row to "now", moving it to the end of a modified-ascending result),
 *   (b) rows sharing one modified second come back in a different order for every request,
 *   (c) the store ignores `orderby` (returns rows unordered).
 * The assertions are the two the walk exists for: no row is ever skipped, and the position it reports never passes a row it did not read.
 */

type Row = { id: number; modified: number }
const T0 = Date.parse('2026-11-01T00:00:00Z')
const HOUR = 3_600_000
const gmt = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '')
const parseGmt = (value: string) => Date.parse(`${value}Z`)

/** A well-mixed hash of (id, request): a different, effectively random tie order for every request. */
function mix(id: number, request: number): number {
  let h = Math.imul(id ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(request + 0x7f4a7c15, 0xc2b2ae35)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return (h ^ (h >>> 15)) >>> 0
}

type StoreOptions = {
  /** Called after every request with the 1-based request number; it may edit rows. */
  afterRequest?: (request: number, rows: Row[], params: Record<string, string>) => void
  /** Rows tied on `modified` are served in a different order for every request. */
  shuffleTies?: boolean
  /** Serve keyset (modified-order) reads in a scrambled order, as a plugin-like sort would: rows still all lie within 65 minutes of each other. */
  scramble?: boolean
  /** Serve in descending id order whatever `orderby` says. */
  ignoreOrder?: boolean
  /** Under `orderby=modified` these ids are never served (a store that drops a tied row the same way on EVERY request); under `orderby=id` they are. */
  dropUnderModifiedOrder?: number[]
}

function makeStore(rows: Row[], options: StoreOptions = {}) {
  let requests = 0
  const log: Array<Record<string, string>> = []
  const fetchPage = async (params: Record<string, string>) => {
    requests++
    log.push({ ...params })
    const after = params.modified_after ? parseGmt(params.modified_after) : Number.NEGATIVE_INFINITY
    const before = params.modified_before ? parseGmt(params.modified_before) : Number.POSITIVE_INFINITY
    const matching = rows.filter((row) => row.modified > after && row.modified < before)
    let ordered: Row[]
    if (options.ignoreOrder) {
      ordered = [...matching].sort((a, b) => b.id - a.id)
    } else if (options.scramble && params.orderby !== 'id') {
      ordered = [...matching].sort((a, b) => mix(a.id, 7) - mix(b.id, 7))
    } else if (params.orderby === 'id') {
      ordered = [...matching].sort((a, b) => a.id - b.id)
    } else {
      // A different tiebreak for every request: a pseudo-random key derived from (id, request number).
      const tie = (row: Row) => (options.shuffleTies ? mix(row.id, requests) : row.id)
      ordered = [...matching].sort((a, b) => a.modified - b.modified || tie(a) - tie(b))
    }
    const perPage = Number(params.per_page)
    const page = Number(params.page)
    if (params.orderby !== 'id' && options.dropUnderModifiedOrder) ordered = ordered.filter((row) => !options.dropUnderModifiedOrder!.includes(row.id))
    const served = ordered.slice((page - 1) * perPage, page * perPage).map((row) => ({ ...row }))
    options.afterRequest?.(requests, rows, params)
    return { rows: served, error: null, total: matching.length }
  }
  return { fetchPage, log, requests: () => requests }
}

async function run(rows: Row[], options: StoreOptions, extra: { startPosition?: number | null; maxPages?: number } = {}) {
  const store = makeStore(rows, options)
  const handled = new Map<number, number>()
  const walked = await walkWcModifiedKeyset<Row>({
    baseParams: { status: 'any' },
    startPosition: extra.startPosition ?? null,
    maxPages: extra.maxPages ?? 1000,
    fetchPage: store.fetchPage,
    getId: (row) => row.id,
    getModified: (row) => row.modified,
    handle: async (row) => { handled.set(row.id, row.modified) },
  })
  return { walked, handled, store }
}

const distinctRows = (count: number): Row[] => Array.from({ length: count }, (_, i) => ({ id: i + 1, modified: T0 + (i + 1) * 120_000 }))

test('every request is page 1 of a modified_after position, oldest first, GMT without a zone suffix', async () => {
  const { store, walked } = await run(distinctRows(250), {})
  assert.equal(walked.endedOnEmptyPage, true)
  const firstKeyset = store.log.filter((params) => params.modified_before === undefined)
  assert.ok(firstKeyset.every((params) => params.page === '1' || params.modified_after !== undefined))
  for (const params of store.log) {
    assert.equal(params.orderby, 'modified')
    assert.equal(params.order, 'asc')
    assert.equal(params.dates_are_gmt, 'true')
    for (const key of ['modified_after', 'modified_before']) if (params[key]) assert.doesNotMatch(params[key], /Z$|\+/)
  }
})

test('(a) edits mid-walk: a row already read is re-stamped to now between requests and nothing is skipped', async () => {
  const rows = distinctRows(450)
  const now = T0 + 1000 * HOUR
  let editClock = now
  const edited: number[] = []
  const store = { afterRequest: (request: number, all: Row[]) => {
    // After every request, edit a row that was already served (ids low = read early) and one not yet reached (ids high).
    const early = all.find((row) => row.id === request)
    const late = all.find((row) => row.id === 440 - request)
    if (early && early.modified < now) { early.modified = (editClock += 1000); edited.push(early.id) }
    if (late && late.modified < now) { late.modified = (editClock += 1000); edited.push(late.id) }
  } }
  const { walked, handled } = await run(rows, store)
  assert.equal(walked.endedOnEmptyPage, true)
  assert.ok(edited.length >= 6, 'the store really was edited during the walk')
  for (const row of rows) assert.ok(handled.has(row.id), `product ${row.id} was never read`)
  assert.equal(walked.ordered, true)
})

test('(a) edits mid-walk, stopped by a page ceiling: the position never passes a row that was not read', async () => {
  for (const maxPages of [2, 3, 4, 5]) {
    const rows = distinctRows(900)
    const now = T0 + 2000 * HOUR
    let clock = now
    const { walked, handled } = await run(rows, {
      afterRequest: (request, all) => {
        const early = all.find((row) => row.id === request * 3)
        if (early && early.modified < now) early.modified = (clock += 1000)
      },
    }, { maxPages })
    assert.equal(walked.endedOnEmptyPage, false)
    assert.notEqual(walked.position, null)
    for (const row of rows) {
      // A row the walk did not read must lie strictly AFTER the proven position (an edited row now lies far later).
      if (!handled.has(row.id)) assert.ok(row.modified > walked.position!, `ceiling ${maxPages}: unread product ${row.id} is at or before the position`)
    }
  }
})

test('(b) equal-second ties served in a different order per request: a block wider than a page is read in full', async () => {
  for (const total of [150, 230, 305]) {
    const rows: Row[] = [
      ...distinctRows(40),
      ...Array.from({ length: total }, (_, i) => ({ id: 1000 + i, modified: T0 + 50 * HOUR })),
      ...Array.from({ length: 40 }, (_, i) => ({ id: 5000 + i, modified: T0 + 50 * HOUR + (i + 1) * 120_000 })),
    ]
    const { walked, handled } = await run(rows, { shuffleTies: true })
    assert.equal(walked.endedOnEmptyPage, true, `${total} tied: the walk must end on an empty page: ${walked.error}`)
    for (const row of rows) assert.ok(handled.has(row.id), `${total} tied: product ${row.id} was skipped`)
  }
})

test('(b) a tie block straddling the end of a ceiling-stopped walk: the position is behind it', async () => {
  const rows: Row[] = [
    ...distinctRows(20),
    ...Array.from({ length: 260 }, (_, i) => ({ id: 1000 + i, modified: T0 + 50 * HOUR })),
  ]
  const { walked, handled } = await run(rows, { shuffleTies: true }, { maxPages: 3 })
  assert.equal(walked.endedOnEmptyPage, false)
  for (const row of rows) {
    if (!handled.has(row.id)) assert.ok(walked.position === null || row.modified > walked.position, `unread product ${row.id} is at or before the position`)
  }
})

test('(c) a store that ignores orderby: the walk reports it unordered and offers NO position', async () => {
  const rows = distinctRows(350)
  const { walked } = await run(rows, { ignoreOrder: true })
  assert.equal(walked.ordered, false, 'rows arrived out of modified order')
  assert.equal(walked.position, null, 'so no boundary is proven')
})

test('(c) a store that ignores orderby and is stopped by the ceiling: never a position past unread rows', async () => {
  const rows = distinctRows(2000)
  const { walked, handled } = await run(rows, { ignoreOrder: true }, { maxPages: 4 })
  assert.equal(walked.position, null)
  assert.ok(handled.size < rows.length)
})

test('a page in which NO row has a readable modified time stops the walk without an error, flagged for the plain-walk fallback', async () => {
  const walked = await walkWcModifiedKeyset<{ id: number; modified: number | null }>({
    baseParams: {}, startPosition: null, maxPages: 10,
    fetchPage: async () => ({ rows: [{ id: 1, modified: null }], error: null }),
    getId: (row) => row.id, getModified: (row) => row.modified, handle: async () => {},
  })
  assert.equal(walked.error, null)
  assert.equal(walked.unplaceablePage, true)
})

test('a fetch error stops the walk and is returned, with no position claimed beyond what was read', async () => {
  let calls = 0
  const walked = await walkWcModifiedKeyset<Row>({
    baseParams: {}, startPosition: null, maxPages: 10,
    fetchPage: async () => (++calls === 1 ? { rows: distinctRows(100), error: null } : { rows: null, error: 'WC API error: 503' }),
    getId: (row) => row.id, getModified: (row) => row.modified, handle: async () => {},
  })
  assert.equal(walked.error, 'WC API error: 503')
  assert.equal(walked.endedOnEmptyPage, false)
})

test('the overlap is 65 minutes and a clean walk from a stored position starts there', async () => {
  assert.equal(WC_KEYSET_OVERLAP_MS, 65 * 60 * 1000)
  const { store } = await run(distinctRows(5), {}, { startPosition: T0 })
  assert.equal(store.log[0].modified_after, gmt(T0))
  assert.equal(store.log[0].page, '1')
})

test('a tied row the store drops the same way on EVERY request under modified order is still read, through the id-ordered window', async () => {
  const rows: Row[] = [
    ...distinctRows(10),
    ...Array.from({ length: 230 }, (_, i) => ({ id: 1000 + i, modified: T0 + 50 * HOUR })),
  ]
  const { walked, handled, store } = await run(rows, { dropUnderModifiedOrder: [1007, 1150] })
  assert.equal(walked.error, null)
  assert.equal(walked.endedOnEmptyPage, true)
  assert.ok(handled.has(1007) && handled.has(1150), 'dropped under modified order, read under id order')
  assert.ok(store.log.some((params) => params.orderby === 'id' && params.modified_before !== undefined), 'window reads sort by the unique id')
  assert.ok(store.log.filter((params) => params.modified_before === undefined).every((params) => params.orderby === 'modified'))
  for (const row of rows) assert.ok(handled.has(row.id), `product ${row.id} was skipped`)
})

test('the same drop with NO count from the store (x-wp-total absent) is still read: the id window does not depend on it', async () => {
  const rows: Row[] = Array.from({ length: 230 }, (_, i) => ({ id: 1000 + i, modified: T0 + 50 * HOUR }))
  const store = makeStore(rows, { dropUnderModifiedOrder: [1100] })
  const handled = new Set<number>()
  const walked = await walkWcModifiedKeyset<Row>({
    baseParams: {}, startPosition: null, maxPages: 1000,
    fetchPage: async (params) => { const { total: _total, ...rest } = await store.fetchPage(params); return rest },
    getId: (row) => row.id, getModified: (row) => row.modified, handle: async (row) => { handled.add(row.id) },
  })
  assert.equal(walked.endedOnEmptyPage, true)
  assert.equal(handled.size, 230)
})

test('rows with no readable modified time are imported, kept out of the ordering evidence, and reported', async () => {
  const rows: Row[] = [...distinctRows(30), { id: 900, modified: Number.NaN }, { id: 901, modified: Number.NaN }]
  const store = makeStore(rows.map((r) => ({ ...r })), {})
  const handled = new Set<number>()
  const walked = await walkWcModifiedKeyset<Row>({
    baseParams: {}, startPosition: null, maxPages: 100,
    fetchPage: async (params) => { const served = await store.fetchPage(params); return { ...served, rows: [...served.rows, ...(params.page === '1' ? [{ id: 900, modified: Number.NaN }] : [])] } },
    getId: (row) => row.id, getModified: (row) => (Number.isNaN(row.modified) ? null : row.modified), handle: async (row) => { handled.add(row.id) },
  })
  assert.equal(walked.error, null)
  assert.equal(walked.ordered, true, 'an unreadable date is not evidence of a broken sort')
  assert.deepEqual(walked.unplaceable, [900])
  assert.ok(handled.has(900))
  assert.equal(walked.endedOnEmptyPage, true)
})

test('a burst far larger than one run can read is paged through in small id windows and completes ACROSS runs', async () => {
  // 3000 products inside ten minutes, 40 requests per run. Each run resumes from the position the previous one proved.
  const rows: Row[] = Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, modified: T0 + 10 * HOUR + (i % 600) * 1000 }))
  const handled = new Set<number>()
  let startPosition: number | null = T0
  let runs = 0
  let done = false
  while (!done && runs < 60) {
    runs++
    const store = makeStore(rows, {})
    const walked: Awaited<ReturnType<typeof walkWcModifiedKeyset<Row>>> = await walkWcModifiedKeyset<Row>({
      baseParams: {}, startPosition, maxPages: 40, fetchPage: store.fetchPage,
      getId: (row) => row.id, getModified: (row) => row.modified, handle: async (row) => { handled.add(row.id) },
    })
    assert.equal(walked.error, null)
    if (walked.endedOnEmptyPage) { done = true; break }
    assert.notEqual(walked.position, null, `run ${runs}: a ceiling stop must offer a proven position`)
    assert.ok(walked.position! > (startPosition ?? 0), `run ${runs}: and it must be progress`)
    // Everything at or before the proven position was read by now.
    for (const row of rows) if (row.modified <= walked.position!) assert.ok(handled.has(row.id), `run ${runs}: product ${row.id} is behind the position but unread`)
    startPosition = walked.position
  }
  assert.ok(done, 'the burst completed')
  assert.ok(runs > 1, 'it really needed more than one run')
  assert.equal(handled.size, 3000)
})

test('rows served in id order inside a window are not mistaken for an unordered store', async () => {
  const rows: Row[] = Array.from({ length: 260 }, (_, i) => ({ id: 1000 + i, modified: T0 + 50 * HOUR + (i % 3) * 1000 }))
  const { walked } = await run(rows, {})
  assert.equal(walked.ordered, true)
})

test('a partial-advance cursor is never later than the clamp (read start less the overlap)', async () => {
  const { wcPartialAdvanceCursor } = await import('@/lib/connectors/woocommerce/sync/read-cursor')
  const now = Date.parse('2026-11-05T12:00:00Z')
  assert.equal(wcPartialAdvanceCursor(now + HOUR, '2026-11-01T00:00:00.000Z', now - 120_000), new Date(now - 120_000).toISOString(), 'a future window end is clamped')
  assert.equal(wcPartialAdvanceCursor(now - HOUR, '2026-11-01T00:00:00.000Z', now - 120_000), new Date(now - HOUR).toISOString(), 'an earlier position is untouched')
  assert.equal(wcPartialAdvanceCursor(now + HOUR, new Date(now - 60_000).toISOString(), now - 120_000), null, 'a clamp that makes no progress advances nothing')
})

test('a store serving an order that is NOT GMT order (plugin-like sort) with a full page: nothing is skipped', async () => {
  // 180 products inside 30 minutes, served in a scrambled order, so the 100 rows of page 1 are an arbitrary subset, not the oldest.
  const rows: Row[] = Array.from({ length: 180 }, (_, i) => ({ id: i + 1, modified: T0 + 10 * HOUR + i * 10_000 }))
  const { walked, handled } = await run(rows, { scramble: true }, { startPosition: T0 })
  assert.equal(walked.error, null)
  assert.equal(walked.endedOnEmptyPage, true)
  for (const row of rows) assert.ok(handled.has(row.id), `product ${row.id} was skipped by a window that trusted the served order`)
})

test('empty time before a window is skipped only when a count probe PROVES it empty', async () => {
  const rows: Row[] = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, modified: T0 + 500 * HOUR }))
  const { walked, store, handled } = await run(rows, {}, { startPosition: T0 })
  assert.equal(walked.endedOnEmptyPage, true)
  const probes = store.log.filter((params) => params.per_page === '1')
  assert.ok(probes.length >= 1 && probes.every((params) => params.modified_before !== undefined), 'bounded probes were used')
  assert.ok(store.requests() < 20, `crawling empty time would cost hundreds of requests, this took ${store.requests()}`)
  for (const row of rows) assert.ok(handled.has(row.id), `product ${row.id} was skipped`)
})

test('REQUEST COUNT: 5000 products, a 3000-product same-second burst and a dense tail, stay near development and far from the ceiling', async () => {
  // Development's offset walk reads 5000 rows in 51 requests (50 pages + the empty one).
  const burstAt = T0 + 300 * HOUR
  const rows: Row[] = [
    ...Array.from({ length: 500 }, (_, i) => ({ id: i + 1, modified: T0 + 100 * HOUR + i * 600_000 })),
    ...Array.from({ length: 3000 }, (_, i) => ({ id: 1000 + i, modified: burstAt })),
    ...Array.from({ length: 1500 }, (_, i) => ({ id: 5000 + i, modified: burstAt + 1000 + i * 3600 })),
  ]
  const { walked, handled, store } = await run(rows, {}, { startPosition: T0 })
  const used = store.requests()
  assert.equal(walked.error, null)
  assert.equal(walked.endedOnEmptyPage, true, 'it finished inside the ceiling in one run')
  assert.equal(handled.size, 5000)
  assert.ok(used <= 51 * 3, `${used} requests (development: 51)`)
  assert.ok(used < 1000 / 4, 'nowhere near the page ceiling')
})

/** A 150-product window tied on one second, read by id over two pages; `disturb` changes the store once, right after the FIRST id page of the window. */
async function disturbedWindow(disturb: (rows: Row[]) => void) {
  const rows: Row[] = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, modified: T0 + 50 * HOUR }))
  let fired = false
  const { walked, handled } = await run(rows, {
    afterRequest: (_request, all, params) => {
      if (!fired && params.orderby === 'id' && params.page === '1' && params.per_page === '100') { fired = true; disturb(all) }
    },
  })
  assert.ok(fired, 'the store was disturbed mid-window')
  return { walked, handled, rows }
}

test('a product TRASHED after page 1 of a multi-page window shifts the offsets: every product still in the store is handled', async () => {
  const { walked, handled, rows } = await disturbedWindow((all) => { all.splice(all.findIndex((row) => row.id === 5), 1) })
  assert.equal(walked.error, null)
  assert.equal(walked.endedOnEmptyPage, true)
  for (const row of rows.filter((r) => r.id !== 5)) assert.ok(handled.has(row.id), `product ${row.id} was skipped`)
  assert.equal(new Set(handled.keys()).size >= 149, true)
})

test('a product EDITED OUT of a multi-page window after page 1 shifts the offsets: every other product is handled', async () => {
  const { walked, handled, rows } = await disturbedWindow((all) => { all.find((row) => row.id === 5)!.modified = T0 + 9000 * HOUR })
  assert.equal(walked.error, null)
  assert.equal(walked.endedOnEmptyPage, true)
  for (const row of rows) assert.ok(handled.has(row.id), `product ${row.id} was skipped`)
})
