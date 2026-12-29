/**
 * Qoblex pack units: a purchase order line and its receipt lines state quantities and price per PACK; every record the sync hands on is in PIECES. Every record
 * is invented; nothing leaves the process.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifySnapshot } from '../../lib/qoblex-delta/classify.ts'
import { pullDelta } from '../../lib/qoblex-delta/pull.ts'
import { revisionOf } from '../../lib/qoblex-delta/apply.ts'
import type { DeltaSnapshot, QxPurchaseOrder } from '../../lib/qoblex-delta/types.ts'
import { lineUnit, piecePriceOf, piecesOf, type QxUnit } from '../../lib/first-load/qoblex-api/units.ts'
import { matchPurchaseUnit } from '../../lib/domain/purchasing/purchase-unit-match.ts'

const CUTOFF = new Date('2026-12-19T18:40:00Z')
const AFTER = '2026-12-20T09:00:00Z'
const unit = (name: string, quantity: number, base = 'Each'): QxUnit => ({ name, quantity, base_measurement: base })
// The account lists one unit twice with the same size.
const UNITS = [unit('10pcs', 10), unit('10pcs', 10), unit('12pcs', 12), unit('20pcs', 20)]

const po = (over: Record<string, unknown> = {}): QxPurchaseOrder => ({
  id: 100, number: 'POQ1', created_at: AFTER, last_updated_at: AFTER, status: 'Open', receiving_status: 'Pending', type: 'RegularPO', currency: 'USD', shipping_location_id: 1, supplier: { id: 5, name: 'Acme' },
  line_items: [
    { id: 1, product_variant: { sku: 'A' }, quantity: 5, price: 24.26, quantity_unit: '20pcs' },
    { id: 2, product_variant: { sku: 'B' }, quantity: 3, price: 0.5, quantity_unit: 'Each' },
  ],
  custom_lines: [], good_receipts: [], ...over,
}) as QxPurchaseOrder
const EACH_LINE = { id: 2, product_variant: { sku: 'B' }, quantity: 3, price: 0.5 }
type OrderItem = { id?: number | null; quantity_unit?: string | null }
const receipt = (lines: Array<{ sku: string; quantity: number; orderItem: OrderItem | null }>, id = 50) => ({
  poId: 100, poNumber: 'POQ1', summary: { id, number: String(id), status: 'Authorized', location_id: 1 },
  detail: { id, status: 'Authorized', authorized_at: AFTER, line_items: lines.map((l) => ({ product_variant: { sku: l.sku }, quantity: l.quantity, order_item: l.orderItem })) },
})
const snapshot = (orders: QxPurchaseOrder[], receipts: ReturnType<typeof receipt>[] = [], units: QxUnit[] = UNITS): DeltaSnapshot => ({
  cutoff: CUTOFF, locations: [{ id: 1, name: '1 MIL1', type: 'Warehouse' }], adjustmentReasons: [], units, adjustments: [], transfers: [], purchaseOrders: orders, linkedGoodsPos: {}, receipts, users: {}, transfersNotLeftAtCutoff: new Set<string>(), adjustmentDraftsSeen: new Set<string>(),
})
const byKind = (s: DeltaSnapshot, kind: string) => classifySnapshot(s).find((r) => r.kind === kind)!
const fingerprint = (o: QxPurchaseOrder, units = UNITS) => revisionOf(byKind(snapshot([o], [], units), 'purchase-order'))
const problems = (s: DeltaSnapshot) => byKind(s, 'goods-receipt').lines.map((l) => l.unitProblem ?? null)

test('a unit is looked up in the Qoblex list; Each, null and blank are pieces', () => {
  for (const name of ['Each', 'each', null, undefined, '', '  ']) assert.deepEqual(lineUnit(name, UNITS), { kind: 'pieces' })
  assert.deepEqual(lineUnit('20pcs', UNITS), { kind: 'pack', name: '20pcs', factor: 20 })
  assert.deepEqual(lineUnit('10pcs', UNITS), { kind: 'pack', name: '10pcs', factor: 10 })
  const code = (u: ReturnType<typeof lineUnit>) => (u.kind === 'refused' ? u.code : u.kind)
  assert.equal(code(lineUnit('50pcs', UNITS)), 'UnitNotInQoblexList')
  assert.equal(code(lineUnit('20pcs', [])), 'UnitNotInQoblexList')
  assert.equal(code(lineUnit('20pcs', [...UNITS, unit('20pcs', 25)])), 'UnitSizesDiffer')
  assert.equal(code(lineUnit('1kg', [unit('1kg', 1000, 'Gram')])), 'UnitBaseNotEach')
  assert.equal(code(lineUnit('odd', [unit('odd', 0)])), 'UnitSizeInvalid')
})

test('pieces and the price of a piece have no float drift', () => {
  assert.equal(piecesOf(5, 20), 100)
  assert.equal(piecesOf(0.1, 3), 0.3)
  assert.equal(piecePriceOf(24.26, 20), 1.213)
  assert.equal(piecePriceOf(1.55, 12).toFixed(6), '0.129167')
})

test('an IMS unit is matched by name and size among the active units', () => {
  const units = [{ id: 'a', name: '20pcs ', conversionFactor: '20' }, { id: 'b', name: '12PCS', conversionFactor: 10 }, { id: 'c', name: '5pcs', conversionFactor: 5 }, { id: 'd', name: '5PCS', conversionFactor: 5 }]
  assert.deepEqual(matchPurchaseUnit('20pcs', 20, units), { id: 'a', factor: 20 })
  assert.match((matchPurchaseUnit('12pcs', 12, units) as { error: string }).error, /holds 10 and it should hold 12/)
  assert.match((matchPurchaseUnit('30pcs', 30, units) as { error: string }).error, /no active purchase unit named "30pcs"/)
  assert.match((matchPurchaseUnit('5pcs', 5, units) as { error: string }).error, /2 active purchase units/)
})

test('a new order: pack lines are turned into pieces and keep their packs, Each lines are unchanged', () => {
  const record = byKind(snapshot([po()]), 'purchase-order')
  assert.equal(record.class, 'apply-new-po')
  assert.deepEqual(record.lines, [
    { sku: 'A', quantity: 100, cost: 1.213, discountPct: null, poLineId: 1, pack: { unit: '20pcs', factor: 20, packs: 5, packPrice: 24.26 } },
    { sku: 'B', quantity: 3, cost: 0.5, discountPct: null, poLineId: 2 },
  ])
})

test('the fingerprint of an order in pieces is the one already stored, so it is not seen as changed', () => {
  // sha256 of ["Open","USD",5,[["B",3,0.5,null]]], first 16: what the sync stored before it read units.
  const STORED = 'd30b3e1bbda94353'
  assert.equal(fingerprint(po({ line_items: [EACH_LINE] })), STORED)
  assert.equal(fingerprint(po({ line_items: [{ ...EACH_LINE, quantity_unit: 'Each' }] }), []), STORED)
})

test('a unit change in Qoblex changes the fingerprint', () => {
  const inUnit = (quantity_unit: string | null) => po({ line_items: [{ ...EACH_LINE, quantity_unit }] })
  assert.notEqual(fingerprint(inUnit('20pcs')), fingerprint(inUnit(null)))
  assert.notEqual(fingerprint(inUnit('20pcs')), fingerprint(inUnit('10pcs')))
  assert.notEqual(fingerprint(inUnit('20pcs')), fingerprint(inUnit('20pcs'), [unit('20pcs', 24)]))
  assert.notEqual(fingerprint(inUnit('20pcs'), []), fingerprint(inUnit(null), []))
  assert.equal(fingerprint(inUnit('20pcs')), fingerprint(inUnit(' 20PCS ')))
})

test('a receipt is in packs of its order line: whole, part, and Each', () => {
  const whole = byKind(snapshot([po()], [receipt([{ sku: 'A', quantity: 5, orderItem: { id: 1, quantity_unit: '20pcs' } }, { sku: 'B', quantity: 3, orderItem: { id: 2, quantity_unit: null } }])]), 'goods-receipt')
  assert.deepEqual(whole.lines.map((l) => [l.quantity, l.pack?.packs]), [[100, 5], [3, undefined]])
  const part = byKind(snapshot([po()], [receipt([{ sku: 'A', quantity: 2, orderItem: { id: 1, quantity_unit: '20pcs' } }])]), 'goods-receipt')
  assert.deepEqual(part.lines.map((l) => l.quantity), [40])
  assert.equal(part.class, 'apply-receipt')
})

test('every line whose unit cannot be told is marked, never read as pieces', () => {
  const problem = (s: DeltaSnapshot, kind = 'purchase-order') => byKind(s, kind).lines.map((l) => l.unitProblem).find(Boolean)
  assert.match(problem(snapshot([po()], [], [unit('10pcs', 10)]))!, /not in the Qoblex list/)
  assert.match(problem(snapshot([po()], [], [...UNITS, unit('20pcs', 24)]))!, /different sizes/)
  assert.match(problem(snapshot([po()], [], [unit('20pcs', 20, 'Metre')]))!, /not counted in "Each"/)
  assert.match(byKind(snapshot([po()], [], []), 'purchase-order').reason, /It will be refused: the unit "20pcs"/)
  // The receipt and the order line must not name different sizes.
  assert.match(problem(snapshot([po()], [receipt([{ sku: 'A', quantity: 5, orderItem: { id: 1, quantity_unit: '10pcs' } }])]), 'goods-receipt')!, /and its order line in "20pcs"/)
})

test('a receipt line is refused when its order line cannot say what it is in', () => {
  const line = (orderItem: OrderItem | null, sku = 'A') => receipt([{ sku, quantity: 5, orderItem }])
  // The order line's unit is refused: so is the receipt line, whatever its order_item says.
  for (const quantity_unit of [null, undefined, 'Each', '20pcs']) assert.match(problems(snapshot([po()], [line({ id: 1, quantity_unit })], []))[0] ?? '', /not in the Qoblex list/)
  // No order_item, one with no id, one that names no line of the order: unknown when the order has any line in packs.
  for (const orderItem of [null, {}, { quantity_unit: null }, { id: 99, quantity_unit: null }, { id: 99, quantity_unit: 'Each' }]) assert.match(problems(snapshot([po()], [line(orderItem, 'B')]))[0] ?? '', /no line of the order/, JSON.stringify(orderItem))
  // The order line is in packs and the receipt does not say: unknown, not pieces.
  for (const quantity_unit of [null, undefined, ' ']) assert.match(problems(snapshot([po()], [line({ id: 1, quantity_unit })]))[0] ?? '', /does not say its unit/)
  // On an order with no pack line these are pieces, as before; a pack unit on an unmatched line is still not guessed.
  const eachOnly = po({ line_items: [EACH_LINE] })
  for (const orderItem of [null, {}, { id: 99 }]) assert.deepEqual(problems(snapshot([eachOnly], [line(orderItem, 'B')])), [null])
  assert.match(problems(snapshot([eachOnly], [line({ id: 99, quantity_unit: '20pcs' }, 'B')]))[0] ?? '', /no line of the order/)
})

test('the copy reads the list of units', async () => {
  const seen: string[] = []
  const client = {
    get: async (path: string) => { seen.push(path); return path === '/v1/account/units_of_measure' ? { enable_unit_measurements: true, units: UNITS } : [] },
    getPaged: async () => ({ records: [], count: 0, pages: 1 }),
  }
  const pulled = await pullDelta(client as never, { cutoff: CUTOFF })
  assert.ok(seen.includes('/v1/account/units_of_measure'))
  assert.deepEqual(pulled.units, UNITS)
})
