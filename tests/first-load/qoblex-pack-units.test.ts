/** The first load's incoming-stock file and the purchase-order fingerprint in pack units. Every record is invented. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCsvStrict } from '../../lib/first-load/csv.ts'
import { buildIncomingStock, type ApiPurchaseOrderLine, type QoblexPull } from '../../lib/first-load/qoblex-api/native.ts'
import { purchaseOrderLine } from '../../lib/first-load/apply/normal-form.ts'
import { D } from '../../lib/first-load/money.ts'

const UNITS = [{ name: '20pcs', quantity: 20, base_measurement: 'Each' }, { name: '12pcs', quantity: 12, base_measurement: 'Each' }]
const pull = (lines: ApiPurchaseOrderLine[]): QoblexPull => ({
  locations: [{ id: 1, name: '1 MIL1', type: 'Warehouse' }], taxClasses: [], products: [], variants: [], units: UNITS,
  suppliers: [{ id: 5, name: 'Acme', currency: 'USD' }],
  purchaseOrders: [{ id: 1, number: 'POQ1', status: 'Open', receiving_status: 'PartiallyReceived', type: 'RegularPO', currency: 'USD', shipping_location_id: 1, supplier: { id: 5, name: 'Acme' }, created_at: '2026-12-01T10:00:00Z', line_items: lines }],
})
const rows = (lines: ApiPurchaseOrderLine[]) => {
  const parsed = parseCsvStrict(buildIncomingStock(pull(lines)).text.replace(/^﻿/, ''))
  return parsed.rows.map((r) => Object.fromEntries(parsed.header.map((h, i) => [h, r.cells[i]])))
}
const pick = (row: Record<string, string>) => [row.Status, row['Ordered Quantity'], row['Received Quantity'], row.Price, row['Purchase Unit'], row['Pieces per Unit']]
const line = (over: Partial<ApiPurchaseOrderLine>): ApiPurchaseOrderLine => ({ name: 'x', product_variant: { sku: 'A' }, quantity: 5, received_quantity: 2, price: 24.26, quantity_unit: '20pcs', ...over })

test('a pack line is written in pieces with its unit; an Each line is unchanged', () => {
  assert.deepEqual(rows([line({}), line({ quantity_unit: 'Each', price: 0.5 })]).map(pick), [
    ['PartiallyReceived', '100', '40', '1.213', '20pcs', '20'],
    ['PartiallyReceived', '5', '2', '0.5', '', ''],
  ])
  // 1.55 / 12 does not end: 6 places, and the line amount still is packs x price.
  assert.deepEqual(rows([line({ quantity: 5, received_quantity: 0, price: 1.55, quantity_unit: '12pcs' })]).map(pick), [['PartiallyReceived', '60', '0', '0.129167', '12pcs', '12']])
})

test('an order whose unit cannot be turned into pieces exactly is refused, not loaded as pieces', () => {
  assert.equal(rows([line({ quantity_unit: '50pcs' })])[0].Status, 'Open/Refused:UnitNotInQoblexList')
  // 1200 pieces at 0.129167 are 155.0004, not the 155.00 of 100 packs.
  assert.equal(rows([line({ quantity: 100, received_quantity: 0, price: 1.55, quantity_unit: '12pcs' })])[0].Status, 'Open/Refused:PackPriceNotExact')
})

test('the fingerprint of a loaded line carries its packs, and a line in pieces reads as before', () => {
  const cells = { sku: 'A', qty: '100', unitCostForeign: '1.213' }
  const plain = purchaseOrderLine(cells, new D(100), new D('1.213'))
  assert.equal(plain, 'A|100.0000|121.3000|0.0000|||')
  assert.equal(purchaseOrderLine({ ...cells, purchaseUnit: '20pcs', purchaseUnitFactor: '20' }, new D(100), new D('1.213')), 'A|100.0000|121.3000|0.0000|||5.0000x20pcs|')
})
