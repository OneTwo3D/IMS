import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCreditNoteSettlementSweepCursor } from '../../lib/connectors/xero/sync-processor.ts'

test('the settlement sweep mark parses a well-formed cursor and treats anything else as "start from the oldest"', () => {
  assert.deepEqual(parseCreditNoteSettlementSweepCursor('{"createdAt":"2026-11-01T10:00:00.000Z","id":"abc"}'), { createdAt: '2026-11-01T10:00:00.000Z', id: 'abc' })
  assert.equal(parseCreditNoteSettlementSweepCursor(null), null)
  assert.equal(parseCreditNoteSettlementSweepCursor(undefined), null)
  assert.equal(parseCreditNoteSettlementSweepCursor(''), null)
  assert.equal(parseCreditNoteSettlementSweepCursor('not json'), null)
  assert.equal(parseCreditNoteSettlementSweepCursor('{"createdAt":"nonsense","id":"abc"}'), null)
  assert.equal(parseCreditNoteSettlementSweepCursor('{"createdAt":"2026-11-01T10:00:00.000Z","id":""}'), null)
  assert.equal(parseCreditNoteSettlementSweepCursor('{"createdAt":5,"id":"abc"}'), null)
})
