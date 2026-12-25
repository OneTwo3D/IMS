import assert from 'node:assert/strict'
import test from 'node:test'

import { createSalesOrderInTx, type NewOrderWrite } from '@/lib/domain/sales/order-creation'

/**
 * `write.data` cannot name the columns the shared create claims and locks: its type leaves them out. TypeScript does not check excess keys that arrive through a spread, so the order of the written
 * object is what holds: the named values come after `...write.data`.
 */
test('a column that arrives inside data never replaces the number, customer, tax-rate name or lines that were claimed and locked', async () => {
  const created: Array<Record<string, unknown>> = []
  const tx = {
    $executeRaw: async () => 1,
    $queryRaw: async () => [],
    salesOrder: {
      findFirst: async () => null,
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data)
        return { id: 'new-order' }
      },
    },
  }
  const line = { productId: 'p', sku: 'S', description: 'd', qty: 1, couponDiscountAmount: 0 }
  // What a wider object spread into `data` can carry past the compiler.
  const excess = { orderNumber: 'OTHER-1', externalOrderNumber: 'OTHER-2', customerId: 'other-customer', taxRateName: 'Other rate', lines: { create: [] } }
  const data = { currency: 'GBP', ...excess }
  const write = {
    orderNumber: 'SO-1', externalOrderNumber: 'WEB-1', customerId: 'locked-customer', taxRateName: 'Locked rate', allowMissingTaxRate: true,
    data: data as unknown as NewOrderWrite['data'], lines: [line] as unknown as NewOrderWrite['lines'], queueInvoice: false,
  } satisfies NewOrderWrite

  await createSalesOrderInTx(tx as never, write, { id: true })

  assert.equal(created.length, 1)
  const { orderNumber, externalOrderNumber, customerId, taxRateName, lines, currency } = created[0]!
  assert.deepEqual(
    { orderNumber, externalOrderNumber, customerId, taxRateName, lines, currency },
    { orderNumber: 'SO-1', externalOrderNumber: 'WEB-1', customerId: 'locked-customer', taxRateName: 'Locked rate', lines: { create: [line] }, currency: 'GBP' },
  )
})
