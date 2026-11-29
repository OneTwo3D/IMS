import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPushInput,
  payloadTotalMismatchPence,
  runWmsOrderPushSweepCore,
  sentLineSkusOf,
  type WmsOrderPushPort,
  type WmsPushCandidate,
  type WmsPushUpdateLink,
} from '../lib/domain/wms/order-push-sweep.ts'
import { computeMixedScope } from '../lib/domain/wms/mixed-scope.ts'
import { ALL_SHIPPED_REASON, preShippedByLine, readPreShippedUnits, type PreShippedRead } from '../lib/domain/wms/pre-shipped.ts'
import type { WmsOrderPushInput, WmsOrderPushResult } from '../lib/connectors/wms/types.ts'
import { recordingTaskPort } from './helpers/operator-task-port.ts'

/**
 * Units already shipped outside the warehouse are not sent to it again. Pure / in-memory: the payload builders, the sent-line record, the split-warehouse
 * part, the shipped-units reader on a fake client, and the sweep's create and amend paths on a fake port. No database and no network.
 */
const NOW = () => new Date('2026-11-29T10:00:00.000Z')
const BINDINGS = [{ warehouseId: 'wh-1', externalWarehouseId: '301' }]
const shipped = (...units: Array<[string, number]>): PreShippedRead => ({ ok: true, units: units.map(([lineId, n]) => ({ lineId, warehouseId: 'wh-1', units: n })) })

function candidate(overrides: Partial<WmsPushCandidate> = {}): WmsPushCandidate {
  return {
    id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'jane@example.com', customerVatNumber: null,
    shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
    subtotalForeign: 70, shippingForeign: 0, taxForeign: 14, taxRatePercent: 20, pricesIncludeVat: false, discountAmount: 0, totalForeign: 84,
    shipFromWarehouseId: 'wh-1', pushAttempts: 0,
    lines: [
      { id: 'l1', sku: 'A', qty: 5, taxForeign: 10, totalForeign: 50, description: 'Widget' },
      { id: 'l2', sku: 'B', qty: 2, taxForeign: 4, totalForeign: 20, description: 'Gadget' },
    ],
    ...overrides,
  }
}

test('payload: a manual shipment of 2 of 5 sends 3, at the unit price of the ORIGINAL quantity; the record carries 3', () => {
  const order = candidate({ preShipped: shipped(['l1', 2]) })
  const input = buildPushInput(order as never, '301')
  assert.deepEqual(input.lines.map((l) => [l.sku, l.quantity, l.unitPriceExVat, l.unitPriceVat]), [['A', 3, 10, 2], ['B', 2, 10, 2]])
  assert.deepEqual(sentLineSkusOf(order as never), { l1: { own: 'A', sent: 'A', qty: 3 }, l2: { own: 'B', sent: 'B', qty: 2 } })
})

test('payload: shipped units add to refunded units (ordered 5, 1 refunded, 2 shipped: 2 sent)', () => {
  const order = candidate({ preShipped: shipped(['l1', 2]), refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 1 }] }] })
  assert.equal(buildPushInput(order as never, '301').lines[0]!.quantity, 2)
  assert.equal(sentLineSkusOf(order as never).l1!.qty, 2)
})

test('payload: a line already fully shipped is omitted from the payload and from the sent-line record', () => {
  const order = candidate({ preShipped: shipped(['l1', 5]) })
  assert.deepEqual(buildPushInput(order as never, '301').lines.map((l) => l.sku), ['B'])
  assert.deepEqual(Object.keys(sentLineSkusOf(order as never)), ['l2'])
})

test('payload: nothing left to send because everything shipped refuses the build (no empty warehouse order); an unreadable read refuses it too', () => {
  const all = candidate({ preShipped: shipped(['l1', 5], ['l2', 2]) })
  assert.throws(() => buildPushInput(all as never, '301'), new RegExp(ALL_SHIPPED_REASON))
  const unreadable = candidate({ preShipped: { ok: false, reason: 'Not sent: the units of this order that have already shipped could not be counted (x); nothing was sent to the WMS.' } })
  assert.throws(() => buildPushInput(unreadable as never, '301'), /could not be counted/)
})

test('payload: no read at all (a hand-built port) and an empty read change nothing', () => {
  const plain = JSON.stringify(buildPushInput(candidate() as never, '301'))
  assert.equal(JSON.stringify(buildPushInput(candidate({ preShipped: shipped() }) as never, '301')), plain)
})

test('total check: shipped units are withheld goods exactly like refunded ones (same advisory figure as the equivalent refund; without the withholding the goods alone would be flagged)', () => {
  const shippedOrder = candidate({ preShipped: shipped(['l1', 2]) })
  const refundedOrder = candidate({ refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }] }] })
  const input = buildPushInput(shippedOrder as never, '301')
  assert.equal(payloadTotalMismatchPence(shippedOrder as never, input), payloadTotalMismatchPence(refundedOrder as never, buildPushInput(refundedOrder as never, '301')))
  assert.ok((payloadTotalMismatchPence(candidate() as never, input) ?? 0) > (payloadTotalMismatchPence(shippedOrder as never, input) ?? 0), 'the shipped goods are subtracted from the expected total')
})

// ---- split warehouse ------------------------------------------------------------------------------------------------------------------------------
const scopeInput = (over: Record<string, unknown> = {}) => ({
  wmsWarehouseId: 'wh-1',
  lines: [{ lineId: 'l1', sku: 'A', description: 'Widget', orderedQty: 5, refundedQty: 0, netMinor: 5000, vatMinor: 1000, requirements: [{ productId: 'pA', perUnit: '1' }], isFee: false }],
  allocations: [{ lineId: 'l1', productId: 'pA', warehouseId: 'wh-1', qty: 3 }, { lineId: 'l1', productId: 'pA', warehouseId: 'wh-2', qty: 2 }],
  shipments: [],
  money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 1000 },
  minorFactor: 100,
  ...over,
})

test('split warehouse: units shipped by hand from the warehouse the link serves are not in its part; units shipped from the other warehouse are not subtracted', () => {
  const plain = computeMixedScope(scopeInput() as never)
  assert.equal(plain.mode === 'MIXED' && plain.lines[0]!.quantity, 3)
  const fromWms = computeMixedScope(scopeInput({ preShipped: [{ lineId: 'l1', warehouseId: 'wh-1', units: 1 }] }) as never)
  assert.equal(fromWms.mode === 'MIXED' && fromWms.lines[0]!.quantity, 2)
  const fromOther = computeMixedScope(scopeInput({ preShipped: [{ lineId: 'l1', warehouseId: 'wh-2', units: 2 }] }) as never)
  assert.equal(fromOther.mode === 'MIXED' && fromOther.lines[0]!.quantity, 3)
  assert.notEqual(fromWms.mode === 'MIXED' && fromWms.hash, plain.mode === 'MIXED' && plain.hash, 'the part changed, so the scope hash did')
})

test('split warehouse: everything allocated to the warehouse already shipped is an EMPTY part with its own reason (never an empty order, never a guess)', () => {
  const scope = computeMixedScope(scopeInput({ preShipped: [{ lineId: 'l1', warehouseId: 'wh-1', units: 3 }] }) as never)
  assert.equal(scope.mode, 'EMPTY')
  assert.match((scope as { reason: string }).reason, /already shipped outside the warehouse/)
})

test('split warehouse: a part is not netted a second time by the whole-order build, and the sent-line record carries the part quantity', () => {
  const scope = computeMixedScope(scopeInput({ preShipped: [{ lineId: 'l1', warehouseId: 'wh-1', units: 1 }] }) as never)
  const order = candidate({
    lines: [{ id: 'l1', sku: 'A', qty: 5, taxForeign: 10, totalForeign: 50, description: 'Widget' }],
    preShipped: shipped(['l1', 1]),
  })
  assert.deepEqual(buildPushInput(order as never, '301', scope).lines.map((l) => [l.sku, l.quantity]), [['A', 2]])
  assert.deepEqual(sentLineSkusOf(order as never, scope), { l1: { own: 'A', sent: 'A', qty: 2 } })
})

// ---- the reader --------------------------------------------------------------------------------------------------------------------------------------
type Row = Record<string, unknown>
function fakeClient(opts: { shipments: Row[]; link?: Row | null; applications?: Row[]; lines?: Row[]; failShipments?: boolean }) {
  return {
    shipment: { findMany: async () => { if (opts.failShipments) throw new Error('db down'); return opts.shipments } },
    wmsOrderPushLink: { findMany: async () => (opts.link ? [opts.link] : []) },
    wmsDespatchApplication: { findMany: async () => opts.applications ?? [] },
    salesOrderLine: { findMany: async () => opts.lines ?? [{ id: 'l1', productId: 'pA', fulfillmentRequirements: null }] },
    product: { findMany: async () => [] },
  } as never
}
const ship = (id: string, qty: number, over: Row = {}) => ({ id, orderId: 'so-1', warehouseId: 'wh-1', shippedAt: new Date('2026-11-01T10:00:00Z'), lines: [{ lineId: 'l1', productId: 'pA', qty }], ...over })
const unitsOf = async (client: never) => { const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!; return read.ok ? [...preShippedByLine(read)] : read }

test('reader: shipped units are summed per line; no shipment, or none with goods, reads as none', async () => {
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2), ship('s2', 1)] })), [['l1', 3]])
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [] })), [])
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2, { lines: [] })] })), [])
})

test('reader: the warehouse\'s own despatch of the CURRENT warehouse order is not subtracted; an earlier warehouse order\'s is', async () => {
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-2', pushedAt: new Date('2026-12-01T00:00:00Z') }
  const apps = [{ linkId: 'k1', externalOrderId: 'wo-2', shipmentIds: ['s2'] }, { linkId: 'k1', externalOrderId: 'wo-1', shipmentIds: ['s3'] }]
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2), ship('s2', 3), ship('s3', 1)], link, applications: apps })), [['l1', 3]])
})

test('reader: on an amendment a shipment after the last send is not subtracted; one with no shipped time is', async () => {
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-1', pushedAt: new Date('2026-11-10T00:00:00Z') }
  const read = await unitsOf(fakeClient({ shipments: [ship('s1', 2), ship('late', 4, { shippedAt: new Date('2026-11-11T00:00:00Z') }), ship('undated', 1, { shippedAt: null })], link }))
  assert.deepEqual(read, [['l1', 3]])
  // A create (no warehouse order yet) has no such bound.
  const create = { id: 'k1', orderId: 'so-1', externalOrderId: null, pushedAt: new Date('2026-11-10T00:00:00Z') }
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2), ship('late', 4, { shippedAt: new Date('2026-11-11T00:00:00Z') })], link: create })), [['l1', 6]])
})

test('reader: a kit counts the whole units its shipped components make up; a shipped good the recipe does not name is unreadable', async () => {
  const kit = { id: 'l1', productId: 'kit', fulfillmentRequirements: { version: 1, productId: 'kit', requirements: [{ productId: 'c1', factor: '1' }, { productId: 'c2', factor: '2' }] } }
  const comp = (id: string, rows: Array<[string, number]>) => ({ id, orderId: 'so-1', warehouseId: 'wh-1', shippedAt: new Date('2026-11-01T00:00:00Z'), lines: rows.map(([productId, qty]) => ({ lineId: 'l1', productId, qty })) })
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [comp('s1', [['c1', 3], ['c2', 4]])], lines: [kit] })), [['l1', 2]])
  const stray = await unitsOf(fakeClient({ shipments: [comp('s1', [['zzz', 1]])], lines: [kit] }))
  assert.equal((stray as { ok?: boolean }).ok, false)
})

test('reader: fails closed on a read that errors or a quantity that is not a number: every order of the batch is unreadable', async () => {
  const err = mockConsoleError()
  try {
    const failed = (await readPreShippedUnits(fakeClient({ shipments: [], failShipments: true }), ['so-1', 'so-2']))
    assert.equal(failed.get('so-1')!.ok, false)
    assert.equal(failed.get('so-2')!.ok, false)
    const bad = (await readPreShippedUnits(fakeClient({ shipments: [ship('s1', Number.NaN)] }), ['so-1'])).get('so-1')!
    assert.equal(bad.ok, false)
  } finally { err() }
})
function mockConsoleError() { const original = console.error; console.error = () => {}; return () => { console.error = original } }

// ---- the sweep ----------------------------------------------------------------------------------------------------------------------------------------
function makePort(seed: { createCandidates?: WmsPushCandidate[]; updatable?: WmsPushUpdateLink[] }) {
  const upserts: Array<{ orderId: string; create: Record<string, unknown>; update: Record<string, unknown> }> = []
  const updates: Array<{ id: string; data: Record<string, unknown> }> = []
  const validationFailures: Array<{ orderId: string; error: string }> = []
  const refusals: Array<Record<string, unknown>> = []
  const taskPort = recordingTaskPort()
  const port: WmsOrderPushPort = {
    activeBindings: async () => BINDINGS,
    releasableHeldOrders: async () => [],
    createCandidates: async () => seed.createCandidates ?? [],
    revalidatableLinks: async () => ({ links: [], total: 0 }),
    recordValidationFailure: async (orderId, _connector, error) => { validationFailures.push({ orderId, error }); return true },
    claimForCreate: async () => 'CLAIMED',
    verifiableLinks: async () => [],
    updatableLinks: async () => seed.updatable ?? [],
    holdableLinks: async () => [],
    cancellableLinks: async () => [],
    upsertByOrder: async (orderId, create, update) => { upserts.push({ orderId, create, update }) },
    updateLink: async (id, data) => { updates.push({ id, data }) },
    updateLinkIfCreateClaimOwned: async () => true,
    updateLinkIfState: async (id, _from, data) => { updates.push({ id, data }); return true },
    raiseOperatorTask: taskPort.raiseOperatorTask,
    countOpenOperatorTasks: taskPort.countOpenOperatorTasks,
    recordEvent: async () => {},
    recordRefusedAction: async (input) => { refusals.push(input as unknown as Record<string, unknown>) },
  }
  return { port, upserts, updates, validationFailures, refusals }
}
const okPush = async (): Promise<WmsOrderPushResult> => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' })
const connector = (over: { pushOrder?: (i: WmsOrderPushInput) => Promise<WmsOrderPushResult>; updateOrder?: (id: string, i: WmsOrderPushInput) => Promise<unknown> } = {}) => ({
  pushOrder: over.pushOrder ?? okPush,
  updateOrder: (over.updateOrder ?? (async () => ({ updated: true, status: 'NEW' }))) as never,
})

test('create: a manual shipment of 2 of 5 pushes 3 and records 3 on the link (so the despatch cover is 3)', async () => {
  const sent: WmsOrderPushInput[] = []
  const { port, upserts } = makePort({ createCandidates: [candidate({ preShipped: shipped(['l1', 2]) })] })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async (i) => { sent.push(i); return okPush() } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.deepEqual(sent[0]!.lines.map((l) => [l.sku, l.quantity]), [['A', 3], ['B', 2]])
  assert.deepEqual(upserts[0]!.create.sentLineSkus, { l1: { own: 'A', sent: 'A', qty: 3 }, l2: { own: 'B', sent: 'B', qty: 2 } })
})

test('create: an order whose every unit already shipped is not created: parked as a local build failure, nothing sent', async () => {
  let pushed = 0
  const { port, validationFailures } = makePort({ createCandidates: [candidate({ preShipped: shipped(['l1', 5], ['l2', 2]) })] })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(r.validationFailed, 1)
  assert.match(validationFailures[0]!.error, /already shipped outside the warehouse/)
})

test('create: unreadable shipment data is not pushed (the post-claim reload carries the same verdict)', async () => {
  let pushed = 0
  const unreadable: PreShippedRead = { ok: false, reason: 'Not sent: the units of this order that have already shipped could not be counted (db); nothing was sent to the WMS.' }
  const { port, validationFailures } = makePort({ createCandidates: [candidate({ preShipped: unreadable })] })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(r.validationFailed, 1)
  assert.match(validationFailures[0]!.error, /could not be counted/)
})

test('create: the reload under the lock is what decides: shipped after the candidate read still comes off the payload', async () => {
  const sent: WmsOrderPushInput[] = []
  const { port } = makePort({ createCandidates: [candidate()] })
  port.reloadOrderForPush = async () => ({ preShipped: shipped(['l1', 2]) }) as never
  await runWmsOrderPushSweepCore(connector({ pushOrder: async (i) => { sent.push(i); return okPush() } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(sent[0]!.lines[0]!.quantity, 3)
})

test('amend: an amendment after a manual shipment sends the net quantity and records it', async () => {
  const sent: WmsOrderPushInput[] = []
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate({ preShipped: shipped(['l1', 2]) }), shipFromWarehouseId: 'wh-1' } as never }
  const { port, updates } = makePort({ updatable: [link] })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id, i) => { sent.push(i); return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.deepEqual(sent[0]!.lines.map((l) => [l.sku, l.quantity]), [['A', 3], ['B', 2]])
  assert.deepEqual(updates.find((u) => u.data.sentLineSkus)?.data.sentLineSkus, { l1: { own: 'A', sent: 'A', qty: 3 }, l2: { own: 'B', sent: 'B', qty: 2 } })
})

test('amend: a refused amendment (past NEW) records nothing new, so the record keeps what the warehouse holds', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate({ preShipped: shipped(['l1', 2]) }), shipFromWarehouse: 'wh-1', shipFromWarehouseId: 'wh-1' } as never }
  const { port, updates } = makePort({ updatable: [link] })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(updates.some((u) => u.data.sentLineSkus !== undefined), false)
})

test('amend: a line fully shipped by hand is left out of the amendment; an order that is all shipped is not amended to nothing', async () => {
  const sent: WmsOrderPushInput[] = []
  const one: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate({ preShipped: shipped(['l1', 5]) }), shipFromWarehouseId: 'wh-1' } as never }
  const first = makePort({ updatable: [one] })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id, i) => { sent.push(i); return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', first.port, { now: NOW })
  assert.deepEqual(sent[0]!.lines.map((l) => l.sku), ['B'])
  const all: WmsPushUpdateLink = { id: 'link-2', externalOrderId: 'wms-2', order: { ...candidate({ preShipped: shipped(['l1', 5], ['l2', 2]) }), shipFromWarehouseId: 'wh-1' } as never }
  let called = 0
  const second = makePort({ updatable: [all] })
  const original = console.error
  console.error = () => {}
  try { await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', second.port, { now: NOW }) } finally { console.error = original }
  assert.equal(called, 0)
})
