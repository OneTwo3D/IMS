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
  afterRequest?: (request: number, rows: Row[]) => void
  /** Rows tied on `modified` are served in a different order for every request. */
  shuffleTies?: boolean
  /** Serve in descending id order whatever `orderby` says. */
  ignoreOrder?: boolean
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
    } else {
      // A different tiebreak for every request: a pseudo-random key derived from (id, request number).
      const tie = (row: Row) => (options.shuffleTies ? mix(row.id, requests) : row.id)
      ordered = [...matching].sort((a, b) => a.modified - b.modified || tie(a) - tie(b))
    }
    const perPage = Number(params.per_page)
    const page = Number(params.page)
    const served = ordered.slice((page - 1) * perPage, page * perPage).map((row) => ({ ...row }))
    options.afterRequest?.(requests, rows)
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

test('a row with no modified time cannot be placed: the walk errors rather than guessing', async () => {
  const walked = await walkWcModifiedKeyset<{ id: number; modified: number | null }>({
    baseParams: {}, startPosition: null, maxPages: 10,
    fetchPage: async () => ({ rows: [{ id: 1, modified: null }], error: null }),
    getId: (row) => row.id, getModified: (row) => row.modified, handle: async () => {},
  })
  assert.match(String(walked.error), /no modified time/)
  assert.equal(walked.position, null)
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

test('a window the store counts more rows in than the passes could read is an ERROR, never a silent skip', async () => {
  const rows: Row[] = Array.from({ length: 150 }, (_, i) => ({ id: 1 + i, modified: T0 + 5 * HOUR }))
  const walked = await walkWcModifiedKeyset<Row>({
    baseParams: {}, startPosition: null, maxPages: 1000,
    // The store counts 150 rows but never serves id 7 (a store that cannot page its ties).
    fetchPage: async (params) => {
      const after = params.modified_after ? parseGmt(params.modified_after) : Number.NEGATIVE_INFINITY
      const before = params.modified_before ? parseGmt(params.modified_before) : Number.POSITIVE_INFINITY
      const matching = rows.filter((row) => row.modified > after && row.modified < before)
      const served = matching.filter((row) => row.id !== 7).slice((Number(params.page) - 1) * 100, Number(params.page) * 100)
      return { rows: served, error: null, total: matching.length }
    },
    getId: (row) => row.id, getModified: (row) => row.modified, handle: async () => {},
  })
  assert.match(String(walked.error), /exhaustively/)
  assert.equal(walked.endedOnEmptyPage, false)
})
