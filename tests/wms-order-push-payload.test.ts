import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPushPayload,
  executeMintsoftItemAmendments,
  kitPlanRefusal,
  parseDefaultCourierId,
  planMintsoftItemAmendments,
  resolveMappedCourierId,
} from '../lib/connectors/mintsoft/api/order-push.ts'
import type { WmsOrderPushInput, WmsOrderPushLine } from '../lib/connectors/wms/types.ts'

const wmsLine = (sku: string, quantity: number): WmsOrderPushLine => ({
  sku, quantity, unitPriceExVat: 10, unitPriceVat: 2, description: sku,
})

const SAMPLE_INPUT: WmsOrderPushInput = {
  orderNumber: 'SO-1001',
  externalReference: 'order-id-abc',
  externalWarehouseId: '301',
  currency: 'GBP',
  shippingAddress: {
    firstName: 'Jane', lastName: 'Doe', company: 'Acme',
    address1: '1 High St', address2: 'Flat 2', town: 'Leeds', county: 'West Yorkshire', postCode: 'LS1 1AA', country: 'GB',
  },
  email: 'jane@example.com',
  phone: null,
  vatNumber: null,
  comments: null,
  courierService: 'Royal Mail Tracked 24',
  totalVat: 4.001,
  shippingExVat: 3.5,
  shippingVat: 0,
  discountExVat: 0,
  discountVat: 0,
  lines: [
    { sku: 'SKU1', quantity: 2, unitPriceExVat: 10, unitPriceVat: 2, description: 'Widget' },
  ],
}

test('resolveMappedCourierId honours a valid map and rejects non-integer ids', () => {
  const map = JSON.stringify({ 'Royal Mail Tracked 24': 12, 'DPD Next Day': '34' })
  assert.equal(resolveMappedCourierId('Royal Mail Tracked 24', map), 12)
  assert.equal(resolveMappedCourierId('DPD Next Day', map), 34) // numeric string ok
  assert.equal(resolveMappedCourierId('Unknown', map), null) // unmapped
  assert.equal(resolveMappedCourierId(null, map), null)
})

test('resolveMappedCourierId is strict: trailing junk / decimals / non-positive rejected', () => {
  assert.equal(resolveMappedCourierId('A', JSON.stringify({ A: '123abc' })), null)
  assert.equal(resolveMappedCourierId('A', JSON.stringify({ A: '12.9' })), null)
  assert.equal(resolveMappedCourierId('A', JSON.stringify({ A: 0 })), null)
  assert.equal(resolveMappedCourierId('A', JSON.stringify({ A: -5 })), null)
  assert.equal(resolveMappedCourierId('A', 'not json'), null)
  assert.equal(resolveMappedCourierId('A', ''), null)
})

test('parseDefaultCourierId accepts plain positive integers and rejects ambiguous forms', () => {
  // Plain digits only — so the saved value and the runtime consumer never diverge.
  assert.equal(parseDefaultCourierId('12'), 12)
  assert.equal(parseDefaultCourierId('  12  '), 12) // trimmed
  assert.equal(parseDefaultCourierId('0'), null) // not positive
  assert.equal(parseDefaultCourierId('-5'), null)
  assert.equal(parseDefaultCourierId('12.0'), null) // no decimals
  assert.equal(parseDefaultCourierId('1e3'), null) // would be 1000 via Number but 1 via parseInt — rejected
  assert.equal(parseDefaultCourierId('0x10'), null) // would be 16 via Number but 0 via parseInt — rejected
  assert.equal(parseDefaultCourierId('12abc'), null)
  assert.equal(parseDefaultCourierId(''), null)
  assert.equal(parseDefaultCourierId(null), null)
  assert.equal(parseDefaultCourierId(undefined), null)
})

test('buildPushPayload maps the core order + address fields', () => {
  const p = buildPushPayload(SAMPLE_INPUT, { kind: 'name' })
  assert.equal(p.OrderNumber, 'SO-1001')
  assert.equal(p.ExternalOrderReference, 'order-id-abc')
  assert.equal(p.WarehouseId, 301) // parsed to int
  assert.equal(p.Town, 'Leeds')
  assert.equal(p.PostCode, 'LS1 1AA')
  assert.equal(p.TotalVat, 4) // rounded to 2dp
})

test('buildPushPayload includes VATNumber on create only, when the order carries one (G6b)', () => {
  assert.equal(buildPushPayload(SAMPLE_INPUT, { kind: 'name' }).VATNumber, undefined)
  const withVat = { ...SAMPLE_INPUT, vatNumber: 'GB123456789' }
  // create (includeItems default true) carries it; amend (includeItems false) omits it,
  // since a Mintsoft order's VAT may be immutable once created.
  assert.equal(buildPushPayload(withVat, { kind: 'name' }).VATNumber, 'GB123456789')
  assert.equal(buildPushPayload(withVat, { kind: 'name' }, false).VATNumber, undefined)
})

test('buildPushPayload includes OrderItems on create, omits them on update', () => {
  const create = buildPushPayload(SAMPLE_INPUT, { kind: 'name' }, true)
  assert.deepEqual(create.OrderItems, [
    { SKU: 'SKU1', Quantity: 2, UnitPrice: 10, UnitPriceVat: 2, Details: 'Widget' },
  ])
  const update = buildPushPayload(SAMPLE_INPUT, { kind: 'name' }, false)
  assert.equal('OrderItems' in update, false)
})

test('buildPushPayload truncates Comments (1000) and item Details (255)', () => {
  const input: WmsOrderPushInput = {
    ...SAMPLE_INPUT,
    comments: 'x'.repeat(2000),
    lines: [{ sku: 'SKU1', quantity: 1, unitPriceExVat: 1, unitPriceVat: 0, description: 'y'.repeat(400) }],
  }
  const p = buildPushPayload(input, { kind: 'name' })
  assert.equal((p.Comments as string).length, 1000)
  assert.equal(((p.OrderItems as Array<{ Details: string }>)[0].Details).length, 255)
})

test('buildPushPayload courier branches: name / mappedId / defaultId', () => {
  const byName = buildPushPayload(SAMPLE_INPUT, { kind: 'name' })
  assert.equal(byName.CourierService, 'Royal Mail Tracked 24')
  assert.equal('CourierServiceId' in byName, false)

  const mapped = buildPushPayload(SAMPLE_INPUT, { kind: 'mappedId', courierServiceId: 12 })
  assert.equal(mapped.CourierService, 'Royal Mail Tracked 24') // both name + id
  assert.equal(mapped.CourierServiceId, 12)

  const fallback = buildPushPayload(SAMPLE_INPUT, { kind: 'defaultId', courierServiceId: 99 })
  assert.equal('CourierService' in fallback, false) // id only
  assert.equal(fallback.CourierServiceId, 99)
})

test('planMintsoftItemAmendments: reduces a partially-refunded line to its netted quantity', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 3 }, { ID: 12, SKU: 'B', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('A', 1), wmsLine('B', 1)])
  assert.deepEqual(plan, [{ kind: 'update', itemId: 11, line: wmsLine('A', 1), quantity: 1 }])
})

test('planMintsoftItemAmendments: deletes a line refunded down to zero (or gone)', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 2 }, { ID: 12, SKU: 'B', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('B', 1)])
  assert.deepEqual(plan, [{ kind: 'delete', itemId: 11 }])
})

test('planMintsoftItemAmendments: no change when quantities already match', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 2 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [wmsLine('A', 2)]), [])
})

test('planMintsoftItemAmendments: adds a desired line not yet on the WMS order, carrying its quantity', () => {
  const plan = planMintsoftItemAmendments([{ ID: 11, SKU: 'A', Quantity: 1 }], [wmsLine('A', 1), wmsLine('C', 2)])
  assert.deepEqual(plan, [{ kind: 'add', line: wmsLine('C', 2), quantity: 2 }])
})

test('planMintsoftItemAmendments: add carries the aggregated quantity for a duplicated desired SKU', () => {
  const plan = planMintsoftItemAmendments([], [wmsLine('A', 2), wmsLine('A', 1)])
  assert.deepEqual(plan, [{ kind: 'add', line: wmsLine('A', 2), quantity: 3 }])
})

test('planMintsoftItemAmendments: aggregates a SKU split across lines and consolidates duplicate WMS rows (duplicate delete before update)', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 4 }, { ID: 12, SKU: 'A', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('A', 2), wmsLine('A', 1)])
  // desired total = 3: the duplicate row is deleted first, then the primary set to 3 (never overstates).
  assert.deepEqual(plan, [
    { kind: 'delete', itemId: 12 },
    { kind: 'update', itemId: 11, line: wmsLine('A', 2), quantity: 3 },
  ])
})

test('planMintsoftItemAmendments: matches on trimmed SKUs so an unchanged order yields no writes', () => {
  assert.deepEqual(planMintsoftItemAmendments([{ ID: 11, SKU: ' A ', Quantity: 2 }], [wmsLine('A', 2)]), [])
})

// ---- Kit-aware amendment planning (Mintsoft lists a kit's components, never the kit SKU) ----

const kitLine = (sku: string, quantity: number, components: Array<{ sku: string; factor: number }>): WmsOrderPushLine => ({ ...wmsLine(sku, quantity), components })
const KIT_COMPONENTS = [{ sku: 'C1', factor: 6 }, { sku: 'C2', factor: 1 }]

test('planMintsoftItemAmendments (kit): components listed and kit unchanged -> no operations', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 12 }, { ID: 2, SKU: 'C2', Quantity: 2 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [kitLine('KIT', 2, KIT_COMPONENTS)]), [])
})

test('planMintsoftItemAmendments (kit): kit quantity reduced, components listed -> components are adjusted, never deleted and re-added', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 12 }, { ID: 2, SKU: 'C2', Quantity: 2 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS)])
  assert.deepEqual(plan.map((p) => [p.kind, p.kind === 'delete' || p.kind === 'update' ? p.itemId : 'other', p.kind === 'delete' ? 0 : p.quantity]), [['update', 1, 6], ['update', 2, 1]])
  assert.ok(plan.every((p) => p.kind === 'update' && p.keepPrice === true), 'component rows are updated by quantity only; the kit price is never rewritten')
})

test('planMintsoftItemAmendments (kit): kit fully refunded -> its components are deleted', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }, { ID: 2, SKU: 'C2', Quantity: 1 }, { ID: 3, SKU: 'A', Quantity: 1 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [wmsLine('A', 1)], { kitComponentSkus: new Set(['C1', 'C2']) }), [{ kind: 'delete', itemId: 1 }, { kind: 'delete', itemId: 2 }])
})

test('planMintsoftItemAmendments (no kit): a foreign item is deleted, but after the adds and updates', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }, { ID: 2, SKU: 'C2', Quantity: 1 }, { ID: 9, SKU: 'FOREIGN', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current.slice(2), [wmsLine('NEW', 1)])
  assert.deepEqual(plan.map((p) => p.kind), ['add', 'delete'])
  assert.deepEqual(plan[1], { kind: 'delete', itemId: 9 })
})

test('planMintsoftItemAmendments (kit): on an order that holds a kit a NON_INVENTORY leaflet row and a sub-kit row are LEFT, never deleted', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }, { ID: 2, SKU: 'C2', Quantity: 1 }, { ID: 7, SKU: 'LEAFLET', Quantity: 1 }, { ID: 8, SKU: 'SUBKIT', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS)], { kitComponentSkus: new Set(['C1', 'C2']) })
  assert.deepEqual(plan, [{ kind: 'leave', itemId: 7, sku: 'LEAFLET', quantity: 1 }, { kind: 'leave', itemId: 8, sku: 'SUBKIT', quantity: 1 }])
})

test('planMintsoftItemAmendments (kit): a refunded kit on an order with other goods takes only its components off; an unexplained row stays', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }, { ID: 2, SKU: 'C2', Quantity: 1 }, { ID: 7, SKU: 'LEAFLET', Quantity: 1 }, { ID: 3, SKU: 'A', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('A', 1)], { kitComponentSkus: new Set(['C1', 'C2']) })
  assert.deepEqual(plan.map((p) => p.kind), ['delete', 'delete', 'leave'])
})

test('kitPlanRefusal: a kit whose components would not be whole units is refused', () => {
  assert.notEqual(kitPlanRefusal([kitLine('KIT', 1, [{ sku: 'C1', factor: 0.5 }])]), null)
  assert.equal(kitPlanRefusal([kitLine('KIT', 2, KIT_COMPONENTS)]), null)
  assert.notEqual(kitPlanRefusal([kitLine('KIT', 1, [{ sku: 'C1', factor: 0.5 }])]), null)
})

test('planMintsoftItemAmendments: a duplicate-row consolidation deletes the duplicate before it updates the primary', () => {
  const plan = planMintsoftItemAmendments([{ ID: 11, SKU: 'A', Quantity: 1 }, { ID: 12, SKU: 'A', Quantity: 1 }], [wmsLine('A', 3)])
  assert.deepEqual(plan.map((p) => p.kind), ['delete', 'update'])
})

test('executeMintsoftItemAmendments: a component update sends the quantity only, and a failed delete is counted as pending', async () => {
  const bodies: string[] = []
  const plan = planMintsoftItemAmendments([{ ID: 1, SKU: 'C1', Quantity: 12 }, { ID: 2, SKU: 'C2', Quantity: 2 }, { ID: 9, SKU: 'GONE', Quantity: 1 }], [kitLine('KIT', 1, KIT_COMPONENTS), wmsLine('GONE', 0)])
  assert.deepEqual(plan.map((p) => p.kind), ['update', 'update', 'delete'])
  await assert.rejects(
    executeMintsoftItemAmendments(plan, '55', '301', async (path, init) => { if (init?.body) bodies.push(init.body); return init?.method === 'DELETE' ? { error: 'refused' } : {} }),
    (error: unknown) => (error as { pendingDeletes?: number }).pendingDeletes === 1,
  )
  assert.deepEqual(bodies.map((b) => Object.keys(JSON.parse(b)).sort()), [['Quantity', 'SKU', 'WarehouseId'], ['Quantity', 'SKU', 'WarehouseId']])
})

test('planMintsoftItemAmendments (kit): nothing of the kit listed -> the kit SKU is added (Mintsoft explodes it)', () => {
  const plan = planMintsoftItemAmendments([], [kitLine('KIT', 2, KIT_COMPONENTS)])
  assert.equal(plan.length, 1)
  assert.ok(plan[0].kind === 'add' && plan[0].line.sku === 'KIT' && plan[0].quantity === 2)
})

test('planMintsoftItemAmendments (kit): the kit SKU itself listed is matched as a plain line and its components are never deleted', () => {
  const current = [{ ID: 1, SKU: 'KIT', Quantity: 1 }, { ID: 2, SKU: 'C1', Quantity: 6 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [kitLine('KIT', 2, KIT_COMPONENTS)]), [{ kind: 'update', itemId: 1, line: kitLine('KIT', 2, KIT_COMPONENTS), quantity: 2 }])
})

test('planMintsoftItemAmendments (kit): a component sold separately as well is summed with the kit demand', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 7 }, { ID: 2, SKU: 'C2', Quantity: 1 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS), wmsLine('C1', 1)]), [])
})

test('planMintsoftItemAmendments (kit): a missing component is added after the others are adjusted', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('KIT', 2, KIT_COMPONENTS)])
  assert.deepEqual(plan.map((p) => p.kind), ['add', 'update'])
})

test('executeMintsoftItemAmendments: a failed add leaves every delete unsent', async () => {
  const sent: string[] = []
  const plan = planMintsoftItemAmendments([{ ID: 9, SKU: 'FOREIGN', Quantity: 1 }], [wmsLine('NEW', 1)])
  assert.deepEqual(plan.map((p) => p.kind), ['add', 'delete'])
  await assert.rejects(
    executeMintsoftItemAmendments(plan, '55', '301', async (path, init) => { sent.push(`${init?.method} ${path}`); return { error: 'refused' } }),
    /refused/,
  )
  assert.deepEqual(sent, ['PUT /api/Order/55/Items'])
})

test('executeMintsoftItemAmendments: a good plan sends adds, then updates, then deletes', async () => {
  const sent: string[] = []
  const plan = planMintsoftItemAmendments([{ ID: 1, SKU: 'A', Quantity: 3 }, { ID: 9, SKU: 'FOREIGN', Quantity: 1 }], [wmsLine('A', 1), wmsLine('NEW', 1)])
  await executeMintsoftItemAmendments(plan, '55', '301', async (path, init) => { sent.push(`${init?.method} ${path}`); return {} })
  assert.deepEqual(sent, ['PUT /api/Order/55/Items', 'POST /api/Order/55/Items/1', 'DELETE /api/Order/55/Items/9'])
})

test('withKitComponents: attaches a kit line\'s recipe to the payload line sent for it, and leaves other lines alone', async () => {
  const { withKitComponents } = await import('../lib/domain/wms/order-push-sweep.ts')
  const input = { lines: [wmsLine('KIT', 2), wmsLine('A', 1)] } as unknown as WmsOrderPushInput
  const order = { lines: [{ id: 'l1', sku: 'KIT', productId: 'p1' }, { id: 'l2', sku: 'A', productId: 'p2' }], skuRemap: undefined, sentSkuByLine: undefined } as never
  const out = withKitComponents(input, order, { l1: [{ sku: 'C1', factor: 6 }] })
  assert.deepEqual(out.lines[0].components, [{ sku: 'C1', factor: 6 }])
  assert.equal(out.lines[1].components, undefined)
  assert.equal(withKitComponents(input, order, {}), input)
})

test('planMintsoftItemAmendments (kit): a plain line refunded to nothing on a kit order is removed, as before; a truly unexplained row stays', () => {
  const current = [{ ID: 1, SKU: 'C1', Quantity: 6 }, { ID: 2, SKU: 'C2', Quantity: 1 }, { ID: 3, SKU: 'PLAIN', Quantity: 2 }, { ID: 7, SKU: 'LEAFLET', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS)], { kitComponentSkus: new Set(['C1', 'C2']), plainLineSkus: new Set(['PLAIN']) })
  assert.deepEqual(plan, [{ kind: 'delete', itemId: 3 }, { kind: 'leave', itemId: 7, sku: 'LEAFLET', quantity: 1 }])
})

test('planMintsoftItemAmendments (kit): a refunded plain line whose SKU is also a kit component loses only the surplus above the kit demand', () => {
  // C1 was sold plain (x2, now refunded to 0) and inside the kit (6): the row holds 8, the kit still needs 6.
  const current = [{ ID: 1, SKU: 'C1', Quantity: 8 }, { ID: 2, SKU: 'C2', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS)], { kitComponentSkus: new Set(['C1', 'C2']), plainLineSkus: new Set(['C1']) })
  assert.deepEqual(plan.map((p) => [p.kind, p.kind === 'update' ? p.quantity : 0]), [['update', 6]])
  // with a plain C1 line still at 1: the row keeps 7
  const kept = planMintsoftItemAmendments(current, [kitLine('KIT', 1, KIT_COMPONENTS), wmsLine('C1', 1)], { kitComponentSkus: new Set(['C1', 'C2']), plainLineSkus: new Set(['C1']) })
  assert.deepEqual(kept.map((p) => [p.kind, p.kind === 'update' ? p.quantity : 0]), [['update', 7]])
})
