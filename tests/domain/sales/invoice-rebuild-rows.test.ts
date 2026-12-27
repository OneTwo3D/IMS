import assert from 'node:assert/strict'
import test from 'node:test'

import { rebuildableInvoiceRows } from '@/lib/domain/sales/invoice-rebuild'

type Args = { where: Record<string, unknown> }
const failed = { id: 'r1', type: 'SALES_INVOICE', status: 'FAILED', referenceType: 'SalesOrder', referenceId: 'imported', attemptRevision: 1 }

// The list of /sync asks this on every load: only the orders a webshop checkout made are read further, and their rows (with whole payloads) only for those.
test('failed invoice rows of orders no checkout made cost one narrow query', async () => {
  const asked: Args[] = []
  const rowReads: Args[] = []
  const client = {
    salesOrder: { findMany: async (args: Args) => { asked.push(args); return [] } },
    accountingSyncLog: { findMany: async (args: Args) => { rowReads.push(args); return [] } },
  } as unknown as Parameters<typeof rebuildableInvoiceRows>[0]
  assert.equal((await rebuildableInvoiceRows(client, [failed])).size, 0)
  assert.deepEqual(asked.map((a) => a.where), [{ id: { in: ['imported'] }, cartCheckout: { isNot: null } }])
  assert.equal(rowReads.length, 0)
})
