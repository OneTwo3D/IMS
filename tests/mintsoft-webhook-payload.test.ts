import assert from 'node:assert/strict'
import test from 'node:test'
import { projectMintsoftBookedInPayload } from '../lib/connectors/mintsoft/webhook-payload.ts'

test('keeps ids, references, dates, statuses, warehouse ids and quantities; drops unknown top-level keys', () => {
  const out = projectMintsoftBookedInPayload({
    eventId: 'e1',
    id: 5,
    asnId: 'a1',
    externalAsnId: 'x1',
    timestamp: '2026-12-01T10:00:00Z',
    eventTime: 1764583200,
    occurredAt: '2026-12-01T10:00:00Z',
    createdAt: '2026-12-01T09:00:00Z',
    Reference: 'PO-1',
    Status: 'Booked In',
    WarehouseId: 3,
    CustomerName: 'Jane Doe',
    Email: 'jane@example.com',
    Phone: '0123',
    Address: { Line1: 'x' },
    notes: 'free text',
  })
  assert.deepEqual(out, {
    eventId: 'e1', id: 5, asnId: 'a1', externalAsnId: 'x1',
    timestamp: '2026-12-01T10:00:00Z', eventTime: 1764583200, occurredAt: '2026-12-01T10:00:00Z', createdAt: '2026-12-01T09:00:00Z',
    Reference: 'PO-1', Status: 'Booked In', WarehouseId: 3,
  })
})

test('projects each item with the item allowlist and drops customer keys inside items', () => {
  const out = projectMintsoftBookedInPayload({
    Items: [
      { SKU: 'A', ProductId: 1, QuantityBooked: 2, Quantity: 5, CustomerName: 'Jane', Email: 'j@x.com', Address1: '1 St', Nested: { SKU: 'leak' } },
      'not-an-object',
      { sku: 'B', quantity: 1 },
    ],
  })
  assert.deepEqual(out.Items, [
    { SKU: 'A', ProductId: 1, QuantityBooked: 2, Quantity: 5 },
    { sku: 'B', quantity: 1 },
  ])
})

test('drops non-scalar values for allowed keys and caps string length and item count', () => {
  const out = projectMintsoftBookedInPayload({
    Reference: { name: 'Jane' },
    Status: 'x'.repeat(1000),
    Items: Array.from({ length: 600 }, (_, i) => ({ SKU: `S${i}` })),
  })
  assert.equal('Reference' in out, false)
  assert.equal((out.Status as string).length, 200)
  assert.equal((out.Items as unknown[]).length, 500)
})

test('a non-object body projects to an empty object', () => {
  assert.deepEqual(projectMintsoftBookedInPayload(null), {})
  assert.deepEqual(projectMintsoftBookedInPayload([1]), {})
  assert.deepEqual(projectMintsoftBookedInPayload('str'), {})
})
