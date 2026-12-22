/**
 * The transfers CSV reads only what it writes. It carries no received quantity: the raw
 * `qtyReceived` column is not the landed quantity (lib/domain/inventory/transfer-landed-quantity.ts),
 * so selecting it only invites a column that would disagree with the transfer report.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'

let selected: Record<string, unknown> | null = null
mock.module('@/lib/db', {
  namedExports: {
    db: {
      stockTransfer: {
        findMany: async (args: { include: { lines: { select: Record<string, unknown> } } }) => {
          selected = args.include.lines.select
          return [{ reference: 'TR-1', status: 'IN_TRANSIT', notes: null, fromWarehouse: { code: 'A' }, toWarehouse: { code: 'B' }, lines: [{ sku: 'SKU-1', productName: 'Widget', qty: 3 }] }]
        },
      },
    },
  },
})
mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })

test('every transfer line column the export selects is one it can write', async () => {
  const { GET } = await import('../../app/api/export/transfers/route.ts')
  const response = await GET(new NextRequest('http://localhost/api/export/transfers'))
  const csv = await response.text()
  assert.match(csv, /SKU-1/, 'the export ran over the line')
  assert.deepEqual(Object.keys(selected ?? {}).sort(), ['productName', 'qty', 'sku'])
})
