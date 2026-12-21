import assert from 'node:assert/strict'
import test from 'node:test'

import { buildHeldUnknownAsnEventDiscardData, buildHeldUnknownAsnEventWhere } from '../lib/domain/wms/exception-inbox'
import { HELD_UNKNOWN_ASN_MARKER, WMS_INBOUND_EVENT_PROCESSING_STATUS } from '../lib/domain/wms/inbound-event-status'
import { buildMintsoftWebhookReplayForAsnWhere, buildMintsoftWebhookSweepWhere } from '../lib/connectors/mintsoft/sync/booked-in-service'
import { persistMintsoftWebhookEvent } from '../lib/connectors/mintsoft/webhook-events'

test('the held list and the discard are keyed on the held shape: waiting, unprocessed, marker first', () => {
  const where = buildHeldUnknownAsnEventWhere('e1')
  assert.deepEqual(where, { id: 'e1', processingStatus: 'PENDING_RETRY', processedAt: null, lastError: { startsWith: HELD_UNKNOWN_ASN_MARKER } })
  assert.equal('id' in buildHeldUnknownAsnEventWhere(), false)
})

test('discarding makes the event terminal, off the schedule and not dead-lettered', () => {
  assert.deepEqual(buildHeldUnknownAsnEventDiscardData(), { processingStatus: 'DISCARDED', nextRetryAt: null, deadLetteredAt: null })
})

test('no sweep or per-ASN re-check ever picks a DISCARDED event up again', () => {
  const sweep = buildMintsoftWebhookSweepWhere(new Date())
  const named = JSON.stringify(sweep)
  assert.equal(named.includes(WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded), false, 'the sweep names the working states only')
  assert.deepEqual(buildMintsoftWebhookReplayForAsnWhere('A1').processingStatus, { not: 'DISCARDED' })
})

test('a redelivery of a discarded event is a duplicate, never a reset', async () => {
  const input = { externalEventId: 'evt', externalAsnId: 'A1', payload: {} }
  const result = await persistMintsoftWebhookEvent({
    async createEvent() { throw new Error('should not create') },
    async findEvent() { return { id: 'e1', processedAt: null, processingStatus: 'DISCARDED' } },
    async updatePendingEvent() { throw new Error('should not reset') },
  }, input, { isUniqueConstraintError: () => false })
  assert.deepEqual(result, { status: 'duplicate', eventId: 'e1', discarded: true })
})

test('the retention vocabulary states DISCARDED as terminal-but-unapplied, never compactable', async () => {
  const { TERMINAL_UNAPPLIED_INBOUND_EVENT_STATUSES, UNRESOLVED_INBOUND_EVENT_STATUSES, compactableInboundEventWhere } = await import('../lib/domain/wms/inbound-event-retention')
  assert.deepEqual([...TERMINAL_UNAPPLIED_INBOUND_EVENT_STATUSES], ['DISCARDED'])
  assert.equal((UNRESOLVED_INBOUND_EVENT_STATUSES as readonly string[]).includes('DISCARDED'), false)
  assert.equal(compactableInboundEventWhere(new Date()).processingStatus, 'PROCESSED')
})
