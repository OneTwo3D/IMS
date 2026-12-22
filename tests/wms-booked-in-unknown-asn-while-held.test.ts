import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * While ASN creation from IMS is held (shadowed) the warehouse's ASNs are made by hand and IMS never maps them. A booked-in callback for an
 * ASN IMS does not know must not run the retry ladder out and dead-letter a real receipt: it is reported as unknown-while-held and waits.
 * Once creation is live the same event follows the ordinary ladder (the control).
 */
const updates: Array<Record<string, unknown>> = []
const logs: Array<{ action: string; level?: string; description: string }> = []
let held: string | null = 'ASN creation is held on this installation'
const attempts = 1000

const eventRow: { id: string; externalAsnId: string; processedAt: null; processingStatus?: string } = { id: 'e1', externalAsnId: 'ASN-9', processedAt: null }
const known = {
  wmsInboundReceiptEvent: {
    findUnique: async (args: { select: Record<string, boolean> }) => (args.select.processedAt ? { ...eventRow, processingAttempts: attempts } : null),
    update: async ({ data }: { data: Record<string, unknown> }) => { updates.push(data); return {} },
    updateMany: async ({ data, where }: { data: Record<string, unknown>; where?: Record<string, unknown> }) => { if (where && 'processingStatus' in where) updates.push(data); return { count: 1 } },
  },
  wmsAsnMap: { findUnique: async () => null },
  $queryRaw: async () => [],
  $transaction: async (fn: (tx: unknown) => unknown) => fn(db),
}
// Any other model the accounting-connector lookups read answers empty.
const empty = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, count: async () => 0 }
const db: Record<string, unknown> = new Proxy(known as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : empty) })
mock.module('@/lib/db', { namedExports: { db } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { action: string; level?: string; description: string }) => { logs.push(e) } } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => undefined } })
mock.module('@/lib/connectors/mintsoft/producer-seam', { namedExports: { mintsoftAsnCreateShadowNotice: () => held, mintsoftProducerSeam: async () => ({ proceed: true }) } })
mock.module('@/lib/domain/wms/warning-throttle', { namedExports: { shouldEmitWarning: () => true } })

const options = { fetchRemoteAsn: async () => null }

test('an unmapped ASN while creation is held is reported as unknown, waits and is not dead-lettered even on a very late attempt', async () => {
  updates.length = 0; logs.length = 0; held = 'ASN creation is held on this installation'
  const { processBookedInEvent, HELD_UNKNOWN_ASN_MARKER } = await import('../lib/connectors/mintsoft/sync/booked-in-service')
  const result = await processBookedInEvent('e1', options)
  assert.equal(result.status, 'pending', JSON.stringify(result))
  assert.match((result as { reason: string }).reason, new RegExp(HELD_UNKNOWN_ASN_MARKER))
  assert.equal(updates.length, 1)
  assert.equal('processingAttempts' in updates[0]!, false, 'the ladder is not spent')
  assert.equal(updates[0]!.deadLetteredAt, null)
  assert.equal(updates[0]!.processingStatus, 'PENDING_RETRY')
  assert.ok(updates[0]!.nextRetryAt instanceof Date)
  const warning = logs.find((l) => l.action === 'mintsoft_booked_in_unknown_asn_held')
  assert.ok(warning)
  assert.equal(warning.level, 'WARNING')
  assert.match(warning.description, /made by hand/)
})

test('control: with creation live an unmapped ASN follows the ordinary ladder and dead-letters at the limit', async () => {
  updates.length = 0; logs.length = 0; held = null
  const { processBookedInEvent } = await import('../lib/connectors/mintsoft/sync/booked-in-service')
  const result = await processBookedInEvent('e1', options)
  assert.equal(result.status, 'pending')
  assert.equal(updates[0]!.processingAttempts, 1001)
  assert.ok(updates[0]!.deadLetteredAt instanceof Date)
  assert.equal(logs.find((l) => l.action === 'mintsoft_booked_in_unknown_asn_held'), undefined)
})

test('an event an operator DISCARDED is never worked again: not held, not laddered, not dead-lettered at the later step', async () => {
  updates.length = 0; logs.length = 0
  for (const notice of [held = 'ASN creation is held on this installation', held = null] as Array<string | null>) {
    held = notice
    eventRow.processingStatus = 'DISCARDED'
    const { processBookedInEvent } = await import('../lib/connectors/mintsoft/sync/booked-in-service')
    const result = await processBookedInEvent('e1', options)
    assert.equal(result.status, 'duplicate')
    assert.equal(updates.length, 0, 'nothing is written for it')
  }
  delete eventRow.processingStatus
})
