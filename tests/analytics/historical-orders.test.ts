import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HISTORICAL_ORDER_MARKER_SELECT,
  HISTORICAL_ORDER_WHERE,
  historicalOrderWhere,
  notHistoricalOrderWhere,
  historicalOrdersNote,
  isHistoricalOrder,
  ordersWithCostOnRecord,
} from '@/lib/analytics/historical-orders'

/**
 * The one definition of a "historical" order, which profit, margin and COGS figures leave out
 * (revenue, counts, units, demand and customer history keep it).
 */

const OUTSIDE = new Date('2026-12-01T10:00:00.000Z')

test('an order the import marked outside IMS, with no shipped shipment and no booked cost, is historical', () => {
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: null }, { cogsBase: null }] }), true)
})

test('an order with no outside-IMS marker is never historical, whatever it lacks', () => {
  // A manual order still being worked: nothing shipped, no cost yet. Its cost is simply not known YET.
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: null, shipments: [], lines: [{ cogsBase: null }] }), false)
})

test('an order created before the opening stock count but despatched through IMS afterwards stays IN (shipment + cost)', () => {
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [{ id: 's1' }], lines: [{ cogsBase: '30' }] }), false)
})

test('an outside-IMS despatch booking with a shipped shipment stays in even when its cost is a zero or absent', () => {
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [{ id: 's1' }], lines: [{ cogsBase: null }] }), false)
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [{ id: 's1' }], lines: [{ cogsBase: 0 }] }), false)
})

test('a booked line cost alone is enough to keep an order in, and a zero cost counts as booked', () => {
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: null }, { cogsBase: 12 }] }), false)
  assert.equal(isHistoricalOrder({ id: 'o', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: 0 }] }), false)
})

test('ordersWithCostOnRecord drops only the historical orders and keeps the order of the rest', () => {
  const costed = { id: 'a', outsideImsFulfilmentAt: null, shipments: [], lines: [{ cogsBase: 5 }] }
  const historical = { id: 'b', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: null }] }
  const shippedLate = { id: 'c', outsideImsFulfilmentAt: OUTSIDE, shipments: [{ id: 's' }], lines: [{ cogsBase: 9 }] }
  assert.deepEqual(ordersWithCostOnRecord([costed, historical, shippedLate]).map((o) => o.id), ['a', 'c'])
})

test('the database predicate says the same thing as the in-memory one', () => {
  assert.deepEqual(HISTORICAL_ORDER_WHERE, {
    outsideImsFulfilmentAt: { not: null },
    shipments: { none: { status: 'SHIPPED' } },
    lines: { none: { cogsBase: { not: null } } },
  })
  assert.deepEqual(notHistoricalOrderWhere([]), { NOT: HISTORICAL_ORDER_WHERE })
  assert.deepEqual(historicalOrderWhere(['x']), { ...HISTORICAL_ORDER_WHERE, id: { notIn: ['x'] } })
  // The select fragment asks only for the SHIPPED shipments, one is enough to prove cost.
  assert.deepEqual(HISTORICAL_ORDER_MARKER_SELECT.shipments.where, { status: 'SHIPPED' })
  assert.equal(HISTORICAL_ORDER_MARKER_SELECT.shipments.take, 1)
})

test('the note names the count, and is absent when nothing was left out', () => {
  assert.equal(historicalOrdersNote(0), null)
  assert.equal(historicalOrdersNote(1), 'Profit excludes 1 order completed before the opening stock count (no cost recorded).')
  assert.equal(historicalOrdersNote(1234), 'Profit excludes 1,234 orders completed before the opening stock count (no cost recorded).')
})

test('an order whose despatch is OWED or REFUSED (open completion-refusal row) is not historical although it has no shipment and no cost', () => {
  const owed = { id: 'owed', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: null }] }
  const old = { id: 'old', outsideImsFulfilmentAt: OUTSIDE, shipments: [], lines: [{ cogsBase: null }] }
  const owedIds = new Set(['owed'])
  assert.equal(isHistoricalOrder(owed, owedIds), false)
  assert.equal(isHistoricalOrder(old, owedIds), true)
  assert.equal(isHistoricalOrder(owed), true, 'with no refusal evidence supplied it reads as historical (fail closed)')
  assert.deepEqual(ordersWithCostOnRecord([owed, old], owedIds).map((o) => o.id), ['owed'])
})
