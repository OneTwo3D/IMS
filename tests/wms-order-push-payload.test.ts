import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPushPayload,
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

test('planMintsoftItemAmendments: aggregates a SKU split across lines and consolidates duplicate WMS rows (update before delete)', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 4 }, { ID: 12, SKU: 'A', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('A', 2), wmsLine('A', 1)])
  // desired total = 3: the primary is set to 3 first, the duplicate row is deleted last (a failed update must leave every row in place).
  assert.deepEqual(plan, [
    { kind: 'update', itemId: 11, line: wmsLine('A', 2), quantity: 3 },
    { kind: 'delete', itemId: 12 },
  ])
})

test('planMintsoftItemAmendments: matches on trimmed SKUs so an unchanged order yields no writes', () => {
  assert.deepEqual(planMintsoftItemAmendments([{ ID: 11, SKU: ' A ', Quantity: 2 }], [wmsLine('A', 2)]), [])
})

// --- kit lines on an amendment: components, never the kit SKU; adds before deletes ---------------
const kitLine = (sku: string, quantity: number, components: Array<{ sku: string; perUnit: number }>): WmsOrderPushLine => ({
  ...wmsLine(sku, quantity), kit: { components },
})

test('planMintsoftItemAmendments: a re-added kit becomes component adds (x the kit quantity), no kit SKU, adds before deletes', () => {
  // The order holds a stale line the kit replaces; the kit K = 2 x A + 1 x B, two kits wanted.
  const current = [{ ID: 5, SKU: 'OLD', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [kitLine('K', 2, [{ sku: 'A', perUnit: 2 }, { sku: 'B', perUnit: 1 }])])
  assert.deepEqual(plan.map((p) => p.kind), ['add', 'add', 'delete'])
  const adds = plan.filter((p) => p.kind === 'add') as Array<{ kind: 'add'; line: WmsOrderPushLine; quantity: number }>
  assert.deepEqual(adds.map((a) => [a.line.sku, a.quantity]), [['A', 4], ['B', 2]])
  assert.equal(plan.some((p) => p.kind === 'add' && p.line.sku === 'K'), false)
  assert.equal(adds[0]!.line.kit, undefined)
  // The kit's price rides the first component row, the others carry 0 (as the warehouse does when it explodes a kit itself): 2 kits x 10 = 20 over 4 units.
  assert.equal(adds[0]!.line.unitPriceExVat * adds[0]!.quantity, 20)
  assert.equal(adds[1]!.line.unitPriceExVat, 0)
  assert.deepEqual(plan[2], { kind: 'delete', itemId: 5 })
})

test('planMintsoftItemAmendments: updates and adds precede every delete, including a consolidation delete', () => {
  const current = [{ ID: 11, SKU: 'A', Quantity: 4 }, { ID: 12, SKU: 'A', Quantity: 1 }, { ID: 13, SKU: 'GONE', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(current, [wmsLine('A', 2), wmsLine('NEW', 1)])
  const kinds = plan.map((p) => p.kind)
  assert.deepEqual(kinds, ['update', 'add', 'delete', 'delete'])
})

test('planMintsoftItemAmendments: a kit that names a product id is still exploded (the connector swaps in Mintsoft\'s recipe); the plan never carries the kit SKU', () => {
  const kit = { ...wmsLine('K', 1), kit: { externalProductId: '322271', components: [{ sku: 'A', perUnit: 1 }] } }
  const plan = planMintsoftItemAmendments([{ ID: 11, SKU: 'A', Quantity: 1 }], [kit])
  assert.deepEqual(plan, [])
  assert.throws(() => planMintsoftItemAmendments([], [{ ...wmsLine('K', 1), kit: { externalProductId: '322271' } }]), /no readable recipe/)
})

test('planMintsoftItemAmendments: converges: the plan run against the rows it produces writes nothing', () => {
  const kit = kitLine('K', 2, [{ sku: 'A', perUnit: 2 }, { sku: 'B', perUnit: 1 }])
  const lines = [wmsLine('X', 1), kit]
  const plan = planMintsoftItemAmendments([{ ID: 9, SKU: 'OLD', Quantity: 1 }], lines)
  const rows = plan.filter((p) => p.kind === 'add').map((p, i) => ({ ID: 100 + i, SKU: (p as { line: WmsOrderPushLine }).line.sku, Quantity: (p as { quantity: number }).quantity }))
  assert.deepEqual(planMintsoftItemAmendments(rows, lines), [])
})

test('planMintsoftItemAmendments: a kit whose components are already on the order with the right quantities needs no write', () => {
  const current = [{ ID: 1, SKU: 'A', Quantity: 2 }, { ID: 2, SKU: 'B', Quantity: 1 }]
  assert.deepEqual(planMintsoftItemAmendments(current, [kitLine('K', 1, [{ sku: 'A', perUnit: 2 }, { sku: 'B', perUnit: 1 }])]), [])
})

test('planMintsoftItemAmendments: a kit with an unusable recipe throws before any plan exists', () => {
  assert.throws(() => planMintsoftItemAmendments([], [kitLine('K', 1, [])]), /no readable recipe/)
  assert.throws(() => planMintsoftItemAmendments([], [kitLine('K', 1, [{ sku: 'A', perUnit: 0.5 }])]), /whole number/)
})

// r3 HIGH 1 of the parked rewrite: a refunded/reduced PLAIN line whose SKU is also a component of a kit on the order.
test('regression: a plain line reduced/refunded while its SKU is also a kit component ends with exactly the kit components plus the reduced plain units', () => {
  const kit = kitLine('K', 1, [{ sku: 'A', perUnit: 1 }, { sku: 'B', perUnit: 1 }])
  const rows = [{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'A', Quantity: 1 }, { ID: 3, SKU: 'B', Quantity: 1 }]
  // plain A refunded entirely: only the kit remains -> one A row left (the duplicate goes), B untouched
  assert.deepEqual(planMintsoftItemAmendments(rows, [kit]), [{ kind: 'delete', itemId: 2 }])
  // plain A reduced 3 -> 1 (rows: A x3 plain + A x1 kit as one row of 4): wanted A = 1 + 1 = 2
  const merged = [{ ID: 1, SKU: 'A', Quantity: 4 }, { ID: 3, SKU: 'B', Quantity: 1 }]
  const plan = planMintsoftItemAmendments(merged, [wmsLine('A', 1), kit])
  assert.deepEqual(plan.map((p) => [p.kind, p.kind === 'update' ? p.quantity : undefined]), [['update', 2]])
})

// r3 HIGH 2: a refunded kit (not in the lines) whose recipe names a component the warehouse does not hold is simply gone, as on development.
test('regression: a kit refunded to nothing deletes every row it left, whatever its recipe named (same as development)', () => {
  const rows = [{ ID: 1, SKU: 'S', Quantity: 1 }, { ID: 2, SKU: 'Z', Quantity: 1 }]
  assert.deepEqual(planMintsoftItemAmendments(rows, []), [{ kind: 'delete', itemId: 1 }, { kind: 'delete', itemId: 2 }])
  // a kit line netted to 0 is not exploded (no recipe needed)
  assert.deepEqual(planMintsoftItemAmendments(rows, [kitLine('K', 0, [])]), [{ kind: 'delete', itemId: 1 }, { kind: 'delete', itemId: 2 }])
})

test('planMintsoftItemAmendments: duplicate rows whose total already equals the wanted quantity write nothing; a differing total is raised first, duplicates deleted last', () => {
  assert.deepEqual(planMintsoftItemAmendments([{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'A', Quantity: 1 }], [wmsLine('A', 2)]), [])
  const plan = planMintsoftItemAmendments([{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'A', Quantity: 1 }], [wmsLine('A', 3)])
  assert.deepEqual(plan.map((p) => p.kind), ['update', 'delete'])
})
