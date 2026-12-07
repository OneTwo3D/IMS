import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', { namedExports: { db: {} } })

/**
 * The nightly check for a lost allocation: a posted credit invoice with a refund-origin credit and no record of what became of the allocation. Detection only; it reads, and
 * raises one Exceptions row per order.
 */

const plan = (credits: unknown[]) => ({ _storeCreditSettlement: { version: 1, credits }, invoiceNumber: 'INV-1' })
const refund = { code: 'a', gross: '10', origin: 'refund', refundId: 7 }

function fakeClient(rows: Array<{ referenceId: string; payload: unknown }>, recorded: Set<string>) {
  const asked: unknown[] = []
  return {
    asked,
    client: {
      accountingSyncLog: { findMany: async (args: unknown) => { asked.push(args); return rows } },
      activityLog: { findFirst: async ({ where }: { where: { entityId: string } }) => (recorded.has(where.entityId) ? { id: 'x' } : null) },
    } as never,
  }
}

test('a posted credit invoice with a refund credit and no allocation record is found; one with a record, or with no refund credit, is not', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const { client, asked } = fakeClient([
    { referenceId: 'lost', payload: plan([refund]) },
    { referenceId: 'done', payload: plan([refund]) },
    { referenceId: 'issuedOnly', payload: plan([{ code: 'g', gross: '5', origin: 'issued' }]) },
    { referenceId: 'noPlan', payload: { invoiceNumber: 'INV-9' } },
    { referenceId: 'malformed', payload: { _storeCreditSettlement: { version: 1, credits: [] } } },
  ], new Set(['done']))
  const lost = await findLostStoreCreditAllocations(client)
  assert.deepEqual(lost, [{ orderId: 'lost', invoiceNumber: 'INV-1', refundIds: [7] }])
  const where = (asked[0] as { where: Record<string, unknown> }).where
  assert.deepEqual([where.type, where.status, where.referenceType], ['SALES_INVOICE', 'SYNCED', 'SalesOrder'])
})

test('it raises one HIGH Exceptions row per lost order and writes nothing else', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const raised: unknown[] = []
  const { client } = fakeClient([{ referenceId: 'lost', payload: plan([refund]) }], new Set())
  ;(client as { $queryRaw: unknown }).$queryRaw = async (_strings: unknown, ...values: unknown[]) => { raised.push(values); return [{ id: 'r1', attempts: 1 }] }
  const lost = await raiseLostStoreCreditAllocations(client)
  assert.equal(lost.length, 1)
  assert.equal(raised.length, 1)
  const values = (raised[0] as unknown[]).map(String).join('|')
  assert.match(values, /SALES_ORDER\|lost\|XERO_STORE_CREDIT_SETTLEMENT\|SC_ALLOCATION_UNRECORDED\|PERMANENT\|HIGH/)
  assert.match(values, /SC-7/)
})
