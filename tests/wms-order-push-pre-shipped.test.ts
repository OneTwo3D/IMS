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
import { computeRefundRemainders } from '../lib/domain/wms/refund-remainder.ts'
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
const shipped = (...units: Array<[string, number]>): PreShippedRead => ({ ok: true, units: units.flatMap(([lineId, n]) => [{ lineId, warehouseId: 'wh-1', units: n }, { lineId, warehouseId: '*', units: n }]) })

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
function fakeClient(opts: { shipments: Row[]; link?: Row | null; applications?: Row[]; lines?: Row[]; failShipments?: boolean; refundLines?: Row[]; movements?: Row[] }) {
  return {
    shipment: { findMany: async () => { if (opts.failShipments) throw new Error('db down'); return opts.shipments } },
    wmsOrderPushLink: { findMany: async () => (opts.link ? [opts.link] : []) },
    wmsDespatchApplication: { findMany: async () => opts.applications ?? [] },
    salesOrderLine: { findMany: async () => opts.lines ?? [{ id: 'l1', productId: 'pA', fulfillmentRequirements: null }] },
    product: { findMany: async () => [] },
    salesOrderRefundLine: { findMany: async () => opts.refundLines ?? [] },
    stockMovement: { findMany: async () => opts.movements ?? [] },
    shipmentLine: { findMany: async () => opts.shipments.filter((sh) => sh.lines).flatMap((sh) => (sh.lines as Row[]).map((l) => ({ lineId: l.lineId, productId: l.productId, qty: l.qty }))) },
  } as never
}
const ship = (id: string, qty: number, over: Row = {}) => ({ id, orderId: 'so-1', warehouseId: 'wh-1', shippedAt: new Date('2026-11-01T10:00:00Z'), lines: [{ lineId: 'l1', productId: 'pA', qty }], ...over })
const unitsOf = async (client: never) => { const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!; return read.ok && !read.units.some((u) => u.unreadable && u.warehouseId === '*') ? [...preShippedByLine(read)] : { ok: false, reason: read.ok ? read.units.find((u) => u.unreadable && u.warehouseId === '*')!.unreadable : read.reason } }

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

test('reader (whole-order link): no time bound at all: a hand shipment after the last send (pushedAt is bumped by refused amendments too) is subtracted; the current warehouse order\'s despatch is not', async () => {
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-1', pushedAt: new Date('2026-11-10T00:00:00Z'), scopeMode: 'FULL', pushWarehouseId: 'wh-1', createdAt: new Date('2026-11-01T00:00:00Z') }
  const apps = [{ linkId: 'k1', externalOrderId: 'wo-1', shipmentIds: ['driven'] }]
  const read = await unitsOf(fakeClient({ shipments: [ship('s1', 2), ship('late', 4, { shippedAt: new Date('2026-11-11T00:00:00Z') }), ship('undated', 1, { shippedAt: null }), ship('driven', 9)], link, applications: apps }))
  assert.deepEqual(read, [['l1', 7]])
})

test('reader (split link): the link\'s own warehouse shipments shipped after the current warehouse order was read back are the warehouse\'s own (a retried partial apply), whatever pushedAt says; earlier ones and other warehouses\' still count', async () => {
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-1', pushedAt: new Date('2026-11-20T00:00:00Z'), scopeMode: 'MIXED', pushWarehouseId: 'wh-1', createdAt: new Date('2026-11-01T00:00:00Z') }
  const client = {
    ...(fakeClient({ shipments: [ship('hand', 2, { shippedAt: new Date('2026-11-03T00:00:00Z') }), ship('own', 3, { shippedAt: new Date('2026-11-12T00:00:00Z') }), ship('other', 1, { warehouseId: 'wh-2', shippedAt: new Date('2026-11-13T00:00:00Z') })], link }) as object),
    wmsOrderPushItem: { aggregate: async () => ({ _min: { createdAt: new Date('2026-11-05T00:00:00Z') } }) },
  } as never
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  assert.ok(read.ok)
  assert.deepEqual(read.ok && read.units.filter((u) => u.warehouseId !== '*').map((u) => [u.warehouseId, u.units]).sort(), [['wh-1', 2], ['wh-2', 1]])
})

const kitLine = { id: 'l1', productId: 'kit', fulfillmentRequirements: { version: 1, productId: 'kit', requirements: [{ productId: 'c1', factor: '1' }, { productId: 'c2', factor: '2' }] } }
const comp = (id: string, rows: Array<[string, number]>, warehouseId = 'wh-1') => ({ id, orderId: 'so-1', warehouseId, shippedAt: new Date('2026-11-01T00:00:00Z'), lines: rows.map(([productId, qty]) => ({ lineId: 'l1', productId, qty })) })

test('reader (kit): components that make up exactly whole kits count those kits, summed across shipments and across warehouses (a split kit is counted whole)', async () => {
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [comp('s1', [['c1', 3], ['c2', 6]])], lines: [kitLine] })), [['l1', 3]])
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [comp('s1', [['c1', 2]]), comp('s2', [['c2', 4]], 'wh-2')], lines: [kitLine] })), [['l1', 2]], 'c1 from one warehouse, c2 from another: 2 whole kits')
})

test('reader (kit): fail closed on an uneven kit (3 of c1 but 4 of c2 needs 6: components may ship twice), a fractional count, and a good the recipe does not name', async () => {
  for (const rows of [[['c1', 3], ['c2', 4]], [['c1', 3.5], ['c2', 7]], [['c1', 1]], [['zzz', 1]]] as Array<Array<[string, number]>>) {
    const read = await unitsOf(fakeClient({ shipments: [comp('s1', rows)], lines: [kitLine] }))
    assert.equal((read as { ok?: boolean }).ok, false, JSON.stringify(rows))
    assert.match((read as { reason: string }).reason, /already shipped could not be counted/)
  }
})

test('reader (plain line): a fractional shipped quantity is unreadable too (never a fraction on the wire)', async () => {
  assert.equal(((await unitsOf(fakeClient({ shipments: [ship('s1', 1.5)] }))) as { ok?: boolean }).ok, false)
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

test('payload: a fractional order line with NOTHING shipped is sent as before (the connector skips its item reconcile on purpose); a fractional quantity left after shipped units is refused', () => {
  const lines = [{ id: 'l1', sku: 'A', qty: 2.5, taxForeign: 1, totalForeign: 5, description: 'W' }]
  assert.equal(buildPushInput(candidate({ lines }) as never, '301').lines[0]!.quantity, 2.5)
  assert.equal(buildPushInput(candidate({ lines, preShipped: shipped() }) as never, '301').lines[0]!.quantity, 2.5)
  assert.throws(() => buildPushInput(candidate({ lines, preShipped: shipped(['l1', 1]) }) as never, '301'), /not a whole number/)
})

test('reader (split link): with no read-back of the current warehouse order, an own-warehouse hand shipment cannot be told from its despatch: unreadable (fail closed)', async () => {
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-1', pushedAt: new Date('2026-11-20T00:00:00Z'), scopeMode: 'MIXED', pushWarehouseId: 'wh-1', createdAt: new Date('2026-11-01T00:00:00Z') }
  const client = {
    ...(fakeClient({ shipments: [ship('hand', 2, { shippedAt: new Date('2026-11-03T00:00:00Z') })], link }) as object),
    wmsOrderPushItem: { aggregate: async () => ({ _min: { createdAt: null } }) },
  } as never
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  assert.equal(read.ok, false)
  assert.match(read.ok ? '' : read.reason, /never read back|could not be counted/)
  // Another warehouse's shipment alone is still readable.
  const other = { ...(fakeClient({ shipments: [ship('o', 1, { warehouseId: 'wh-2' })], link }) as object), wmsOrderPushItem: { aggregate: async () => ({ _min: { createdAt: null } }) } } as never
  assert.equal((await readPreShippedUnits(other, ['so-1'])).get('so-1')!.ok, true)
})

test('split warehouse: a line with no stock tracked subtracts what shipped from ANY warehouse; a part with an unreadable entry throws', () => {
  const lines = [{ lineId: 'l1', sku: 'A', description: 'W', orderedQty: 5, refundedQty: 0, netMinor: 5000, vatMinor: 0, requirements: [], isFee: false }, { lineId: 'l2', sku: 'B', description: 'G', orderedQty: 1, refundedQty: 0, netMinor: 1000, vatMinor: 0, requirements: [{ productId: 'pB', perUnit: '1' }], isFee: false }]
  const base = { lines, allocations: [{ lineId: 'l2', productId: 'pB', warehouseId: 'wh-1', qty: 1 }, { lineId: 'l2', productId: 'pB', warehouseId: 'wh-2', qty: 0.5 }], shipments: [], money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 0 }, minorFactor: 100, wmsWarehouseId: 'wh-1' }
  const scope = computeMixedScope({ ...base, preShipped: [{ lineId: 'l1', warehouseId: 'wh-2', units: 2 }, { lineId: 'l1', warehouseId: '*', units: 2 }] } as never)
  assert.equal(scope.mode === 'MIXED' && scope.lines.find((l) => l.lineId === 'l1')!.quantity, 3)
  assert.throws(() => computeMixedScope({ ...base, preShipped: [{ lineId: 'l2', warehouseId: 'wh-1', units: 1, unreadable: 'Not sent: x' }] } as never), /Not sent: x/)
})

test('amend: all shipped raises a HIGH row telling a person to cancel the warehouse order, and the header changes still reach the warehouse on the lines it holds', async () => {
  const sent: WmsOrderPushInput[] = []
  const link: WmsPushUpdateLink = {
    id: 'link-1', externalOrderId: 'wms-1',
    order: { ...candidate({ preShipped: shipped(['l1', 5], ['l2', 2]) }), shipFromWarehouseId: 'wh-1', sentSkuByLine: { l1: { own: 'A', sent: 'A', qty: 3 }, l2: { own: 'B', sent: 'B', qty: 2 } } } as never,
  }
  const { port, refusals, updates } = makePort({ updatable: [link] })
  let replaced = 0
  port.setLineIdsUnsafe = async () => ({ token: 't', wasUnsafe: false })
  port.replaceOrderItems = async () => { replaced += 1 }
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id, i) => { sent.push(i); return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.deepEqual(sent[0]!.lines.map((l) => [l.sku, l.quantity]), [['A', 3], ['B', 2]], 'the lines the warehouse already holds')
  assert.equal(sent[0]!.headerOnly, true, 'the connector must not reconcile the warehouse order\'s items')
  assert.equal(refusals.length, 2, 'the row is raised before the header amendment and again after it (the applied amendment closes rows)')
  assert.equal(refusals.every((x) => x.severity === 'HIGH'), true)
  assert.match(String(refusals[0]!.detail), /cancel the warehouse order/)
  assert.equal(updates.some((u) => u.data.sentLineSkus !== undefined), false, 'a header amendment does not rewrite the line record')
  assert.equal(replaced, 0, 'the stored warehouse line ids are not replaced by an empty snapshot')
})

test('amend: an unreadable shipped read gates only the line set: the header still amends on the recorded lines', async () => {
  const sent: WmsOrderPushInput[] = []
  const unreadable: PreShippedRead = { ok: false, reason: 'Not sent: the units of this order that have already shipped could not be counted (db); nothing was sent to the WMS.' }
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate({ preShipped: unreadable }), shipFromWarehouseId: 'wh-1', sentSkuByLine: { l1: { own: 'A', sent: 'A', qty: 3 }, l2: { own: 'B', sent: 'B', qty: 2 } } } as never }
  const { port } = makePort({ updatable: [link] })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id, i) => { sent.push(i); return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.deepEqual(sent[0]!.lines.map((l) => [l.sku, l.quantity]), [['A', 3], ['B', 2]])
})

test('amend: with no recorded quantity to rebuild from, an unbuildable line set sends nothing', async () => {
  let called = 0
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate({ preShipped: shipped(['l1', 5], ['l2', 2]) }), shipFromWarehouseId: 'wh-1' } as never }
  const { port } = makePort({ updatable: [link] })
  const original = console.error
  console.error = () => {}
  try { await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }) as never, 'mintsoft', port, { now: NOW }) } finally { console.error = original }
  assert.equal(called, 0)
})

// --- returned units are not also shipped ---
const refundLine = (qty: number, refund: Row = {}, over: Row = {}) => ({ id: 'rl1', salesOrderLineId: 'l1', productId: 'pA', qty, refundId: 'r1', refund: { orderId: 'so-1', returnWarehouseId: 'wh-1', chargeback: false, accountingRetryRequired: false, ...refund }, ...over })
const came = (qty: number, over: Row = {}) => ({ referenceId: 'r1', productId: 'pA', qty, ...over })

test('reader: ordered 5, 2 shipped by hand, both returned and refunded: nothing counts as shipped, so the push sends 3', async () => {
  const client = fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2)], movements: [came(2)] })
  assert.deepEqual(await unitsOf(client), [])
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  const order = candidate({ preShipped: read, refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }] }] })
  assert.equal(buildPushInput(order as never, '301').lines[0]!.quantity, 3)
  assert.equal(sentLineSkusOf(order as never).l1!.qty, 3)
})

test('reader: only the returned part of a refund is taken off the shipped units (2 shipped, 2 refunded, 1 came back: 1 still counts as shipped)', async () => {
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2)], movements: [came(1)] })), [['l1', 1]])
})

test('reader: a refund with no restock (a cancellation) or a chargeback brings nothing back: the shipped units stay', async () => {
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2, { returnWarehouseId: null })] })), [['l1', 2]])
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2, { returnWarehouseId: null, chargeback: true })] })), [['l1', 2]])
})

test('reader: the units taken off are capped at what shipped (5 refunded and returned, 2 shipped)', async () => {
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(5)], movements: [came(5)] })), [])
})

test('reader: a restock whose stock return is not written yet cannot be told: the line is unreadable (fail closed), not guessed either way', async () => {
  const bad = await unitsOf(fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2, { accountingRetryRequired: true })] })) as { ok: false; reason: string }
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /could not be counted.*not recorded yet/)
  // a line nothing shipped on is not affected by it
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [], refundLines: [refundLine(2, { accountingRetryRequired: true })] })), [])
})

test('reader: a refund read that fails refuses the whole read (fail closed)', async () => {
  const client = { ...(fakeClient({ shipments: [ship('s1', 2)] }) as object), salesOrderRefundLine: { findMany: async () => { throw new Error('db down') } } } as never
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  assert.equal(read.ok, false)
})

test('reader: a returned kit comes off the shipped units in whole kits', async () => {
  // 3 kits shipped (c1 x3, c2 x6); 1 kit refunded and returned (c1 x1, c2 x2): 2 whole kits still count as shipped
  const kitRefund = refundLine(1, {}, { productId: 'kit' })
  const movements = [came(1, { productId: 'c1' }), came(2, { productId: 'c2' })]
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [comp('s1', [['c1', 3], ['c2', 6]])], lines: [kitLine], refundLines: [kitRefund], movements })), [['l1', 2]])
  // only half a kit's components came back: no whole kit came back (as every other demand reader reads it), so all 3 still count as shipped
  assert.deepEqual(await unitsOf(fakeClient({ shipments: [comp('s1', [['c1', 3], ['c2', 6]])], lines: [kitLine], refundLines: [kitRefund], movements: [came(1, { productId: 'c1' })] })), [['l1', 3]])
})

test('reader: the return is taken off the warehouse that got the goods back first, then the others (per-warehouse entries)', async () => {
  const shipments = [ship('s1', 2), ship('s2', 1, { warehouseId: 'wh-2' })]
  const read = (await readPreShippedUnits(fakeClient({ shipments, refundLines: [refundLine(2, { returnWarehouseId: 'wh-2' })], movements: [came(2)] }), ['so-1'])).get('so-1')!
  assert.ok(read.ok)
  const of = (wh: string) => read.ok ? read.units.find((u) => u.warehouseId === wh && u.lineId === 'l1')?.units ?? 0 : -1
  assert.equal(of('*'), 1)
  assert.equal(of('wh-2'), 0)
  assert.equal(of('wh-1'), 1)
})

test('push + remainder task together: 5 ordered, 2 shipped by hand, both returned and refunded: the push sends 3 and NO remainder task is raised', async () => {
  const client = fakeClient({ shipments: [ship('s1', 2)], refundLines: [refundLine(2)], movements: [came(2)] })
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  assert.ok(read.ok)
  const order = candidate({ preShipped: read, refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }] }] })
  const sent = sentLineSkusOf(order as never).l1!.qty!
  assert.equal(sent, 3)
  const hand = read.units.filter((u) => u.warehouseId === '*').reduce((m, u) => m.set(u.lineId, u.units + (u.returned ?? 0)), new Map<string, number>())
  assert.equal(hand.get('l1'), 2)
  const remainder = computeRefundRemainders({
    lines: [{ id: 'l1', sku: 'A', productId: 'pA', qty: 5 }],
    grossRefundedByLine: new Map([['l1', 2]]), nettedRefundedByLine: new Map([['l1', 0]]), shippedByLine: new Map([['l1', 2]]),
    sentByLine: new Map([['l1', sent]]), handShippedByLine: hand,
  })
  assert.deepEqual(remainder, [])
})

test('push + remainder task together: a return of what the WAREHOUSE despatched still raises the task (ordered 5, 5 despatched by the warehouse, 2 returned and refunded)', async () => {
  // the warehouse's own despatch (a record for the current warehouse order) is not read as shipped by hand; the push net figure is 3
  const link = { id: 'k1', orderId: 'so-1', externalOrderId: 'wo-1', scopeMode: 'FULL', pushWarehouseId: 'wh-1', createdAt: new Date('2026-11-01T00:00:00Z') }
  const client = fakeClient({ shipments: [ship('s1', 5)], link, applications: [{ linkId: 'k1', externalOrderId: 'wo-1', shipmentIds: ['s1'] }], refundLines: [refundLine(2)], movements: [came(2)] })
  const read = (await readPreShippedUnits(client, ['so-1'])).get('so-1')!
  assert.ok(read.ok)
  assert.equal(read.units.length, 0, 'nothing is shipped by hand')
  const order = candidate({ preShipped: read, refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }] }] })
  const sent = sentLineSkusOf(order as never).l1!.qty!
  assert.equal(sent, 3)
  // all 5 despatched by the warehouse, 2 came back: owed 5 - 0 - 5 = 0, so nothing to ask for
  const none = computeRefundRemainders({ lines: [{ id: 'l1', sku: 'A', productId: 'pA', qty: 5 }], grossRefundedByLine: new Map([['l1', 2]]), nettedRefundedByLine: new Map([['l1', 0]]), shippedByLine: new Map([['l1', 5]]), sentByLine: new Map([['l1', 3]]), handShippedByLine: new Map() })
  assert.deepEqual(none, [])
  // the warehouse order holds 3, 3 despatched by the warehouse, 2 of them came back: owed 5 - 0 - 3 = 2 and nothing is left to send by itself: a task for 2
  assert.deepEqual(computeRefundRemainders({ lines: [{ id: 'l1', sku: 'A', productId: 'pA', qty: 5 }], grossRefundedByLine: new Map([['l1', 2]]), nettedRefundedByLine: new Map([['l1', 0]]), shippedByLine: new Map([['l1', 3]]), sentByLine: new Map([['l1', 3]]), handShippedByLine: new Map() }), [{ sku: 'A', quantity: 2 }])
})
