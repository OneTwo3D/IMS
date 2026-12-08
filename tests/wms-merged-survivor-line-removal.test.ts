import type { WmsRemovalNoteObligation } from '../lib/domain/wms/removal-note-obligation.ts'
import { recordingTaskPort } from './helpers/operator-task-port.ts'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { OUTBOUND_GRANT_ENV } from '../lib/security/outbound-write-hold-constants.ts'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '../lib/security/producer-disposition-constants.ts'
import type { WmsOrderPushPort, WmsPushLinkRef } from '../lib/domain/wms/order-push-sweep.ts'
import type { WmsOrderItemRef, WmsOrderPushInput } from '../lib/connectors/wms/types.ts'
import type tsTypes from 'typescript'
import { cronOutcome } from '../lib/ops/cron-outcomes.ts'

/**
 * AN IMS ORDER MERGED INTO A WAREHOUSE SURVIVOR IS CANCELLED: ITS LINES (AND ONLY ITS LINES) COME OUT OF THE SURVIVOR.
 *
 * The REAL sweep (runWmsOrderPushSweepCore) and the REAL Mintsoft order functions run against a STATEFUL FAKE of the warehouse: a
 * set of orders, each with lines under their own ids, that DELETE /Items/{id} really removes from, with fault injection. Nothing here
 * can reach Mintsoft (mintsoftRequest is replaced, and tests/no-outbound-network.cjs fails the file if anything tried to leave the box).
 *
 * The scene is the live one (2026-11-12): D (2537701) was merged into E (2537702). The survivor keeps E's id and both orders'
 * lines under their ORIGINAL ids, the shared SKU 243632999 staying as TWO lines:
 *   3603106 243632999 x2 (D)   3603107 923663020 x1 (D)   3603108 243632999 x1 (E)   3603109 849293203 x1 (E)
 *
 * IMS WRITES NO COMMENT TO THE WAREHOUSE (owner ruling 2026-11-15: its staff do not read them). What the removal used to say in a note is an
 * OPERATOR TASK ("raise a Mintsoft query"); these tests assert the tasks, and that `fake.comments` stays empty whatever happens.
 *
 * Named mutations (each shown red, restored from a copy, md5-verified; see the PR):
 *  m1  delete-by-sku        the connector deletes the first line carrying the SKU, not the stored id: the happy path goes red
 *  m2  skip-status-gate     the connector deletes on any survivor status: the "past the editable status" arm goes red
 *  m3  skip-precheck        the connector deletes before checking SKU/quantity/presence: the missing/mismatch arms go red
 *  m4  silent-partial       a failed delete after the first is swallowed (the notice no longer lists removed/remaining): the partial arm goes red
 *  m5  never-last-lines     the "only lines left" case deletes the lines instead of cancelling the survivor: the last-lines arm goes red
 *  m6  skip-seam            the sweep removes lines without asking the producer seam: the grant arm goes red
 *  m7  skip-reread-check    the connector trusts the delete answer and skips the re-read comparison: the unchanged-lines arm goes red
 */

const CLIENT = 89
const NOW = () => new Date('2026-11-12T12:00:00.000Z')
const BINDINGS = [{ warehouseId: 'wh-1', externalWarehouseId: '6' }]
const SURVIVOR = '2537702'
const ABSORBED = '2537701'

// ---- the fake warehouse --------------------------------------------------------------------------------------------------------------
type FakeLine = { ID: number; SKU: string; Quantity: number }
type FakeOrder = { status: number; number: string; items: FakeLine[]; merged: boolean }
const fake = {
  orders: new Map<string, FakeOrder>(),
  requests: [] as Array<{ method: string; path: string }>,
  comments: [] as Array<{ id: string; comment: string }>,
  commentAnswer: null as { status: number; error: string; redirectsFollowed: number | null } | null,
  failDeleteOf: new Set<number>(),
  deleteKeepsLine: new Set<number>(),
  itemsReadFailsAfterDeletes: null as number | null,
  deletes: 0,
  /** After the Nth delete, the quantity of this line changes behind IMS's back. */
  tamperAfterDelete: null as { afterDeletes: number; itemId: number; quantity: number } | null,
  /** The order detail read answers a server error. */
  detailFails: false,
  /** After the Nth read of the survivor's lines, another order's line appears on it. */
  addLineAfterItemRead: null as number | null,
  itemReads: 0,
  /** The create lands, and a merge (or an extra unflagged line) happens before the read-back. */
  putMerges: false,
  putExtraLine: false,
  /** Flagged merged but the lines still match what was sent. */
  putFlagOnly: false,
  /** The order detail carries no OrderNumber at all. */
  omitNumber: false,
  /** The order detail is flagged merged from this many detail reads on (a merge done in the warehouse mid-amendment). */
  mergeFromDetailRead: null as number | null,
  /** The order detail answers 404 from this many detail reads on (the order vanished). */
  vanishFromDetailRead: null as number | null,
  detailReads: 0,
  /** The first header POST is refused for its courier (the legacy fallback would follow); optionally the order is merged right after it. */
  rejectFirstHeaderPost: false,
  mergeAfterFirstHeaderPost: false,
  headerPosts: 0,
}
function resetFake() {
  fake.orders = new Map()
  fake.requests = []
  fake.comments = []
  fake.commentAnswer = null
  fake.failDeleteOf = new Set()
  fake.deleteKeepsLine = new Set()
  fake.itemsReadFailsAfterDeletes = null
  fake.deletes = 0
  fake.tamperAfterDelete = null
  fake.detailFails = false
  fake.addLineAfterItemRead = null
  fake.itemReads = 0
  fake.putMerges = false
  fake.putExtraLine = false
  fake.putFlagOnly = false
  fake.omitNumber = false
  fake.mergeFromDetailRead = null
  fake.vanishFromDetailRead = null
  fake.detailReads = 0
  fake.rejectFirstHeaderPost = false
  fake.mergeAfterFirstHeaderPost = false
  fake.headerPosts = 0
}
const D_LINES: FakeLine[] = [{ ID: 3603106, SKU: '243632999', Quantity: 2 }, { ID: 3603107, SKU: '923663020', Quantity: 1 }]
const E_LINES: FakeLine[] = [{ ID: 3603108, SKU: '243632999', Quantity: 1 }, { ID: 3603109, SKU: '849293203', Quantity: 1 }]
function seedMerged(status = 9, lines: FakeLine[] = [...E_LINES, ...D_LINES]) {
  resetFake()
  fake.orders.set(SURVIVOR, { status, number: 'IMSTEST-E+IMSTEST-D', items: lines.map((l) => ({ ...l })), merged: true })
}
const storedD: WmsOrderItemRef[] = D_LINES.map((l) => ({ externalItemId: String(l.ID), sku: l.SKU, quantity: l.Quantity }))
const survivorItems = () => fake.orders.get(SURVIVOR)!.items.map((l) => ({ ...l }))
const writeRequests = () => fake.requests.filter((r) => r.method !== 'GET')

mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    getMintsoftSettings: async () => ({
      mintsoft_client_id: String(CLIENT),
      mintsoft_courier_service_map: '',
      mintsoft_default_courier_service_id: '',
      mintsoft_admin_order_url_template: 'https://wms.example/Order/{id}',
    }),
    MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE: 'https://wms.example/Order/{id}',
    parseMintsoftPositiveId: (value: string | null | undefined): number | null => {
      const trimmed = (value ?? '').trim()
      return /^\d+$/.test(trimmed) && Number.parseInt(trimmed, 10) > 0 ? Number.parseInt(trimmed, 10) : null
    },
  },
})

mock.module('@/lib/connectors/mintsoft/api/client', {
  namedExports: {
    mintsoftRequest: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET'
      const pathname = path.split('?')[0]
      fake.requests.push({ method, path: pathname })
      if (pathname === '/api/Order/Search') {
        const wanted = decodeURIComponent((path.split('OrderNumber=')[1] ?? '').split('&')[0])
        const rows = [...fake.orders.entries()]
          .filter(([, o]) => o.number.split('+').includes(wanted))
          .map(([id, o]) => ({ ID: Number(id), ClientId: CLIENT, OrderNumber: o.number, OrderNameValues: o.merged ? [{ Name: 'MergedOrder', Value: 'True' }] : [] }))
        return { data: rows, status: 200 }
      }
      const itemMatch = pathname.match(/^\/api\/Order\/([^/]+)\/Items(?:\/([^/]+))?$/)
      if (itemMatch) {
        const order = fake.orders.get(itemMatch[1])
        if (!order) return { data: null, error: 'Mintsoft request failed with status 404', status: 404 }
        if (method === 'POST' || method === 'PUT') return { data: { ID: 0, Success: true, Message: 'ok' }, status: 200 }
        if (method === 'DELETE') {
          const itemId = Number(itemMatch[2])
          if (fake.failDeleteOf.has(itemId)) return { data: { ID: 0, Success: false, Message: 'OrderItem could not be removed' }, status: 200 }
          const line = order.items.find((l) => l.ID === itemId)
          if (!line) return { data: { ID: 0, Success: false, Message: 'OrderItem not found' }, status: 200 }
          if (!fake.deleteKeepsLine.has(itemId)) order.items = order.items.filter((l) => l.ID !== itemId)
          fake.deletes += 1
          if (fake.tamperAfterDelete && fake.deletes === fake.tamperAfterDelete.afterDeletes) {
            const victim = order.items.find((l) => l.ID === fake.tamperAfterDelete!.itemId)
            if (victim) victim.Quantity = fake.tamperAfterDelete.quantity
          }
          return { data: { ID: 0, Success: true, Message: `OrderItem: ${line.SKU} removed from Order` }, status: 200 }
        }
        if (fake.itemsReadFailsAfterDeletes !== null && fake.deletes >= fake.itemsReadFailsAfterDeletes) return { data: null, error: 'Mintsoft request failed with status 500', status: 500 }
        const snapshot = order.items.map((l) => ({ ...l }))
        fake.itemReads += 1
        if (fake.addLineAfterItemRead === fake.itemReads) order.items.push({ ID: 9999, SKU: 'LATE', Quantity: 1 })
        return { data: snapshot, status: 200 }
      }
      const cancelMatch = pathname.match(/^\/api\/Order\/([^/]+)\/Cancel$/)
      if (cancelMatch) {
        const order = fake.orders.get(cancelMatch[1])
        if (!order) return { data: null, error: 'Mintsoft request failed with status 404', status: 404 }
        order.status = 3
        return { data: { ID: 0, Success: true, Message: 'Order was successfully cancelled' }, status: 200 }
      }
      const commentMatch = pathname.match(/^\/api\/Order\/([^/]+)\/Comments$/)
      if (commentMatch && method === 'POST') {
        if (fake.commentAnswer) return { data: null, error: fake.commentAnswer.error, status: fake.commentAnswer.status, redirectsFollowed: fake.commentAnswer.redirectsFollowed }
        fake.comments.push({ id: commentMatch[1], comment: String(JSON.parse(init?.body ?? '{}').Comment) })
        return { data: { Success: true }, status: 200 }
      }
      const detailMatch = pathname.match(/^\/api\/Order\/([^/]+)$/)
      if (detailMatch && method === 'POST') {
        fake.headerPosts += 1
        if (fake.rejectFirstHeaderPost && fake.headerPosts === 1) {
          if (fake.mergeAfterFirstHeaderPost) { const o = fake.orders.get(detailMatch[1]); if (o) o.merged = true }
          return { data: { ID: 0, Success: false, Message: 'Unable to Find CourierService' }, status: 200 }
        }
        return { data: { ID: 0, Success: true, Message: 'ok' }, status: 200 }
      }
      if (detailMatch && method === 'GET') {
        fake.detailReads += 1
        if (fake.vanishFromDetailRead !== null && fake.detailReads >= fake.vanishFromDetailRead) return { data: null, error: 'Mintsoft request failed with status 404', status: 404 }
        if (fake.mergeFromDetailRead !== null && fake.detailReads >= fake.mergeFromDetailRead) { const o = fake.orders.get(detailMatch[1]); if (o) o.merged = true }
        if (fake.detailFails) return { data: null, error: 'Mintsoft request failed with status 500', status: 500 }
        const order = fake.orders.get(detailMatch[1])
        if (!order) return { data: null, error: 'Mintsoft request failed with status 404', status: 404 }
        return { data: { ID: Number(detailMatch[1]), ClientId: CLIENT, ...(fake.omitNumber ? {} : { OrderNumber: order.number }), OrderStatusId: order.status, OrderNameValues: order.merged ? [{ Name: 'MergedOrder', Value: 'True' }] : [] }, status: 200 }
      }
      if (pathname === '/api/Order' && method === 'PUT') {
        const id = '999001'
        const lines = [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }]
        if (fake.putMerges) lines.push({ ID: 7101, SKU: 'OTHER-ORDER', Quantity: 2 })
        if (fake.putExtraLine) lines.push({ ID: 7102, SKU: 'EXTRA', Quantity: 1 })
        fake.orders.set(id, { status: 9, number: fake.putMerges ? 'WC-1001+WC-2002' : 'WC-1001', items: lines, merged: fake.putMerges || fake.putFlagOnly })
        return { data: [{ Success: true, OrderId: Number(id), OrderNumber: 'WC-1001' }], status: 200 }
      }
      throw new Error(`Unexpected Mintsoft request: ${method} ${path}`)
    },
  },
})

// ---- the shadow store (the producer seam asks the database) ---------------------------------------------------------------------------
const shadows: Array<{ operation: string; subjectId: string; reason: string }> = []
mock.module('@/lib/db', {
  namedExports: {
    db: {
      $queryRaw: async (query: { strings?: readonly string[]; values?: readonly unknown[] }) => {
        const text = (query.strings ?? []).join('?')
        if (!text.includes('outbound_shadow_writes')) return []
        const values = query.values ?? []
        shadows.push({ operation: String(values[1]), subjectId: String(values[3]), reason: String(values[6]) })
        return [{ id: `shadow-${shadows.length}`, inserted: true, occurrences: 1, accounting_sync_log_id: null, sync_row_exists: false }]
      },
      $executeRaw: async () => 1,
    },
  },
})

const ENV_KEYS = [PRODUCER_HOLD_ENFORCED_ENV, OUTBOUND_GRANT_ENV.mintsoft, PRODUCER_CUTOFF_ENV.mintsoft]
function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(values)) process.env[key] = value
  shadows.length = 0
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}
const OFF = {}
const HELD = { [PRODUCER_HOLD_ENFORCED_ENV]: 'mintsoft' }

// ---- the sweep's port and connector ---------------------------------------------------------------------------------------------------
type LinkWriteLog = { id: string; data: Record<string, unknown> }
function makePort(options: { cancellable: WmsPushLinkRef[]; items: WmsOrderItemRef[] | null }) {
  const writes: LinkWriteLog[] = []
  const createdWrites: Array<{ orderId: string; create: Record<string, unknown>; update: Record<string, unknown>; externalOrderId: string; items: WmsOrderItemRef[] | null }> = []
  const upserts: Array<{ create: Record<string, unknown>; update: Record<string, unknown> }> = []
  const dropped: string[][] = []
  const recordedItems: Array<{ orderId: string; externalOrderId: string; items: WmsOrderItemRef[] }> = []
  const events: Array<{ action: string; outcome: string; summary: string }> = []
  // Keyed (link, warehouse order) like the real store. `get('link-d')` / `set('link-d', ob)` address the obligation for the survivor / the one `ob` names.
  class NoteStore extends Map<string, WmsRemovalNoteObligation> {
    override get(k: string) { return super.get(k.includes('|') ? k : `${k}|${SURVIVOR}`) }
    override set(k: string, v: WmsRemovalNoteObligation) { return super.set(`${v.linkId}|${v.externalOrderId}`, v) }
  }
  const removalNotes = new NoteStore()
  const noteContext = { value: 'live' as 'live' | 'gone' | 'erased' | 'repointed', cancellable: true, external: null as string | null }
  const removalNoteLog: string[] = []
  const taskPort = recordingTaskPort()
  const link = { state: options.cancellable[0]?.state ?? 'SYNCED', externalOrderId: options.cancellable[0]?.externalOrderId ?? '' }
  const port: WmsOrderPushPort = {
    activeBindings: async () => BINDINGS,
    releasableHeldOrders: async () => [],
    createCandidates: async () => [],
    revalidatableLinks: async () => ({ links: [], total: 0 }),
    ambiguousCreateLinks: async () => ({ links: [], total: 0 }),
    recordValidationFailure: async () => true,
    claimForCreate: async () => 'CLAIMED',
    verifiableLinks: async () => [],
    updatableLinks: async () => [],
    holdableLinks: async () => [],
    cancellableLinks: async () => options.cancellable,
    upsertByOrder: async (_o, create, update) => { upserts.push({ create, update }) },
    updateLink: async (id, data) => { writes.push({ id, data }); if (typeof data.state === 'string') link.state = data.state as never; if (typeof data.externalOrderId === 'string') link.externalOrderId = data.externalOrderId },
    updateLinkIfState: async (id, fromState, data) => {
      if (link.state !== fromState) return false
      writes.push({ id, data })
      if (typeof data.state === 'string') link.state = data.state as never
      return true
    },
    clearStaleNotices: async () => 0,
    noticesAwaitingComment: async () => [],
    raiseOperatorTask: taskPort.raiseOperatorTask,
    countOpenOperatorTasks: taskPort.countOpenOperatorTasks,
    recordRemovalNote: async (_c, note) => {
      removalNoteLog.push(`record:${note.linkId}`)
      const existing = removalNotes.get(`${note.linkId}|${note.externalOrderId}`)
      if (existing) return existing
      const fresh: WmsRemovalNoteObligation = { id: `ob${removalNotes.size + 1}`, ...note, state: 'intended' }
      removalNotes.set('', fresh)
      return fresh
    },
    readRemovalNote: async (_c, linkId, ext) => removalNotes.get(`${linkId}|${ext}`) ?? null,
    updateRemovalNote: async (_c, linkId, ext, patch) => {
      const cur = removalNotes.get(`${linkId}|${ext}`)
      if (!cur) return false
      removalNoteLog.push(`update:${JSON.stringify(patch.state ?? '')}`)
      removalNotes.set('', { ...cur, ...patch })
      return true
    },
    // As the real store: a row whose operator task is already raised is not offered again.
    pendingRemovalNotes: async () => [...removalNotes.values()].filter((o) => !o.taskRaised),
    clearRemovalNote: async (_c, linkId, ext) => { removalNoteLog.push(`clear:${linkId}`); return removalNotes.delete(`${linkId}|${ext}`) },
    removalNoteContext: async (linkId) => {
      const ob = [...removalNotes.values()].find((o) => o.linkId === linkId)
      if (!ob || noteContext.value === 'gone') return null
      return { linkState: link.state, externalOrderId: noteContext.value === 'repointed' ? 'other-order' : (noteContext.external ?? SURVIVOR), orderId: ob.orderId, orderNumber: 'IMSTEST-D', erased: noteContext.value === 'erased', cancellable: noteContext.cancellable }
    },
    updateLinkIfLinked: async (id, expect, data) => {
      if (link.state !== expect.state || link.externalOrderId !== expect.externalOrderId) return false
      writes.push({ id, data })
      if (typeof data.state === 'string') link.state = data.state as never
      if (typeof data.externalOrderId === 'string') link.externalOrderId = data.externalOrderId
      return true
    },
    readOrderItems: async () => options.items ?? [],
    upsertCreatedLinkWithItems: async (orderId, create, update, externalOrderId, items) => { createdWrites.push({ orderId, create, update, externalOrderId, items }); upserts.push({ create, update }) },
    dropOrderItems: async (_linkId, ids) => { dropped.push(ids) },
    recordEvent: async (event) => { events.push({ action: String(event.action), outcome: String(event.outcome), summary: String(event.summary) }) },
  }
  return { port, writes, dropped, recordedItems, events, link, upserts, createdWrites, removalNotes, removalNoteLog, noteContext, tasks: taskPort.tasks }
}

async function sweep(port: WmsOrderPushPort, overrides: Record<string, unknown> = {}) {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
  const connector = {
    pushOrder: async () => { throw new Error('not used') },
    updateOrder: async () => ({ updated: true, status: 'NEW' }),
    cancelOrder: async (id: string, expected: { orderNumber: string | null }) => orderPush.cancelMintsoftOrder(id, { expectedOrderNumber: expected.orderNumber }),
    cancelMergedOrder: async (id: string, expected: { orderNumber: string | null }, items: WmsOrderItemRef[]) => orderPush.cancelMintsoftOrder(id, { expectedOrderNumber: expected.orderNumber, onlyLines: items }),
    // IMS writes no comment: the sweep's connector type does not even include this method, and if anything called it the test would be red.
    addOrderComment: async () => { throw new Error('IMS must never write an order comment') },
    removeOrderItems: async (id: string, expected: { orderNumber: string | null }, items: WmsOrderItemRef[]) => orderPush.removeMintsoftOrderItems(id, expected.orderNumber, items),
    findMergedSurvivor: async (number: string) => orderPush.findMintsoftMergedSurvivor(number),
    fetchOrderItemRefs: async (id: string) => orderPush.readMintsoftOrderItemRefs(id),
    verifyPushedOrder: async () => 'ours' as const,
    probeOrderPresence: async () => 'FOUND' as const,
    ...overrides,
  }
  const quiet = { warn: console.warn, error: console.error }
  console.warn = () => {}
  console.error = () => {}
  try { return await runWmsOrderPushSweepCore(connector as never, 'mintsoft', port, { now: NOW }) } finally { console.warn = quiet.warn; console.error = quiet.error }
}

/** D's link as the dispatch sweep leaves it once it has seen the merge: re-pointed at the survivor and MERGED. */
const mergedLinkRef = (): WmsPushLinkRef => ({ id: 'link-d', orderId: 'so-d', orderNumber: 'IMSTEST-D', externalOrderId: SURVIVOR, externalOrderNumber: 'IMSTEST-E+IMSTEST-D', state: 'MERGED' })
/** D's link while it still names the absorbed order (404s): the cancel pass finds the merge itself. */
const absorbedLinkRef = (): WmsPushLinkRef => ({ id: 'link-d', orderId: 'so-d', orderNumber: 'IMSTEST-D', externalOrderId: ABSORBED, externalOrderNumber: 'IMSTEST-D', state: 'SYNCED' })

/** E's link (the ABSORBING order, which keeps the survivor's id): the dispatch sweep has not yet re-pointed it, so it still reads as a plain SYNCED order. */
const absorbingLinkRef = (): WmsPushLinkRef => ({ id: 'link-e', orderId: 'so-e', orderNumber: 'IMSTEST-E', externalOrderId: SURVIVOR, externalOrderNumber: 'IMSTEST-E', state: 'SYNCED' })
const storedE: WmsOrderItemRef[] = E_LINES.map((l) => ({ externalItemId: String(l.ID), sku: l.SKU, quantity: l.Quantity }))

const deletedIds = () => fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path.split('/').pop())

// ---------------------------------------------------------------- 1. the happy path ----------------------------------------------

test('HAPPY PATH (shared SKU on two separate lines): the absorbed order is cancelled, exactly its two line ids are deleted, the survivor is NOT cancelled, the other order\'s lines are untouched, ONE operator task and NO comment, link CANCELLED', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'], 'exactly the stored line ids, in stored order; the shared-SKU line of E (3603108) is NOT deleted')
    assert.deepEqual(survivorItems(), E_LINES, 'the survivor holds exactly the other order\'s lines, each under its own id, SKU and quantity')
    assert.equal(fake.orders.get(SURVIVOR)!.status, 9, 'the survivor itself was NOT cancelled')
    assert.ok(!fake.requests.some((r) => r.path.endsWith('/Cancel') && r.path.includes(SURVIVOR)), 'no /Cancel was sent for the survivor')
    assert.equal(fake.comments.length, 0, 'IMS writes NO comment to the warehouse')
    assert.equal(h.tasks.length, 1, 'exactly one operator task')
    assert.equal(h.tasks[0].reason, 'MERGED_LINES_REMOVED')
    assert.equal(h.tasks[0].externalOrderId, SURVIVOR)
    assert.match(h.tasks[0].queryText, /IMSTEST-D/)
    assert.match(h.tasks[0].queryText, /2 x 243632999 \(line 3603106\), 1 x 923663020 \(line 3603107\)/)
    const settled = h.writes.find((w) => w.data.state === 'CANCELLED')
    assert.ok(settled, 'the IMS link is marked CANCELLED')
    assert.equal(result.cancelled, 1)
    assert.equal(result.operatorNotices, undefined, 'no operator notice')
    assert.equal(result.operatorTasksRaised, 1)
    assert.equal(result.operatorTasksOpen, 1, 'the open task is reported')
    assert.equal(cronOutcome('wms-order-push', result), 'ok', 'an open task is NOT a failure: the cron is not red')
    assert.ok(h.writes.some((w) => w.data.state === 'MERGED' && w.data.externalOrderId === SURVIVOR), 'the link was first re-pointed at the survivor')
    assert.ok(h.events.some((e) => e.action === 'order_cancel' && e.outcome === 'SUCCEEDED' && /lines removed/.test(e.summary)))
    assert.ok(!h.events.some((e) => e.action === 'order_comment'), 'and no comment is audited, because none is written')
  })
})

const bothSweeps = async (h: ReturnType<typeof makePort>, overrides: Record<string, unknown> = {}) => {
  const first = await sweep(h.port, overrides)
  h.port.cancellableLinks = async () => []
  return first
}

test('REMOVAL OBLIGATION (o3d-hqvrp.338, now a task): the ordinary path records the obligation BEFORE the first delete, marks it owed and raises the task BEFORE the link is closed, then clears the obligation', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const order: string[] = []
    const upd = h.port.updateLinkIfLinked!
    h.port.updateLinkIfLinked = async (id, expect, data) => { if (data.state === 'CANCELLED') order.push(`settle(obligation ${h.removalNotes.get('link-d')?.state}, tasks ${h.tasks.length})`); return upd(id, expect, data) }
    const recorded = h.port.recordRemovalNote!
    h.port.recordRemovalNote = async (c, n) => { order.push(`record(deletes so far: ${deletedIds().length})`); return recorded(c, n) }
    await bothSweeps(h)
    assert.deepEqual(order, ['record(deletes so far: 0)', 'settle(obligation owed, tasks 1)'])
    await sweep(h.port)
    assert.equal(fake.comments.length, 0)
    assert.equal(h.tasks.length, 1, 'exactly one task, however many sweeps')
    assert.equal(h.removalNotes.size, 0, 'the obligation is dropped once the task exists and the link is closed')
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
  })
})

test('REMOVAL NOTE: when the obligation cannot be recorded NOTHING is deleted and the link is not closed', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    h.port.recordRemovalNote = async () => { throw new Error('settings write failed') }
    await sweep(h.port)
    assert.deepEqual(deletedIds(), [], 'no remote delete without a recorded obligation')
    assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'))
  })
})

test('CRASH BETWEEN THE DELETES AND THE RECORD: the failed write after the deletes leaves the obligation intended; the next cancel pass finds the lines gone, consults it (not "lines already missing") and raises the task once', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const real = h.port.updateRemovalNote!
    let failed = false
    h.port.updateRemovalNote = async (c, l, e, patch) => { if (!failed && patch.state === 'owed') { failed = true; throw new Error('crash after the deletes') } return real(c, l, e, patch) }
    await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'], 'the lines really were deleted')
    assert.equal(h.removalNotes.get('link-d')?.state, 'intended')
    assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(h.tasks.length, 0)
    h.port.cancellableLinks = async () => [mergedLinkRef()] // the link was re-pointed at the survivor by the first sweep
    const result = await sweep(h.port)
    assert.equal(h.tasks.length, 1, 'the task is recovered')
    assert.equal(h.tasks[0].reason, 'MERGED_LINES_REMOVED')
    assert.equal(fake.comments.length, 0)
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'), 'the link is closed')
    assert.equal(result.operatorNotices, undefined, 'no "lines already missing" notice')
    assert.equal(deletedIds().length, 2, 'nothing was deleted a second time')
    assert.equal(h.removalNotes.size, 0)
  })
})

test('CRASH BETWEEN THE DELETES AND THE RECORD: with the link no longer selected, the obligation pass finds the lines absent (read-only) and raises the task (a link the cancel pass would still pick is left to it)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const real = h.port.updateRemovalNote!
    let failed = false
    h.port.updateRemovalNote = async (c, l, e, patch) => { if (!failed && patch.state === 'owed') { failed = true; throw new Error('crash') } return real(c, l, e, patch) }
    await bothSweeps(h)
    assert.equal(h.removalNotes.get('link-d')?.state, 'intended')
    h.noteContext.cancellable = false // the cancel pass no longer selects the link, so the obligation pass raises the task
    await sweep(h.port)
    assert.equal(h.tasks.length, 1)
    assert.equal(h.tasks[0].reason, 'MERGED_LINES_REMOVED')
    assert.equal(fake.comments.length, 0)
    assert.equal(h.removalNotes.size, 0)
  })
})

test('REMOVAL NOTE intended, lines STILL on the survivor and the order no longer cancellable: the removal is no longer wanted, the obligation is dropped, no task is raised and nothing is deleted', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedD })
    h.removalNotes.set('link-d', { id: 'ob1', linkId: 'link-d', orderId: 'so-d', externalOrderId: SURVIVOR, state: 'intended', items: storedD })
    h.noteContext.cancellable = true
    await sweep(h.port)
    assert.equal(h.removalNotes.size, 1, 'still cancellable: left for the normal removal path')
    h.noteContext.cancellable = false
    await sweep(h.port)
    assert.equal(h.removalNotes.size, 0, 'dropped')
    assert.equal(h.tasks.length, 0)
    assert.deepEqual(deletedIds(), [])
  })
})

// The posting machinery (the marker, `attempted`, the comment re-read, needs_check for an uncertain post) is retired: nothing is posted any more.
// What a failing or odd comment endpoint used to exercise is replaced by these: no write is ever attempted, and a task that cannot be recorded
// is retried without closing the link early.

test('NO COMMENT IS EVER WRITTEN: whatever the comment endpoint would answer, the removal raises its task, closes the link, and the endpoint is never called', async () => {
  const answers: Array<{ status: number; error: string; redirectsFollowed: number | null } | null> = [null, { status: 404, error: 'x', redirectsFollowed: 0 }, { status: 500, error: 'x', redirectsFollowed: 0 }, { status: 408, error: 'x', redirectsFollowed: null }]
  for (const answer of answers) {
    await withEnv(OFF, async () => {
      seedMerged()
      fake.commentAnswer = answer
      const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
      const result = await sweep(h.port)
      assert.equal(h.tasks.length, 1, JSON.stringify(answer))
      assert.equal(result.cancelled, 1, JSON.stringify(answer))
      assert.ok(!fake.requests.some((r) => r.path.endsWith('/Comments')), `${JSON.stringify(answer)}: no request to the comments endpoint at all`)
      assert.equal(fake.comments.length, 0)
    })
  }
})

test('THE TASK CANNOT BE RECORDED: the link is NOT closed and the obligation stays owed; the next sweep records the task and closes the link, with exactly ONE task', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const raise = h.port.raiseOperatorTask!
    let failures = 1
    h.port.raiseOperatorTask = async (task) => { if (failures > 0) { failures -= 1; throw new Error('database unavailable') } return raise(task) }
    await bothSweeps(h).catch(() => undefined)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'], 'the lines were removed')
    assert.equal(h.tasks.length, 0)
    assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'), 'the link is not closed with its task unrecorded')
    assert.equal(h.removalNotes.get('link-d')?.state, 'owed', 'the verified obligation is kept')
    h.noteContext.cancellable = false
    const again = await sweep(h.port)
    assert.equal(h.tasks.length, 1)
    assert.equal(again.operatorTasksRaised, 1)
    assert.equal(h.removalNotes.size, 0)
    await sweep(h.port)
    assert.equal(h.tasks.length, 1, 'once')
  })
})

test('A crash after the task and the close, before the obligation was cleared: the next sweep clears it and raises nothing new', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const realClear = h.port.clearRemovalNote!
    h.port.clearRemovalNote = async () => false // the delete after the close failed
    await sweep(h.port)
    assert.equal(h.tasks.length, 1)
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(h.removalNotes.size, 1)
    h.port.clearRemovalNote = realClear
    h.port.cancellableLinks = async () => []
    h.noteContext.cancellable = false
    await sweep(h.port)
    assert.equal(h.tasks.length, 1, 'the same task, not a second')
    assert.equal(h.removalNotes.size, 0)
  })
})

test('ROWS LEFT BY THE POSTING DESIGN are migrated at sweep time, idempotently: an owed or verified needs_check row becomes a MERGED_LINES_REMOVED task and is deleted; one that was never verified becomes a PARTIAL_REMOVAL_CHECK task and keeps the link open', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedD })
    h.noteContext.cancellable = false
    const legacy = (id: string, linkId: string, extra: Record<string, unknown>) => ({ id, linkId, orderId: `so-${id}`, externalOrderId: SURVIVOR, items: storedD, attempted: true, ...extra }) as unknown as WmsRemovalNoteObligation
    h.removalNotes.set('', legacy('a', 'link-owed', { state: 'owed', verified: true }))
    h.removalNotes.set('', legacy('b', 'link-checked', { state: 'needs_check', verified: true, detail: 'uncertain post' }))
    h.removalNotes.set('', legacy('c', 'link-partial', { state: 'needs_check', detail: 'partial' }))
    // each link is its own order's link in the real store; the fake's context answers for whichever link is asked
    const first = await sweep(h.port)
    assert.deepEqual(h.tasks.map((t) => t.reason).sort(), ['MERGED_LINES_REMOVED', 'MERGED_LINES_REMOVED', 'PARTIAL_REMOVAL_CHECK'].sort())
    assert.equal(h.removalNotes.size, 1, 'only the partial removal\'s row stays: it keeps its link open')
    assert.equal(h.removalNotes.get('link-partial')?.taskRaised, true)
    assert.equal(first.operatorTaskErrors, undefined)
    const second = await sweep(h.port)
    assert.equal(h.tasks.length, 3, 'idempotent: a second sweep raises nothing')
    assert.equal(second.operatorTasksRaised, undefined)
    assert.equal(fake.comments.length, 0)
  })
})

test('PARTIAL INTERRUPTED REMOVAL: a crash after deleting the first of two lines raises a PARTIAL_REMOVAL_CHECK task on the next sweep (the cron is NOT red), with no comment, no cancel notice and the link kept OPEN; the obligation pass alone does the same', async () => {
  for (const viaCancelPass of [true, false]) {
    await withEnv(OFF, async () => {
      seedMerged()
      const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
      const crashing = { removeOrderItems: async (id: string) => {
        const order = fake.orders.get(id)!
        order.items = order.items.filter((l) => l.ID !== 3603106) // the first delete lands...
        throw new Error('worker crashed') // ...and the process stops
      } }
      await sweep(h.port, crashing)
      assert.equal(h.removalNotes.get('link-d')?.state, 'intended')
      assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'))
      if (!viaCancelPass) { h.port.cancellableLinks = async () => []; h.noteContext.cancellable = false }
      const next = await sweep(h.port)
      const label = viaCancelPass ? 'cancel pass' : 'obligation pass'
      assert.equal(h.removalNotes.get('link-d')?.state, 'needs_check', label)
      assert.equal(h.removalNotes.get('link-d')?.taskRaised, true, label)
      assert.equal(h.tasks.length, 1, label)
      assert.equal(h.tasks[0].reason, 'PARTIAL_REMOVAL_CHECK', label)
      assert.equal(h.tasks[0].externalOrderId, SURVIVOR, label)
      assert.deepEqual((h.tasks[0].payload as { linkId: string; items: Array<{ externalItemId: string }> }).items.map((i) => i.externalItemId), ['3603106', '3603107'], `${label}: every recorded line is on the task`)
      assert.equal((h.tasks[0].payload as { linkId: string }).linkId, 'link-d', label)
      assert.match(h.tasks[0].queryText, /3603107/, label)
      assert.equal(cronOutcome('wms-order-push', next), 'ok', `${label}: an open task is not a failure`)
      assert.equal(next.operatorTasksRaised, 1, label)
      assert.equal(next.operatorNotices, undefined, `${label}: no generic cancel notice`)
      assert.equal(fake.comments.length, 0, `${label}: nothing written to the warehouse`)
      assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'), `${label}: the link is NOT closed (a partial removal keeps the link open)`)
      assert.ok(!h.writes.some((w) => w.data.cancelNoticeAt), `${label}: no cancel notice stamped`)
      const again = await sweep(h.port)
      assert.equal(again.operatorTasksRaised, undefined, `${label}: raised once`)
      assert.equal(h.tasks.length, 1)
      assert.ok(!h.writes.some((w) => w.data.state === 'CANCELLED'), `${label}: still not closed after the next sweep`)
      assert.deepEqual(deletedIds(), [], `${label}: the removal is not retried over the partial obligation`)
    })
  }
})

const OLD_ORDER = 'old-warehouse-order'
const staleOb = (state: 'owed' | 'needs_check' | 'intended'): WmsRemovalNoteObligation => ({ id: 'old1', linkId: 'link-d', orderId: 'so-d', externalOrderId: OLD_ORDER, state, items: storedD })

test('REPOINTED LINK after needs_check: the needs_check obligation for the OLD warehouse order gets its partial-check task and stays for the operator, and does not short-circuit; the cancel pass does the NORMAL removal on the new warehouse order and raises its task', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    h.removalNotes.set('', staleOb('needs_check'))
    await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'], 'the lines were really removed from the NEW warehouse order')
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(h.removalNotes.get(`link-d|${OLD_ORDER}`)?.state, 'needs_check', 'the old row stays, for an operator')
    assert.equal(h.removalNotes.get(`link-d|${OLD_ORDER}`)?.taskRaised, true)
    assert.equal(fake.comments.length, 0)
    assert.deepEqual(h.tasks.map((t) => `${t.reason}:${t.externalOrderId}`).sort(), [`MERGED_LINES_REMOVED:${SURVIVOR}`, `PARTIAL_REMOVAL_CHECK:${OLD_ORDER}`].sort())
  })
})

test('REPOINTED LINK, OWED obligation for the OLD warehouse order (its removal was VERIFIED there): its task is raised against THAT order, once; the current order is processed normally (this premise changed in R3: an owed obligation is not stale)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.orders.set(OLD_ORDER, { status: 9, number: 'OLD', items: [], merged: true })
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    h.removalNotes.set('', staleOb('owed'))
    await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'], 'the current order got its own normal removal')
    const toOld = h.tasks.filter((t) => t.externalOrderId === OLD_ORDER)
    assert.equal(toOld.length, 1, 'the verified removal\'s task is about its own warehouse order')
    assert.equal(toOld[0].reason, 'MERGED_LINES_REMOVED')
    assert.equal(h.tasks.filter((t) => t.externalOrderId === SURVIVOR).length, 1, 'and the current order has its own task for its own removal')
    assert.equal(fake.comments.length, 0)
    assert.equal(h.removalNotes.size, 0)
    await sweep(h.port)
    assert.equal(h.tasks.filter((t) => t.externalOrderId === OLD_ORDER).length, 1, 'never again')
  })
})

test('REPOINTED LINK, INTENDED for the old warehouse order: lines ALL STILL THERE = the removal never ran, dropped; ALL GONE = verified, promoted and ONE task for that order; SOME gone or an UNREADABLE read = a partial-check task, never dropped', async () => {
  const cases: Array<{ name: string; oldLines: FakeLine[] | null; expect: 'dropped' | 'posted' | 'needs_check' }> = [
    { name: 'all present', oldLines: [...D_LINES], expect: 'dropped' },
    { name: 'all absent', oldLines: [...E_LINES], expect: 'posted' },
    { name: 'partial', oldLines: [D_LINES[0], ...E_LINES], expect: 'needs_check' },
    { name: 'unreadable (the order cannot be read)', oldLines: null, expect: 'needs_check' },
  ]
  for (const c of cases) {
    await withEnv(OFF, async () => {
      seedMerged()
      if (c.oldLines) fake.orders.set(OLD_ORDER, { status: 9, number: 'OLD', items: c.oldLines, merged: true })
      const h = makePort({ cancellable: [], items: storedD })
      h.removalNotes.set('', staleOb('intended'))
      h.noteContext.cancellable = false
      const result = await sweep(h.port)
      const toOld = h.tasks.filter((x) => x.externalOrderId === OLD_ORDER)
      const stored = h.removalNotes.get(`link-d|${OLD_ORDER}`)
      assert.equal(fake.comments.length, 0, c.name)
      if (c.expect === 'dropped') { assert.equal(stored, undefined, c.name); assert.equal(toOld.length, 0, c.name) }
      if (c.expect === 'posted') { assert.equal(toOld.length, 1, c.name); assert.equal(toOld[0].reason, 'MERGED_LINES_REMOVED', c.name); assert.equal(stored, undefined, c.name) }
      if (c.expect === 'needs_check') { assert.equal(stored?.state, 'needs_check', c.name); assert.equal(toOld.length, 1, c.name); assert.equal(toOld[0].reason, 'PARTIAL_REMOVAL_CHECK', c.name); assert.equal(cronOutcome('wms-order-push', result), 'ok', c.name) }
      assert.deepEqual(deletedIds(), [], `${c.name}: the retry pass deletes nothing`)
    })
  }
})

test('SEQUENCE: crash after the deletes, the link is re-pointed, then the retry: the task is raised ONCE, against the ORIGINAL warehouse order', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const real = h.port.updateRemovalNote!
    let failed = false
    h.port.updateRemovalNote = async (c, l, e, patch) => { if (!failed && patch.state === 'owed') { failed = true; throw new Error('crash after the deletes') } return real(c, l, e, patch) }
    await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'])
    assert.equal(h.removalNotes.get('link-d')?.state, 'intended')
    // lease expires, dispatch re-points the link
    h.link.externalOrderId = 'new-warehouse-order'
    h.noteContext.external = 'new-warehouse-order'
    h.port.cancellableLinks = async () => []
    await sweep(h.port)
    assert.equal(h.tasks.length, 1, 'raised once')
    assert.equal(h.tasks[0].externalOrderId, SURVIVOR, 'against the original order')
    assert.equal(h.tasks[0].reason, 'MERGED_LINES_REMOVED')
    await sweep(h.port)
    assert.equal(h.tasks.length, 1)
    assert.equal(fake.comments.length, 0)
  })
})

test('R3 RACE: the link is re-pointed after the deletion is verified and before the close: the close writes nothing, and the VERIFIED owed obligation still gets its ONE task against the original warehouse order, never dropped', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const real = h.port.updateLinkIfLinked!
    h.port.updateLinkIfLinked = async (id, expect, data) => {
      if (data.state !== 'CANCELLED') return real(id, expect, data)
      // the dispatch sweep's re-point lands now
      h.link.externalOrderId = 'new-warehouse-order'
      h.noteContext.external = 'new-warehouse-order'
      return false
    }
    const first = await sweep(h.port)
    assert.equal(first.cancelled, 0, 'not closed')
    assert.deepEqual(deletedIds(), ['3603106', '3603107'])
    assert.equal(h.removalNotes.get('link-d')?.state, 'owed', 'the verified obligation is kept')
    assert.equal(h.tasks.length, 1, 'the task was recorded before the close was attempted')
    h.port.cancellableLinks = async () => []
    await sweep(h.port)
    assert.equal(h.tasks.length, 1, 'still one: the same task')
    assert.equal(h.tasks[0].externalOrderId, SURVIVOR, 'against the ORIGINAL warehouse order')
    assert.equal(h.removalNotes.size, 0)
    await sweep(h.port)
    assert.equal(h.tasks.length, 1)
    assert.equal(fake.comments.length, 0)
  })
})

test('A PARTIAL REFUSED REMOVAL records its line detail BEFORE the obligation and the line ids are forgotten: if the task cannot be recorded they stay, and the next sweep records ONE task naming removed and remaining', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const refused = { removeOrderItems: async () => ({ kind: 'REFUSED' as const, reason: 'deleting line 3603107 failed (boom)', removed: [storedD[0]], remaining: [storedD[1]] }) }
    const raise = h.port.raiseOperatorTask!
    let failing = true
    h.port.raiseOperatorTask = async (task) => { if (failing) throw new Error('database unavailable'); return raise(task) }
    await sweep(h.port, refused)
    assert.equal(h.tasks.length, 0)
    assert.equal(h.removalNotes.size, 1, 'the obligation is NOT cleared while its task is unrecorded')
    assert.deepEqual(h.dropped, [], 'and the recorded line ids are not dropped')
    failing = false
    await sweep(h.port, refused)
    assert.equal(h.tasks.length, 1, 'exactly one task')
    assert.equal(h.tasks[0].reason, 'CANCEL_NOTICE')
    assert.match(h.tasks[0].queryText, /REMOVED so far: 2 x 243632999 \(line 3603106\)/)
    assert.match(h.tasks[0].queryText, /STILL ON THE MERGED ORDER[^]*1 x 923663020 \(line 3603107\)/)
    assert.doesNotMatch(h.tasks[0].queryText, /boom/)
    assert.equal(h.removalNotes.size, 0, 'cleared only after the task is recorded')
    assert.deepEqual(h.dropped, [['3603106']])
    // the notice's own retry (same episode) adds no generic duplicate
    assert.equal(fake.comments.length, 0)
  })
})

test('A LINK THAT MOVED ON BETWEEN THE READ AND THE CLOSE: the conditional update writes nothing, so the link is not counted closed or audited', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const real = h.port.updateLinkIfLinked!
    h.port.updateLinkIfLinked = async (id, expect, data) => (data.state === 'CANCELLED' ? false : real(id, expect, data))
    const result = await sweep(h.port)
    assert.equal(result.cancelled, 0)
    assert.ok(!h.events.some((e) => e.action === 'order_cancel' && e.outcome === 'SUCCEEDED'))
    assert.equal(fake.comments.length, 0)
  })
})

test('RESET (the link and order are gone), then a sweep: the old obligation is dropped and NO task is raised', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedD })
    h.removalNotes.set('link-d', { id: 'ob1', linkId: 'link-d', orderId: 'so-d', externalOrderId: SURVIVOR, state: 'owed', items: storedD })
    h.noteContext.value = 'gone'
    await sweep(h.port)
    assert.equal(h.tasks.length, 0)
    assert.equal(h.removalNotes.size, 0, 'quarantined by deletion')
  })
})

test('an owed obligation whose link now names ANOTHER warehouse order still gets its task, about its own warehouse order; one whose order was erased is dropped, no task', async () => {
  for (const value of ['repointed', 'erased'] as const) {
    await withEnv(OFF, async () => {
      seedMerged()
      const h = makePort({ cancellable: [], items: storedD })
      h.removalNotes.set('', { id: 'ob1', linkId: 'link-d', orderId: 'so-d', externalOrderId: SURVIVOR, state: 'owed', items: storedD })
      h.noteContext.value = value
      h.noteContext.cancellable = false
      await sweep(h.port)
      assert.equal(h.tasks.length, value === 'repointed' ? 1 : 0, value)
      assert.equal(fake.comments.length, 0, value)
      assert.equal(h.removalNotes.size, 0, value)
    })
  }
})

test('the obligation holds ids, SKUs and quantities only (no personal data, no note text); and so does the task\'s payload', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const seen: string[] = []
    const rec = h.port.recordRemovalNote!
    h.port.recordRemovalNote = async (c, n) => { const ob = await rec(c, n); seen.push(JSON.stringify(ob)); return ob }
    await sweep(h.port)
    assert.deepEqual(Object.keys(JSON.parse(seen[0])).sort(), ['externalOrderId', 'id', 'items', 'linkId', 'orderId', 'state'])
    assert.doesNotMatch(seen[0], /IMSTEST|cancelled/)
    assert.deepEqual(Object.keys(h.tasks[0].payload ?? {}).sort(), ['externalOrderNumber', 'items', 'orderNumber'], 'order numbers and line ids, SKUs and quantities')
  })
})

test('the producer-side hold (no grant) stands the obligation pass down (it reads the warehouse): the obligation stays and no task is raised', async () => {
  await withEnv(HELD, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedD })
    h.removalNotes.set('link-d', { id: 'ob1', linkId: 'link-d', orderId: 'so-d', externalOrderId: SURVIVOR, state: 'owed', items: storedD })
    await sweep(h.port)
    assert.equal(h.tasks.length, 0)
    assert.equal(h.removalNotes.size, 1)
  })
})

test('HAPPY PATH from a link the dispatch sweep already re-pointed (MERGED): the same removal, no search needed', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'])
    assert.deepEqual(survivorItems(), E_LINES)
    assert.equal(fake.requests.some((r) => r.path === '/api/Order/Search'), false)
    assert.equal(result.cancelled, 1)
  })
})

test('RE-READ: every delete is followed by a read of the survivor\'s lines, and the final state is the other order\'s lines exactly (nothing else changed)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    await sweep(h.port)
    const calls = fake.requests.filter((r) => r.path.includes('/Items'))
    // read (pre-check), DELETE, read, DELETE, read
    assert.deepEqual(calls.map((r) => r.method), ['GET', 'DELETE', 'GET', 'DELETE', 'GET'])
    assert.deepEqual(survivorItems(), E_LINES)
  })
})

test('RE-READ: a line of the OTHER order that changes behind IMS\'s back after a delete stops the removal and is reported (the unchanged-lines proof)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.tamperAfterDelete = { afterDeletes: 1, itemId: 3603108, quantity: 5 }
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106'], 'the second delete was NOT sent after the proof failed')
    assert.equal(result.operatorNotices, 1)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
    const notice = String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError)
    assert.match(notice, /another line of the merged order is not what it was/)
    assert.match(notice, /REMOVED so far: 2 x 243632999 \(line 3603106\)/)
    assert.match(notice, /STILL ON THE MERGED ORDER[^]*1 x 923663020 \(line 3603107\)/)
  })
})

// ---------------------------------------------------------------- 2. fall-backs to the operator notice ----------------------------

test('PAST THE EDITABLE STATUS (picking, 4): nothing is deleted, the survivor is not cancelled, a notice names the exact SKUs, quantities and line ids', async () => {
  await withEnv(OFF, async () => {
    seedMerged(4)
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.equal(writeRequests().filter((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')).length, 0)
    assert.equal(result.operatorNotices, 1)
    assert.equal(result.cancelled, 0)
    const notice = h.writes.find((w) => typeof w.data.cancelNoticeAt !== 'undefined')!
    const text = String(notice.data.lastError)
    assert.match(text, /MERGED order that also holds other orders' goods/)
    assert.match(text, /past the point where its lines can be changed \(status 4\)/)
    assert.match(text, /2 x 243632999 \(line 3603106\), 1 x 923663020 \(line 3603107\)/)
    assert.match(text, /Nothing was removed/)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false, 'the link stays live')
    assert.deepEqual(survivorItems().length, 4)
  })
})

test('ON BACKORDER (9) and NEW (1) are both editable', async () => {
  for (const status of [1, 9]) {
    await withEnv(OFF, async () => {
      seedMerged(status)
      const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
      await sweep(h.port)
      assert.deepEqual(survivorItems(), E_LINES, `status ${status}`)
    })
  }
})

test('MISSING STORED LINE IDS (a legacy push): no write at all, a notice says the ids are not recorded', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: null })
    const result = await sweep(h.port)
    assert.equal(writeRequests().filter((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')).length, 0)
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /no record of the WMS line ids/)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
  })
})

test('SKU MISMATCH: a stored line whose SKU on the survivor differs is not deleted, and NOTHING is deleted (the check is before the first write)', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, [{ ID: 3603106, SKU: 'SOMETHING-ELSE', Quantity: 2 }, D_LINES[1], ...E_LINES])
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), [], 'not even the matching line 3603107 was deleted')
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /line 3603106 is now 2 x SOMETHING-ELSE, IMS pushed 2 x 243632999/)
  })
})

test('QUANTITY MISMATCH: a stored line whose quantity differs is not deleted, and nothing is deleted', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, [{ ID: 3603106, SKU: '243632999', Quantity: 7 }, D_LINES[1], ...E_LINES])
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    await sweep(h.port)
    assert.deepEqual(deletedIds(), [])
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /line 3603106 is now 7 x 243632999, IMS pushed 2 x 243632999/)
  })
})

test('A STORED LINE NOT ON THE SURVIVOR (an operator already took it out): a notice, nothing deleted', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, [D_LINES[1], ...E_LINES])
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    await sweep(h.port)
    assert.deepEqual(deletedIds(), [])
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /line 3603106 \(2 x 243632999\) is not on the merged order/)
  })
})

test('PARTIAL FAILURE: the first delete lands, the second fails; the notice says exactly what was removed and what remains, the removed line is forgotten, the link stays live', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.failDeleteOf.add(3603107)
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'])
    assert.equal(survivorItems().some((l) => l.ID === 3603106), false, 'the first line really went')
    assert.equal(survivorItems().some((l) => l.ID === 3603107), true)
    assert.equal(result.operatorNotices, 1)
    const text = String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError)
    assert.match(text, /REMOVED so far: 2 x 243632999 \(line 3603106\)\./)
    assert.match(text, /STILL ON THE MERGED ORDER \(take them out in the WMS before it ships\): 1 x 923663020 \(line 3603107\)\./)
    assert.deepEqual(h.dropped, [['3603106']], 'the recorded ids no longer include the line that is gone')
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
    assert.equal(result.cancelled, 0)
  })
})

test('PARTIAL FAILURE: a delete answered Success but the re-read cannot be made: the line is listed as still there until a person checks', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.itemsReadFailsAfterDeletes = 2
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106', '3603107'])
    const text = String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError)
    assert.match(text, /re-read to prove it failed/)
    assert.match(text, /REMOVED so far: 2 x 243632999 \(line 3603106\)/)
    assert.match(text, /1 x 923663020 \(line 3603107\)/)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
  })
})

test('A DELETE THE WAREHOUSE ANSWERS Success BUT DID NOT DO: the re-read catches it and stops', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.deleteKeepsLine.add(3603106)
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603106'])
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /still on the merged order/)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
  })
})

// ---------------------------------------------------------------- 3. the last lines ----------------------------------------------

test('LAST LINES: the survivor holds only this order\'s lines, so it is cancelled normally (and no line is deleted)', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, D_LINES)
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), [], 'no line deletion: the order is cancelled whole')
    assert.equal(fake.orders.get(SURVIVOR)!.status, 3, 'the survivor was cancelled')
    assert.ok(fake.requests.some((r) => r.path === `/api/Order/${SURVIVOR}/Cancel`))
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(result.cancelled, 1)
    assert.equal(result.operatorNotices, undefined)
  })
})

test('NEVER CANCELS THE SURVIVOR WHILE IT HOLDS ANOTHER ORDER\'S LINES: not on the happy path, not on any refusal', async () => {
  for (const arrange of [() => seedMerged(), () => seedMerged(4), () => { seedMerged(); fake.failDeleteOf.add(3603107) }]) {
    await withEnv(OFF, async () => {
      arrange()
      await sweep(makePort({ cancellable: [mergedLinkRef()], items: storedD }).port)
      assert.notEqual(fake.orders.get(SURVIVOR)!.status, 3)
      assert.equal(fake.requests.some((r) => r.path.endsWith('/Cancel')), false)
    })
  }
})

// ---------------------------------------------------------------- 4. the grant and the shadow ----------------------------------------

test('WRITE GRANT OFF (the producer-side hold enforced, no grant): nothing is sent, not even a read of the survivor; the link and the stored ids are untouched; one shadow is recorded', async () => {
  await withEnv(HELD, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.deepEqual(fake.requests, [], 'no request of any kind reached the warehouse')
    assert.deepEqual(h.writes, [], 'no link write, no notice')
    assert.deepEqual(h.dropped, [])
    assert.equal(result.shadowed, 1)
    assert.equal(result.cancelled, 0)
    assert.deepEqual(shadows.map((s) => [s.operation, s.subjectId, s.reason]), [['order.cancel', 'so-d', 'no_grant']])
    assert.equal(survivorItems().length, 4)
  })
})

test('CONTROL: the same scene with the hold off removes the lines (so the grant arm above is red for the right reason)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    await sweep(h.port)
    assert.equal(survivorItems().length, 2)
  })
})

// ---------------------------------------------------------------- 5. what is never changed ----------------------------------------

test('A HOLD of a merged order still only raises the notice: IMS deletes lines for a cancel / full refund and for nothing else', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedD })
    h.port.holdableLinks = async () => [mergedLinkRef()]
    h.link.state = 'MERGED'
    h.link.externalOrderId = SURVIVOR
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), [])
    assert.equal(result.operatorNotices, 1)
    assert.equal(survivorItems().length, 4)
  })
})

test('A port with no line-id support (an older double) keeps the operator notice exactly as before', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    delete h.port.readOrderItems
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), [])
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /Take this order's items out of it in the WMS before it ships/)
  })
})

// ---------------------------------------------------------------- 6. recording the ids at push time ------------------------------

const INPUT: WmsOrderPushInput = {
  orderNumber: 'WC-1001', externalReference: 'REF-1001', externalWarehouseId: '3', currency: 'GBP', email: 'a@example.com', phone: null,
  vatNumber: null, comments: null, courierService: 'DPD', totalVat: 0, shippingExVat: 0, shippingVat: 0, discountExVat: 0, discountVat: 0,
  lines: [{ sku: 'SKU-1', quantity: 1, unitPriceExVat: 10, unitPriceVat: 2, description: 'W' }, { sku: 'SKU-1', quantity: 3, unitPriceExVat: 9, unitPriceVat: 2, description: 'W' }],
  shippingAddress: { firstName: 'A', lastName: 'B', company: '', address1: '1 St', address2: '', town: 'T', county: '', postCode: 'PC1', country: 'GB' },
}

test('PUSH: the create is followed by a read-back and the result carries each line under the warehouse\'s own id (a shared SKU stays two lines)', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const pushed = await pushMintsoftOrder(INPUT)
    assert.deepEqual(pushed.items, [
      { externalItemId: '7001', sku: 'SKU-1', quantity: 1 },
      { externalItemId: '7002', sku: 'SKU-1', quantity: 3 },
    ])
    assert.equal(pushed.externalOrderId, '999001')
    assert.equal(fake.requests.filter((r) => r.method === 'PUT').length, 1, 'still ONE create')
  })
})

test('PUSH: a read-back that fails never fails the push (the order exists; a retry would duplicate it) and the result simply carries no ids', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.itemsReadFailsAfterDeletes = 0
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const quiet = console.warn
    console.warn = () => {}
    const pushed = await pushMintsoftOrder(INPUT).finally(() => { console.warn = quiet })
    assert.equal(pushed.externalOrderId, '999001')
    assert.equal(pushed.items, undefined)
  })
})

test('SWEEP: the create link and the ids the connector read back are written in ONE transactional call; a failed read-back passes null (the link is then written with the mark set)', async () => {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  for (const readBack of [true, false]) {
    await withEnv(OFF, async () => {
      const h = makePort({ cancellable: [], items: null })
      h.port.createCandidates = async () => [{
        id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'j@example.com',
        customerVatNumber: null, shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
        subtotalForeign: 10, shippingForeign: 0, taxForeign: 0, taxRatePercent: null, pricesIncludeVat: false, discountAmount: 0, totalForeign: 10,
        shipFromWarehouseId: 'wh-1', pushAttempts: 0, lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }],
      } as never]
      const items = [{ externalItemId: '55', sku: 'A', quantity: 1 }]
      const connector = {
        pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', ...(readBack ? { items } : {}) }),
        verifyPushedOrder: async () => 'ours' as const,
        probeOrderPresence: async () => 'FOUND' as const,
      }
      const quiet = console.error
      console.error = () => {}
      const result = await runWmsOrderPushSweepCore(connector as never, 'mintsoft', h.port, { now: NOW }).finally(() => { console.error = quiet })
      assert.equal(result.created, 1)
      assert.equal(result.failed, 0)
      assert.equal(h.createdWrites.length, 1, 'ONE call writes the link and the ids')
      assert.equal(h.createdWrites[0].externalOrderId, 'wms-1')
      assert.deepEqual(h.createdWrites[0].items, readBack ? items : null)
      assert.equal(h.createdWrites[0].update.state, 'SYNCED')
    })
  }
})

// ---------------------------------------------------------------- 7. the ABSORBING order, link still plain SYNCED ---------------

test('ABSORBING ORDER cancelled while its link is still SYNCED and the survivor holds both orders\' lines: the link is re-pointed MERGED, ONLY this order\'s lines are removed, the survivor is NOT cancelled', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbingLinkRef()], items: storedE })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), ['3603108', '3603109'])
    assert.deepEqual(survivorItems(), D_LINES, 'the other order\'s lines are untouched')
    assert.equal(fake.orders.get(SURVIVOR)!.status, 9)
    assert.equal(fake.requests.some((r) => r.path.endsWith('/Cancel')), false, 'no /Cancel of the survivor')
    assert.ok(h.writes.some((w) => w.data.state === 'MERGED'), 'the link was marked MERGED first')
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(result.cancelled, 1)
    assert.equal(fake.comments.length, 0)
    assert.equal(h.tasks.length, 1)
  })
})

test('ABSORBING ORDER, only its own lines remain on the survivor: the survivor is cancelled normally', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, E_LINES)
    const h = makePort({ cancellable: [absorbingLinkRef()], items: storedE })
    const result = await sweep(h.port)
    assert.deepEqual(deletedIds(), [])
    assert.equal(fake.orders.get(SURVIVOR)!.status, 3)
    assert.ok(h.writes.some((w) => w.data.state === 'CANCELLED'))
    assert.equal(result.cancelled, 1)
  })
})

test('ABSORBING ORDER, stored ids missing: nothing cancelled, nothing deleted, a notice', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbingLinkRef()], items: null })
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
  })
})

test('ABSORBING ORDER, the order read fails: nothing is sent, the link stays SYNCED and retryable (no notice stamped)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.detailFails = true
    const h = makePort({ cancellable: [absorbingLinkRef()], items: storedE })
    const result = await sweep(h.port)
    assert.equal(writeRequests().length, 0)
    assert.equal(result.failed, 1)
    assert.equal(h.link.state, 'SYNCED')
    assert.equal(h.writes.some((w) => w.data.state !== undefined || w.data.cancelNoticeAt !== undefined), false)
    assert.ok(h.writes.some((w) => typeof w.data.lastError === 'string'), 'the error is recorded; the next sweep tries again')
  })
})

test('ABSORBING ORDER held in IMS: the survivor is not cancelled either; the link is marked MERGED and a notice is raised', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [], items: storedE })
    h.port.holdableLinks = async () => [absorbingLinkRef()]
    h.link.state = 'SYNCED'
    h.link.externalOrderId = SURVIVOR
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(fake.orders.get(SURVIVOR)!.status, 9)
    assert.equal(result.operatorNotices, 1)
    assert.ok(h.writes.some((w) => w.data.state === 'MERGED'))
  })
})

// ---------------------------------------------------------------- 8. review round 1 -----------------------------------------------

test('SNAPSHOT: a merge between the create and the read-back stores NO line ids, and a later cancel raises the notice', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.putMerges = true
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const quiet = console.warn
    console.warn = () => {}
    const pushed = await pushMintsoftOrder(INPUT).finally(() => { console.warn = quiet })
    assert.equal(pushed.items, undefined, 'both orders\' lines are on the order: nothing is attributed to this one')
    const h = makePort({ cancellable: [{ ...absorbingLinkRef(), externalOrderId: pushed.externalOrderId }], items: pushed.items ?? null })
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
  })
})

test('SNAPSHOT: an order flagged as merged records nothing even when its lines happen to match what IMS sent', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.putFlagOnly = true
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const quiet = console.warn
    console.warn = () => {}
    const pushed = await pushMintsoftOrder(INPUT).finally(() => { console.warn = quiet })
    assert.equal(pushed.items, undefined)
  })
})

test('SNAPSHOT: lines that are not exactly what IMS sent (an extra line, though unflagged) are not recorded', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.putExtraLine = true
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const quiet = console.warn
    console.warn = () => {}
    const pushed = await pushMintsoftOrder(INPUT).finally(() => { console.warn = quiet })
    assert.equal(pushed.items, undefined)
  })
})

test('LINE ADDED between the only-lines check and the cancel: nothing is cancelled and a notice is raised', async () => {
  await withEnv(OFF, async () => {
    seedMerged(9, D_LINES)
    fake.addLineAfterItemRead = 1
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.equal(fake.orders.get(SURVIVOR)!.status, 9, 'the survivor was NOT cancelled')
    assert.equal(fake.requests.some((r) => r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /another line appeared/)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
  })
})


// ---------------------------------------------------------------- 9. review round 2 -----------------------------------------------

const updatableLink = () => ({
  id: 'link-d', externalOrderId: ABSORBED,
  order: {
    id: 'so-d', orderNumber: 'IMSTEST-D', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'j@example.com',
    customerVatNumber: null, shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
    subtotalForeign: 10, shippingForeign: 0, taxForeign: 0, taxRatePercent: null, pricesIncludeVat: false, discountAmount: 0, totalForeign: 10,
    shipFromWarehouseId: 'wh-1', lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }],
  },
})

/** A port whose recorded line ids live in a small in-memory store, so the amend pass and the later cancel see the same snapshot. */
function snapshotPort(initial: WmsOrderItemRef[], initialUnsafe = false) {
  const store = { items: [...initial], unsafe: initialUnsafe, marks: [] as boolean[], tokens: [] as string[] }
  const h = makePort({ cancellable: [], items: null })
  h.port.updatableLinks = async () => [updatableLink()] as never
  // Like the real port: a link whose ids are marked untrustworthy has no usable record.
  h.port.readOrderItems = async () => (store.unsafe ? [] : [...store.items])
  h.port.replaceOrderItems = async (_orderId, _ext, items, token) => { store.tokens.push(`replace:${token}`); store.items = [...items]; store.unsafe = false }
  h.port.setLineIdsUnsafe = async (_id, unsafe, token) => { const was = store.unsafe; store.marks.push(unsafe); store.unsafe = unsafe; store.tokens.push(token ?? 'new'); return { token: 'tok-1', wasUnsafe: unsafe ? was : false } }
  h.port.releaseAmendLease = async (_id, token) => { store.tokens.push(`release:${token}`) }
  return { h, store }
}

test('AMENDMENT whose read-back FAILS (no lines returned): the old snapshot is DELETED; merged and cancelled afterwards, nothing is deleted and a notice is raised', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    await sweep(h.port) // the amend pass: updateOrder is accepted but returns no lines
    assert.deepEqual(store.items, [], 'the stale snapshot is gone')
    // the order is then merged away and cancelled
    h.port.updatableLinks = async () => []
    h.port.cancellableLinks = async () => [mergedLinkRef()]
    h.link.state = 'MERGED'
    h.link.externalOrderId = SURVIVOR
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
    assert.equal(survivorItems().length, 4)
  })
})

test('AMENDMENT that is accepted but whose line changes did not finish (partial): the snapshot is DELETED', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    const { WmsOrderUpdatePartialError } = await import('../lib/connectors/wms/courier-form.ts')
    await sweep(h.port, { updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', {}) } })
    assert.deepEqual(store.items, [])
  })
})

test('AMENDMENT whose replacement snapshot cannot be WRITTEN: the old one is cleared instead of kept', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    let calls = 0
    h.port.replaceOrderItems = async (_o, _e, items) => { calls += 1; if (calls === 1) throw new Error('database unavailable'); store.items = [...items] }
    await sweep(h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: [{ externalItemId: '1', sku: 'A', quantity: 1 }] }) })
    assert.deepEqual(store.items, [])
  })
})

test('AMENDMENT with a verified re-read REPLACES the snapshot (control)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    const fresh = [{ externalItemId: '55', sku: 'A', quantity: 1 }]
    await sweep(h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: fresh }) })
    assert.deepEqual(store.items, fresh)
  })
})

// ---------------------------------------------------------------- 10. review round 3 -----------------------------------------------

test('CRASH BOUNDARY: the snapshot is replaced BEFORE the link advances; a crash on the link write leaves the amendment due and the snapshot already current', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    const order: string[] = []
    const replace = h.port.replaceOrderItems!
    h.port.replaceOrderItems = async (o, e, items, token) => { order.push('snapshot'); await replace(o, e, items, token) }
    h.port.updateLink = async (_id, data) => { order.push('link'); if ('pushedAt' in data) throw new Error('crash') }
    const fresh = [{ externalItemId: '55', sku: 'A', quantity: 1 }]
    await sweep(h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: fresh }) })
    assert.equal(order[0], 'snapshot', 'the snapshot write is first')
    assert.deepEqual(store.items, fresh, 'the crash on the link write did not leave the old snapshot behind')
  })
})

test('CRASH BOUNDARY: when even the deletion of a stale snapshot cannot be written, the link is NOT advanced (the amendment stays due)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h } = snapshotPort(storedD)
    h.port.replaceOrderItems = async () => { throw new Error('database unavailable') }
    await sweep(h.port)
    assert.equal(h.writes.some((w) => 'pushedAt' in w.data), false)
  })
})

test('LAST-LINES CANCEL with the merge flag MISSING on the fresh read and a line added after ONLY_LINES_LEFT: nothing is cancelled, a notice is raised', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set(SURVIVOR, { status: 9, number: 'IMSTEST-E+IMSTEST-D', items: D_LINES.map((l) => ({ ...l })), merged: false })
    fake.addLineAfterItemRead = 1
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.equal(fake.orders.get(SURVIVOR)!.status, 9)
    assert.equal(fake.requests.some((r) => r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
  })
})

test('LAST-LINES CANCEL, unflagged, the re-read FAILS: nothing is sent to /Cancel and the cancel stays retryable', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set(SURVIVOR, { status: 9, number: 'IMSTEST-E+IMSTEST-D', items: D_LINES.map((l) => ({ ...l })), merged: false })
    fake.itemsReadFailsAfterDeletes = 0
    const h = makePort({ cancellable: [mergedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.path.endsWith('/Cancel')), false)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
    assert.ok((result.failed ?? 0) + (result.operatorNotices ?? 0) >= 1)
  })
})

// ---------------------------------------------------------------- 11. review round 4 -----------------------------------------------

async function amendAbsorbing(merged: boolean) {
  seedMerged()
  fake.orders.get(SURVIVOR)!.merged = merged
  // flagged case: the number still equals the pushed one, so ONLY the flag can refuse it
  if (merged) fake.orders.get(SURVIVOR)!.number = 'IMSTEST-D'
  const { h } = snapshotPort(storedE)
  h.link.state = 'SYNCED'
  h.link.externalOrderId = SURVIVOR
  h.port.updatableLinks = async () => [{ ...updatableLink(), externalOrderId: SURVIVOR }] as never
  const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
  const result = await sweep(h.port, { updateOrder: async (id: string, input: never) => orderPush.updateMintsoftOrder(id, input) })
  return { h, result }
}

test('ABSORBING ORDER changed in IMS while its link is still SYNCED (survivor flagged merged): NO item DELETE/POST/PUT, no order update, the link is marked MERGED and left for a person', async () => {
  await withEnv(OFF, async () => {
    const { h, result } = await amendAbsorbing(true)
    assert.deepEqual(writeRequests(), [], 'nothing was written to the warehouse')
    assert.equal(survivorItems().length, 4, 'both orders\' lines are untouched')
    assert.equal(result.updated, 0)
    const moved = h.writes.find((w) => w.data.state === 'MERGED')
    assert.ok(moved, 'the link was handed to merge handling')
    assert.match(String(moved!.data.lastError), /NOT sent to the WMS/)
    assert.equal(h.writes.some((w) => 'pushedAt' in w.data), false)
  })
})

test('UNFLAGGED NUMBER MISMATCH (a "+" number, flag absent): NO order or item write, the link STAYS SYNCED, the durable notice is set ONCE across two sweeps, and the amendment stays due', async () => {
  await withEnv(OFF, async () => {
    const { h } = await amendAbsorbing(false)
    assert.deepEqual(writeRequests(), [], 'no order or item write')
    assert.equal(survivorItems().length, 4)
    assert.equal(h.writes.some((w) => w.data.state !== undefined), false, 'the link was NOT moved to MERGED')
    const notices = () => h.writes.filter((w) => w.data.amendNoticeAt instanceof Date)
    assert.equal(notices().length, 1)
    assert.match(String(notices()[0].data.lastError), /no longer matches IMS \(now IMSTEST-E\+IMSTEST-D\).*NOT sent/)
    assert.equal(h.writes.some((w) => 'pushedAt' in w.data), false, 'the amendment stays due')
    // A second sweep sees the notice already set and writes it no more.
    const noticeAt = notices()[0].data.amendNoticeAt as Date
    h.port.updatableLinks = async () => [{ ...updatableLink(), externalOrderId: SURVIVOR, amendNoticeAt: noticeAt }] as never
    const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
    await sweep(h.port, { updateOrder: async (id: string, input: never) => orderPush.updateMintsoftOrder(id, input) })
    assert.equal(notices().length, 1, 'set once, not every sweep')
    assert.deepEqual(writeRequests(), [])
  })
})

test('A LATER SUCCESSFUL AMENDMENT clears the mismatch notice', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set(SURVIVOR, { status: 9, number: 'IMSTEST-D', items: [...D_LINES], merged: false })
    const { h } = snapshotPort(storedD)
    h.port.updatableLinks = async () => [{ ...updatableLink(), externalOrderId: SURVIVOR, amendNoticeAt: new Date() }] as never
    await sweep(h.port, { updateOrder: async () => ({ updated: true, status: 'NEW' }) })
    assert.ok(h.writes.some((w) => w.data.amendNoticeAt === null && 'pushedAt' in w.data))
  })
})

// ---------------------------------------------------------------- 12. review round 5 -----------------------------------------------

test('FAILED CLEANUP: an accepted amendment whose snapshot replacement AND deletion both fail leaves the ids MARKED untrustworthy; the merged cancel then removes nothing, cancels nothing and raises a notice', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    h.port.replaceOrderItems = async () => { throw new Error('database unavailable') }
    await sweep(h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: [{ externalItemId: '55', sku: 'A', quantity: 1 }] }) })
    assert.equal(store.unsafe, true, 'the mark set before the amendment is still set')
    h.port.updatableLinks = async () => []
    h.port.cancellableLinks = async () => [mergedLinkRef()]
    h.link.state = 'MERGED'
    h.link.externalOrderId = SURVIVOR
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
    assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
    assert.equal(survivorItems().length, 4)
  })
})

test('PARTIAL AMENDMENT whose cleanup also fails: the ids stay marked untrustworthy (the mark was written before anything was sent)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    h.port.replaceOrderItems = async () => { throw new Error('database unavailable') }
    const { WmsOrderUpdatePartialError } = await import('../lib/connectors/wms/courier-form.ts')
    await sweep(h.port, { updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', {}) } })
    assert.equal(store.unsafe, true)
    assert.deepEqual(store.marks, [true])
  })
})

test('THE MARK IS WRITTEN BEFORE ANYTHING IS SENT and NOTHING is sent when it cannot be written', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h } = snapshotPort(storedD)
    h.port.setLineIdsUnsafe = async () => { throw new Error('database unavailable') }
    let sent = 0
    await sweep(h.port, { updateOrder: async () => { sent += 1; return { updated: true, status: 'NEW' } } })
    assert.equal(sent, 0)
  })
})

test('AN AMENDMENT THAT CHANGED NOTHING (not NEW) un-marks the ids; a verified replacement clears the mark too', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const a = snapshotPort(storedD)
    await sweep(a.h.port, { updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
    assert.deepEqual(a.store.marks, [true, false])
    assert.equal(a.store.unsafe, false)
    const b = snapshotPort(storedD)
    await sweep(b.h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: [{ externalItemId: '1', sku: 'A', quantity: 1 }] }) })
    assert.equal(b.store.unsafe, false)
  })
})

test('REFUSED AMENDMENT of a merged order writes the durable amendment notice (amendNoticeAt) on the link', async () => {
  await withEnv(OFF, async () => {
    const { h } = await amendAbsorbing(true)
    const moved = h.writes.find((w) => w.data.state === 'MERGED')
    assert.ok(moved!.data.amendNoticeAt instanceof Date)
  })
})

// ---------------------------------------------------------------- 13. review round 6 -----------------------------------------------

test('GENERATION TOKEN: the amendment passes the token its own mark returned to the snapshot replacement and to the un-mark', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const a = snapshotPort(storedD)
    await sweep(a.h.port, { updateOrder: async () => ({ updated: true, status: 'NEW', items: [{ externalItemId: '1', sku: 'A', quantity: 1 }] }) })
    assert.ok(a.store.tokens.includes('replace:tok-1'), 'replace carried the owner token')
    const b = snapshotPort(storedD)
    await sweep(b.h.port, { updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
    assert.ok(b.store.tokens.includes('tok-1'), 'the un-mark carried the owner token')
  })
})

// ---------------------------------------------------------------- 14. review round 7 -----------------------------------------------

test('LEASE: when another sweep holds the link\'s amendment lease, the link is skipped: no remote amendment, no link write, no notice', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h } = snapshotPort(storedD)
    h.port.setLineIdsUnsafe = async () => null
    let sent = 0
    const result = await sweep(h.port, { updateOrder: async () => { sent += 1; return { updated: true, status: 'NEW' } } })
    assert.equal(sent, 0)
    assert.deepEqual(h.writes, [])
    assert.equal(result.failed, 0)
  })
})

test('LEASE: a failed amendment releases the lease but leaves the ids untrusted (the mark stays)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD)
    const released: string[] = []
    h.port.releaseAmendLease = async (_id, token) => { released.push(token) }
    await sweep(h.port, { updateOrder: async () => { throw new Error('mintsoft down') } })
    assert.deepEqual(released, ['tok-1'])
    assert.equal(store.unsafe, true)
  })
})

// ---------------------------------------------------------------- 15. review round 8 -----------------------------------------------

for (const [label, answer] of [['NOT_NEW', { updated: false, status: 'NOT_NEW' }], ['MERGED_SURVIVOR', { updated: false, status: 'MERGED_SURVIVOR' }]] as const) {
  test(`INTERRUPTED AMENDMENT (a line was added, no snapshot replace, the mark left set): a retry that answers ${label} and writes nothing does NOT clear the mark; the merged cancel removes nothing and raises a notice`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      const { h, store } = snapshotPort(storedD, true)
      await sweep(h.port, { updateOrder: async () => answer })
      assert.equal(store.unsafe, true, 'the pre-existing mark is still set')
      assert.deepEqual(store.marks, [true], 'it was never cleared by the no-op')
      assert.ok(store.tokens.includes('release:tok-1'), 'the lease is released')
      assert.deepEqual(await h.port.readOrderItems!('link-d'), [], 'no trusted ids')
      h.port.updatableLinks = async () => []
      h.port.cancellableLinks = async () => [mergedLinkRef()]
      h.link.state = 'MERGED'
      h.link.externalOrderId = SURVIVOR
      const result = await sweep(h.port)
      assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
      assert.equal(result.operatorNotices, 1)
      assert.equal(h.writes.some((w) => w.data.state === 'CANCELLED'), false)
      assert.equal(survivorItems().length, 4)
    })
  })
}

test('CONTROL: a no-op retry that itself set the mark (nothing was set before) still clears it', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, store } = snapshotPort(storedD, false)
    await sweep(h.port, { updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
    assert.deepEqual(store.marks, [true, false])
    assert.equal(store.unsafe, false)
  })
})

// ---------------------------------------------------------------- 16. review round 9 -----------------------------------------------

function claimPort(claim: Awaited<ReturnType<NonNullable<WmsOrderPushPort['claimLineIdsForRemoval']>>>) {
  const h = makePort({ cancellable: [mergedLinkRef()], items: null })
  const released: string[] = []
  h.port.claimLineIdsForRemoval = async () => claim
  h.port.releaseAmendLease = async (_id, token) => { released.push(token) }
  return { h, released }
}

test('REMOVAL LEASE: while another owner\'s lease is live the removal is skipped: nothing sent, nothing written, no notice, the link stays due', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, released } = claimPort({ kind: 'LEASED' })
    const result = await sweep(h.port)
    assert.deepEqual(fake.requests, [])
    assert.deepEqual(h.writes, [])
    assert.equal(result.operatorNotices, undefined)
    assert.deepEqual(released, [])
  })
})

test('REMOVAL LEASE: the lease is held through the removal and the settlement, then released', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, released } = claimPort({ kind: 'CLAIMED', token: 'lease-1', items: storedD })
    const order: string[] = []
    const upd = h.port.updateLinkIfLinked!
    h.port.updateLinkIfLinked = async (id, expect, data) => { if (data.state === 'CANCELLED') order.push(`settle(released so far: ${released.length})`); return upd(id, expect, data) }
    await sweep(h.port)
    assert.deepEqual(survivorItems(), E_LINES)
    assert.deepEqual(released, ['lease-1'])
    assert.deepEqual(order, ['settle(released so far: 0)'], 'the link was settled BEFORE the lease was released')
  })
})

test('REMOVAL LEASE: released even when the producer seam shadows the work (nothing sent)', async () => {
  await withEnv(HELD, async () => {
    seedMerged()
    const { h, released } = claimPort({ kind: 'CLAIMED', token: 'lease-2', items: storedD })
    await sweep(h.port)
    assert.deepEqual(fake.requests, [])
    assert.deepEqual(released, ['lease-2'])
  })
})

test('REMOVAL LEASE: UNTRUSTED ids take no lease and raise the notice', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, released } = claimPort({ kind: 'UNTRUSTED' })
    const result = await sweep(h.port)
    assert.equal(fake.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
    assert.deepEqual(released, [])
  })
})

// ---------------------------------------------------------------- 17. review round 10 -----------------------------------------------

test('CREATE: the transactional create write resets any stale lease and mark; there is no separate (tokenless) snapshot write at all', async () => {
  await withEnv(OFF, async () => {
    const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
    const h = makePort({ cancellable: [], items: null })
    h.port.createCandidates = async () => [{
      id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'j@example.com',
      customerVatNumber: null, shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
      subtotalForeign: 10, shippingForeign: 0, taxForeign: 0, taxRatePercent: null, pricesIncludeVat: false, discountAmount: 0, totalForeign: 10,
      shipFromWarehouseId: 'wh-1', pushAttempts: 0, lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }],
    } as never]
    let replaceCalls = 0
    h.port.replaceOrderItems = async () => { replaceCalls += 1 }
    const connector = { pushOrder: async () => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW', items: [{ externalItemId: '1', sku: 'A', quantity: 1 }] }), verifyPushedOrder: async () => 'ours' as const, probeOrderPresence: async () => 'FOUND' as const }
    const quiet = console.error
    console.error = () => {}
    await runWmsOrderPushSweepCore(connector as never, 'mintsoft', h.port, { now: NOW }).finally(() => { console.error = quiet })
    const reset = h.upserts[0].update
    assert.equal(reset.lineSnapshotUnsafeAt, null)
    assert.equal(reset.lineSnapshotToken, null)
    assert.equal(reset.amendLeaseOwner, null)
    assert.equal(reset.amendLeaseExpiresAt, null)
    assert.equal(replaceCalls, 0, 'no later snapshot write exists for the create')
  })
})

test('SOURCE CENSUS: replaceOrderItems has NO tokenless caller or variant (its token is required and every call passes the amendment\'s)', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/domain/wms/order-push-sweep.ts', import.meta.url), 'utf8')
  assert.match(source, /replaceOrderItems\?\(orderId: string, externalOrderId: string, items: WmsOrderItemRef\[\], token: string\): Promise<void>/, 'the port type requires the token')
  assert.match(source, /async replaceOrderItems\(orderId, externalOrderId, items, token\) \{/)
  const calls = [...source.matchAll(/port\.replaceOrderItems\?\.\(([^\n]*)/g)].map((m) => m[1])
  assert.ok(calls.length >= 3, 'the amendment paths call it')
  for (const call of calls) assert.match(call, /lineToken/, `every call passes the amendment's token: ${call}`)
})

// ---------------------------------------------------------------- 18. review round 12: the one identity gate ----------------------------

test('IDENTITY GATE (pure): OK only for a present, equal number with the same id and client and no merge flag; MERGED for the flag; MISMATCH for a different number; UNVERIFIABLE for a missing number, id or client', async () => {
  const { verifyWarehouseOrderIdentity: gate } = await import('../lib/connectors/mintsoft/api/order-push.ts')
  const want = { orderNumber: 'A-1', clientId: 89, id: '10' }
  const base = { ID: 10, ClientId: 89, OrderNumber: 'A-1' }
  assert.equal(gate(base, want), 'OK')
  assert.equal(gate({ ...base, OrderNameValues: [{ Name: 'MergedOrder', Value: 'True' }] }, want), 'MERGED')
  assert.equal(gate({ ...base, OrderNumber: null, OrderNameValues: [{ Name: 'MergedOrder', Value: 'true' }] }, want), 'MERGED', 'the flag wins even with no number')
  assert.equal(gate({ ...base, OrderNumber: 'A-1+B-2' }, want), 'MISMATCH', 'an unflagged "+" number is a mismatch, not a merge')
  assert.equal(gate({ ...base, OrderNumber: 'OTHER' }, want), 'MISMATCH')
  assert.equal(gate({ ...base, ID: 11 }, want), 'MISMATCH')
  assert.equal(gate({ ID: 10, ClientId: 89 }, want), 'UNVERIFIABLE')
  assert.equal(gate({ ...base, OrderNumber: '  ' }, want), 'UNVERIFIABLE')
  assert.equal(gate({ ClientId: 89, OrderNumber: 'A-1' }, want), 'UNVERIFIABLE')
  assert.equal(gate(base, { ...want, orderNumber: null }), 'UNVERIFIABLE', 'a caller that cannot say which number to expect cannot verify')
  assert.equal(gate(base, { ...want, clientId: 5 }), 'MISMATCH')
})

for (const [label, arrange] of [
  ['an unflagged "+" number', () => { fake.orders.get(SURVIVOR)!.merged = false; fake.orders.get(SURVIVOR)!.number = 'IMSTEST-E+IMSTEST-D' }],
  ['no OrderNumber at all', () => { fake.orders.get(SURVIVOR)!.merged = false; fake.omitNumber = true }],
] as const) {
  test(`CANCEL, ${label}: nothing is sent, the link stays SYNCED (not MERGED) and the cancel notice is raised once with operator wording`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      arrange()
      const h = makePort({ cancellable: [absorbingLinkRef()], items: storedE })
      const result = await sweep(h.port)
      assert.equal(fake.requests.some((r) => r.method !== 'GET' || r.path.endsWith('/Cancel')), false, 'no write of any kind')
      assert.equal(fake.orders.get(SURVIVOR)!.status, 9)
      assert.equal(h.writes.some((w) => w.data.state !== undefined), false, 'the link was NOT moved to MERGED')
      assert.equal(result.operatorNotices, 1)
      const notice = h.writes.find((w) => w.data.cancelNoticeAt instanceof Date)!
      assert.match(String(notice.data.lastError), /could not be verified as this order .*IMS sent nothing.*cancel it there by hand/)
    })
  })

  test(`HOLD, ${label}: the same gate: nothing is sent, the link stays SYNCED, a hold notice is raised`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      arrange()
      const h = makePort({ cancellable: [], items: storedE })
      h.port.holdableLinks = async () => [absorbingLinkRef()]
      h.link.externalOrderId = SURVIVOR
      const result = await sweep(h.port)
      assert.equal(fake.requests.some((r) => r.method !== 'GET' || r.path.endsWith('/Cancel')), false)
      assert.equal(h.writes.some((w) => w.data.state !== undefined), false)
      assert.equal(result.operatorNotices, 1)
      assert.ok(h.writes.some((w) => w.data.holdNoticeAt instanceof Date))
    })
  })

  test(`AMEND, ${label}: no order or item write, the link stays SYNCED, the durable notice is set once`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      arrange()
      const { h } = snapshotPort(storedE)
      h.link.state = 'SYNCED'
      h.link.externalOrderId = SURVIVOR
      h.port.updatableLinks = async () => [{ ...updatableLink(), externalOrderId: SURVIVOR }] as never
      const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
      await sweep(h.port, { updateOrder: async (id: string, input: never) => orderPush.updateMintsoftOrder(id, input) })
      assert.deepEqual(writeRequests(), [])
      assert.equal(survivorItems().length, 4)
      assert.equal(h.writes.some((w) => w.data.state !== undefined), false)
      assert.equal(h.writes.filter((w) => w.data.amendNoticeAt instanceof Date).length, 1)
    })
  })

  test(`REMOVAL, ${label}: the merged-order removal also refuses and deletes nothing`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      arrange()
      fake.orders.get(SURVIVOR)!.merged = false
      const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
      const result = await orderPush.removeMintsoftOrderItems(SURVIVOR, 'IMSTEST-E', storedD)
      assert.equal(result.kind, 'REFUSED')
      assert.deepEqual(deletedIds(), [])
    })
  })
}

test('CANCEL with a verified identity (an unflagged order that carries exactly the number IMS pushed) is cancelled normally', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set(SURVIVOR, { status: 9, number: 'IMSTEST-E', items: [...E_LINES], merged: false })
    const h = makePort({ cancellable: [absorbingLinkRef()], items: storedE })
    const result = await sweep(h.port)
    assert.equal(fake.orders.get(SURVIVOR)!.status, 3)
    assert.equal(result.cancelled, 1)
  })
})

test('SOURCE CENSUS (structural): EVERY write call site on an existing Mintsoft order is directly preceded by the identity gate, with no other request between them', async () => {
  const { readFileSync } = await import('node:fs')
  const ts = (await import('typescript')).default
  const source = readFileSync(new URL('../lib/connectors/mintsoft/api/order-push.ts', import.meta.url), 'utf8')
  const sf = ts.createSourceFile('order-push.ts', source, ts.ScriptTarget.Latest, true)

  const isFn = (n: tsTypes.Node): n is tsTypes.FunctionDeclaration | tsTypes.ArrowFunction | tsTypes.FunctionExpression =>
    ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)
  const nameOf = (n: tsTypes.Node): string | null => {
    if (ts.isFunctionDeclaration(n)) return n.name?.text ?? null
    const parent = n.parent
    return parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null
  }
  type Call = { name: string; pos: number; text: string }
  /** The identifier-callee calls of a function in source order, NOT descending into nested functions (a closure is its own unit). */
  const callsOf = (fn: tsTypes.Node): Call[] => {
    const out: Call[] = []
    const walk = (n: tsTypes.Node) => {
      if (isFn(n) && n !== fn) return
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) out.push({ name: n.expression.text, pos: n.getStart(sf), text: n.getText(sf) })
      ts.forEachChild(n, walk)
    }
    ts.forEachChild(fn, walk)
    return out.sort((x, y) => x.pos - y.pos)
  }
  const fns: Array<{ name: string; node: tsTypes.Node; calls: Call[] }> = []
  const collect = (n: tsTypes.Node) => {
    if (isFn(n)) { const name = nameOf(n); if (name) fns.push({ name, node: n, calls: callsOf(n) }) }
    ts.forEachChild(n, collect)
  }
  collect(sf)

  const GATES = new Set(['fetchMintsoftOrderStatusId', 'identityRefusalBeforeWrite'])
  const READS = new Set(['fetchMintsoftOrderItemsStrict'])
  const NETWORK = new Set(['mintsoftRequest', 'fetchMintsoftOrderStatusId', 'fetchMintsoftOrderItemsStrict', 'fetchMintsoftOrderItems', 'identityRefusalBeforeWrite', 'reconcileMintsoftOrderItems', 'post'])
  const isWrite = (c: Call) => c.name === 'mintsoftRequest' && (/method: '(POST|PUT|DELETE)'/.test(c.text) || /\/Cancel`/.test(c.text))
  // The create is not a write to an EXISTING order; the comment is the one documented exemption (additive note, and the merged-order
  // notices go to a survivor whose number is by definition not IMS's); the item helper is checked through its only caller below.
  const EXEMPT = new Set(['createOrder', 'addMintsoftOrderComment', 'reconcileMintsoftOrderItems'])

  const gated: string[] = []
  for (const fn of fns) {
    const network = fn.calls.filter((c) => NETWORK.has(c.name))
    for (const [i, call] of network.entries()) {
      if (!isWrite(call) || EXEMPT.has(fn.name)) continue
      gated.push(fn.name)
      // Walk back over read-only item fetches to the nearest other request: it must be the gate.
      let j = i - 1
      while (j >= 0 && READS.has(network[j].name)) j -= 1
      assert.ok(j >= 0 && GATES.has(network[j].name), `${fn.name}: the write at offset ${call.pos} is not directly preceded by the identity gate (found ${j >= 0 ? network[j].name : 'nothing'})`)
    }
  }
  assert.deepEqual([...new Set(gated)].sort(), ['cancelMintsoftOrder', 'post', 'removeMintsoftOrderItems'], 'a NEW write path to an existing order must appear here AND be gated')

  // The header POSTs are the closure `post`: updateMintsoftOrder itself sends no write, and the gate inside `post` is the identity read.
  const update = fns.find((f) => f.name === 'updateMintsoftOrder')!
  assert.equal(update.calls.some(isWrite), false, 'updateMintsoftOrder sends no write itself')
  // Every call of `post` and of the item helper in the amendment is inside a gated unit; the item helper's caller must have the gate
  // directly before it.
  const updateNetwork = update.calls.filter((c) => NETWORK.has(c.name))
  const items = updateNetwork.findIndex((c) => c.name === 'reconcileMintsoftOrderItems')
  assert.ok(items > 0 && updateNetwork[items - 1].name === 'identityRefusalBeforeWrite', 'the item reconcile is directly preceded by the identity gate')
  const callersOfItems = fns.filter((f) => f.calls.some((c) => c.name === 'reconcileMintsoftOrderItems')).map((f) => f.name)
  assert.deepEqual(callersOfItems, ['updateMintsoftOrder'])
  // The gate helper itself reads through THE identity gate.
  assert.ok(fns.find((f) => f.name === 'fetchMintsoftOrderStatusId')!.calls.some((c) => c.name === 'verifyWarehouseOrderIdentity'))
  assert.ok(fns.find((f) => f.name === 'identityRefusalBeforeWrite')!.calls.some((c) => c.name === 'fetchMintsoftOrderStatusId'))
  // The comment is the one deliberate exemption, and says why.
  assert.match(source.slice(source.indexOf('export async function addMintsoftOrderComment')), /NOT identity-gated, on purpose/)
})

// ---------------------------------------------------------------- 19. review round 14 -----------------------------------------------

test('AMEND, a merge done in the warehouse AFTER the order post: the identity is re-checked before the items are planned, so there are NO item writes and the refusal is returned', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }, { ID: 7101, SKU: 'OTHER-ORDER', Quantity: 2 }], merged: false })
    fake.mergeFromDetailRead = 3 // reads 1 (early) and 2 (just before the POST) are clean; the re-check before the items sees the flag
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', INPUT)
    assert.equal(result.updated, false)
    assert.equal(result.status, 'MERGED_SURVIVOR')
    assert.ok(fake.requests.some((r) => r.method === 'POST' && r.path === '/api/Order/4242'), 'the order post happened before the re-check')
    assert.equal(fake.requests.some((r) => r.path.includes('/Items') && r.method !== 'GET'), false, 'NO item write')
    assert.equal(fake.orders.get('4242')!.items.length, 3, 'the other order\'s line is untouched')
  })
})

test('AMEND CONTROL: with no merge the re-check passes and the item reconcile runs', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    // The duplicate rows total 3 against the 4 wanted, so they are consolidated (rows that already add up to the wanted total are left alone).
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 2 }], merged: false })
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', INPUT)
    assert.equal(result.updated, true)
    assert.ok(fake.requests.some((r) => r.path.includes('/Items') && r.method !== 'GET'), 'the duplicate lines were consolidated')
  })
})

// ---------------------------------------------------------------- 20. review round 15 -----------------------------------------------

test('AMEND, a merge done in the warehouse BETWEEN the early read and the order POST: the gating read adjacent to the POST sees it, so there is NO header write and NO item write, and the refusal is returned', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }, { ID: 7101, SKU: 'OTHER-ORDER', Quantity: 2 }], merged: false })
    fake.mergeFromDetailRead = 2 // the early read is clean; the read adjacent to the POST sees the flag
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', INPUT)
    assert.equal(result.updated, false)
    assert.equal(result.status, 'MERGED_SURVIVOR')
    assert.deepEqual(writeRequests(), [], 'no header write and no item write of any kind')
    assert.equal(fake.orders.get('4242')!.items.length, 3)
  })
})

test('AMEND: the gating read is the one adjacent to the POST (no request between the read and the POST)', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }], merged: false })
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    await updateMintsoftOrder('4242', INPUT)
    const seq = fake.requests.map((r) => `${r.method} ${r.path}`)
    const post = seq.indexOf('POST /api/Order/4242')
    assert.ok(post > 0)
    assert.equal(seq[post - 1], 'GET /api/Order/4242', 'the request immediately before the header POST is the identity read')
  })
})

// ---------------------------------------------------------------- 21. review round 16 -----------------------------------------------

test('AMEND, the courier is rejected and the order is MERGED before the fallback: the fallback header POST is NOT sent (each POST has its own identity read) and the refusal is returned', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }, { ID: 7101, SKU: 'OTHER-ORDER', Quantity: 2 }], merged: false })
    fake.rejectFirstHeaderPost = true
    fake.mergeAfterFirstHeaderPost = true
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', { ...INPUT, courierServiceLegacy: '1:DPD Next Day' })
    assert.equal(result.updated, false)
    assert.equal(result.status, 'MERGED_SURVIVOR')
    assert.equal(fake.headerPosts, 1, 'only the first header POST was sent; no fallback POST')
    assert.equal(fake.requests.some((r) => r.path.includes('/Items') && r.method !== 'GET'), false)
  })
})

test('AMEND CONTROL: the courier is rejected, the order is still verified, and the legacy fallback POST IS sent (a second identity read precedes it)', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }], merged: false })
    fake.rejectFirstHeaderPost = true
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', { ...INPUT, courierServiceLegacy: '1:DPD Next Day' })
    assert.equal(result.updated, true)
    assert.equal(fake.headerPosts, 2)
    const seq = fake.requests.map((r) => `${r.method} ${r.path}`)
    let posts = 0
    for (let i = 0; i < seq.length; i += 1) {
      if (seq[i] === 'POST /api/Order/4242') { posts += 1; assert.equal(seq[i - 1], 'GET /api/Order/4242', `header POST #${posts} is directly preceded by an identity read`) }
    }
    assert.equal(posts, 2)
  })
})

// ---------------------------------------------------------------- 22. review round 17: lineage before re-pointing -------------------

test('LINEAGE: B\'s id 404s and the number search finds a flagged survivor "A+B+C" that merely LISTS B but holds none of B\'s recorded lines: no re-point, no removal, no cancel, a notice', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.orders.get(SURVIVOR)!.number = 'IMSTEST-A+IMSTEST-D+IMSTEST-C' // lists D (the absorbed link's number) but D's lines 3603106/7 are not on it
    fake.orders.get(SURVIVOR)!.items = [...E_LINES, { ID: 4000001, SKU: 'C-ONLY', Quantity: 5 }]
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    const result = await sweep(h.port)
    assert.equal(h.writes.some((w) => w.data.state === 'MERGED' || w.data.externalOrderId === SURVIVOR), false, 'the link was not re-pointed')
    assert.equal(fake.requests.some((r) => r.method !== 'GET' || r.path.endsWith('/Cancel')), false)
    assert.equal(result.operatorNotices, 1)
    assert.match(String(h.writes.find((w) => typeof w.data.lastError === 'string')!.data.lastError), /could not be proven/)
  })
})

test('LINEAGE: a genuine merge (every recorded id present with its SKU and quantity) is re-pointed and handled exactly as before', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const h = makePort({ cancellable: [absorbedLinkRef()], items: storedD })
    await sweep(h.port)
    assert.ok(h.writes.some((w) => w.data.state === 'MERGED' && w.data.externalOrderId === SURVIVOR))
    assert.deepEqual(survivorItems(), E_LINES)
  })
})

// ---------------------------------------------------------------- 23. mutation pass: survivors that matter -----------------------

test('MUTATION PASS: the order VANISHES between the early read and the order POST: NOT_FOUND is returned and no POST is sent', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    fake.orders.set('4242', { status: 1, number: 'WC-1001', items: [{ ID: 7001, SKU: 'SKU-1', Quantity: 1 }, { ID: 7002, SKU: 'SKU-1', Quantity: 3 }], merged: false })
    fake.vanishFromDetailRead = 2
    const { updateMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    const result = await updateMintsoftOrder('4242', INPUT)
    assert.deepEqual(result, { updated: false, status: 'NOT_FOUND' })
    assert.deepEqual(writeRequests(), [])
  })
})

test('MUTATION PASS: the create read-back with the same SKUs but a DIFFERENT QUANTITY is not recorded', async () => {
  await withEnv(OFF, async () => {
    resetFake()
    const { pushMintsoftOrder } = await import('../lib/connectors/mintsoft/api/order-push.ts')
    // The fake create holds SKU-1 x1 and SKU-1 x3; IMS sent SKU-1 x1 and SKU-1 x2.
    const quiet = console.warn
    console.warn = () => {}
    const pushed = await pushMintsoftOrder({ ...INPUT, lines: [INPUT.lines[0], { ...INPUT.lines[1], quantity: 2 }] }).finally(() => { console.warn = quiet })
    assert.equal(pushed.items, undefined)
  })
})

test('MUTATION PASS (lineage): a candidate that holds a recorded line id but with a different SKU or quantity is NOT proven', async () => {
  const { proveMergeLineage } = await import('../lib/domain/wms/merge-lineage.ts')
  const stored = [{ externalItemId: '1', sku: 'A', quantity: 2 }]
  const holds = (items: WmsOrderItemRef[]) => ({ fetchOrderItemRefs: async () => items })
  assert.equal((await proveMergeLineage(holds([{ externalItemId: '1', sku: 'A', quantity: 2 }]), 'S', stored)).proven, true)
  assert.equal((await proveMergeLineage(holds([{ externalItemId: '1', sku: 'B', quantity: 2 }]), 'S', stored)).proven, false, 'different SKU')
  assert.equal((await proveMergeLineage(holds([{ externalItemId: '1', sku: 'A', quantity: 3 }]), 'S', stored)).proven, false, 'different quantity')
  assert.equal((await proveMergeLineage(holds([]), 'S', stored)).proven, false, 'absent id')
})

test('MUTATION PASS: the mismatch notice is a compare-and-set on the link still being SYNCED: a link a cancel already moved on is not written to', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    fake.orders.get(SURVIVOR)!.merged = false
    fake.orders.get(SURVIVOR)!.number = 'IMSTEST-E+IMSTEST-D'
    const { h } = snapshotPort(storedE)
    h.link.state = 'CANCELLED' as never // the cancel pass got there first
    h.link.externalOrderId = SURVIVOR
    h.port.updatableLinks = async () => [{ ...updatableLink(), externalOrderId: SURVIVOR }] as never
    const orderPush = await import('../lib/connectors/mintsoft/api/order-push.ts')
    await sweep(h.port, { updateOrder: async (id: string, input: never) => orderPush.updateMintsoftOrder(id, input) })
    assert.equal(h.writes.some((w) => w.data.amendNoticeAt instanceof Date), false)
    assert.equal(h.link.state, 'CANCELLED')
  })
})

// ---------------------------------------------------------------- 16. no-op amendment on a create-unsafe link -----------------------------------------------

/** A port whose acquisition reports the snapshot token the link held before (null: the mark a create leaves), and records every release with its restore argument. */
function createUnsafePort(previousToken: string | null) {
  const { h, store } = snapshotPort([], true)
  const releases: Array<{ token: string; restore: string | null | undefined }> = []
  h.port.setLineIdsUnsafe = async (_id, unsafe, token) => { store.marks.push(unsafe); store.tokens.push(token ?? 'new'); return { token: 'tok-1', wasUnsafe: unsafe, previousToken } }
  h.port.releaseAmendLease = async (_id, token, restore) => { releases.push({ token, restore }) }
  return { h, store, releases }
}

for (const [label, answer] of [['NOT_NEW', { updated: false, status: 'NOT_NEW' }], ['NOT_FOUND', { updated: false, status: 'NOT_FOUND' }]] as const) {
  test(`NO-OP AMENDMENT (${label}) on a create-unsafe link: the lease is released and the snapshot token restored to the previous value (null), in the same release`, async () => {
    await withEnv(OFF, async () => {
      seedMerged()
      const { h, store, releases } = createUnsafePort(null)
      await sweep(h.port, { updateOrder: async () => answer })
      assert.deepEqual(releases, [{ token: 'tok-1', restore: null }])
      assert.equal(store.unsafe, true, 'the mark itself stays: only a verified snapshot clears it')
    })
  })
}

test('NO-OP AMENDMENT on a link whose earlier amendment was interrupted: the PREVIOUS token (not null) is restored, so the unknown outcome still counts', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, releases } = createUnsafePort('earlier-token')
    await sweep(h.port, { updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) })
    assert.deepEqual(releases, [{ token: 'tok-1', restore: 'earlier-token' }])
  })
})

test('AMENDMENT OF UNKNOWN OUTCOME (a write was attempted and threw) on a create-unsafe link: the lease is released WITHOUT restoring the token', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, releases } = createUnsafePort(null)
    await sweep(h.port, { updateOrder: async () => { throw new Error('mintsoft down') } })
    assert.deepEqual(releases, [{ token: 'tok-1', restore: undefined }])
  })
})

test('PARTIALLY APPLIED AMENDMENT on a create-unsafe link: the lease release does NOT restore the token; the recorded ids are forgotten under the token (as before)', async () => {
  await withEnv(OFF, async () => {
    seedMerged()
    const { h, releases } = createUnsafePort(null)
    const replaced: Array<{ items: unknown[]; token: string }> = []
    h.port.replaceOrderItems = async (_o, _e, items, token) => { replaced.push({ items, token }) }
    const { WmsOrderUpdatePartialError } = await import('../lib/connectors/wms/courier-form.ts')
    await sweep(h.port, { updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', {}) } })
    assert.ok(releases.every((r) => r.restore === undefined))
    assert.deepEqual(replaced, [{ items: [], token: 'tok-1' }])
  })
})
