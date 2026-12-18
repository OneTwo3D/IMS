import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The transfer CSV importer creates a transfer whole or not at all: a row refused for any reason (here an unknown SKU) refuses every row of its transferKey.

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
const created: string[] = []
mock.module('@/app/actions/transfers', {
  namedExports: {
    createTransfer: async (_from: string, _to: string, lines: Array<{ sku: string }>) => {
      created.push(lines.map((l) => l.sku).join('+'))
      return { success: true, transfer: { id: `t-${created.length}` } }
    },
    dispatchTransfer: async () => ({ success: true }),
    receiveTransfer: async () => ({ success: true }),
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [{ id: 'p1', sku: 'AAA', name: 'A' }] },
      warehouse: { findMany: async () => [{ id: 'w1', code: 'W1' }, { id: 'w2', code: 'W2' }] },
      stockTransfer: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    },
  },
})

const form = (lines: string[]) => {
  const f = new FormData()
  f.set('file', new File([['transferKey,fromWarehouseCode,toWarehouseCode,sku,qty', ...lines].join('\n')], 't.csv', { type: 'text/csv' }))
  f.set('mode', 'execute')
  return f
}

test('a transfer with one refused row is not created at all, in either row order; a clean transfer in the same file is unaffected', async () => {
  const { importTransfersCsv } = await import('@/app/actions/import')
  for (const rows of [['T1,W1,W2,AAA,1', 'T1,W1,W2,NOPE,1'], ['T1,W1,W2,NOPE,1', 'T1,W1,W2,AAA,1']]) {
    created.length = 0
    const r = await importTransfersCsv(form([...rows, 'T2,W1,W2,AAA,2'])) as unknown as { errors?: string[] }
    assert.deepEqual(created, ['AAA'], `only T2 is created: ${JSON.stringify(r.errors)}`)
    assert.ok((r.errors ?? []).some((e) => /Transfer "T1" was not created/.test(e)), JSON.stringify(r.errors))
  }
})
