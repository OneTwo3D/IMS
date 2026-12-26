import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'

/**
 * A SUPPLIER CREDIT NOTE'S BASE AMOUNT DIVIDES BY THE RATE (o3d-a1nbz).
 *
 * `fxRateToBase` is foreign units per ONE base unit (EUR 1.17 = GBP 1), so EUR 100 at 1.17 is GBP 85.47. The
 * action used to MULTIPLY and booked GBP 117.00. A test with a rate of 1 cannot tell the two apart, so every arm
 * here uses a rate that is not 1 and prints the rate and the amounts it saw.
 */

type Captured = { created: Array<Record<string, unknown>> }
const captured: Captured = { created: [] }

let poFixture: Record<string, unknown> = {}
const fakeDb: Record<string, unknown> = {
  purchaseOrder: { findUnique: async () => poFixture },
  // o3d-668a2: the credit note is recorded in a transaction, under the purchase order's lock and the pending-delete fence.
  $transaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(dbProxy),
  $queryRaw: async () => [],
  accountingDocumentDeletion: { findFirst: async () => null },
  // The bill re-read under the lock for the credit cap: the one the order fixture holds.
  purchaseInvoice: {
    findUnique: async ({ where }: { where: { id: string } }) => (poFixture.invoices as Array<{ id: string }>).find((i) => i.id === where.id) ?? null,
    count: async () => (poFixture.invoices as unknown[]).length,
  },
  // No closed missing units on these orders.
  purchaseOrderLineShortClosingBill: { findMany: async () => [] },
  supplierCreditNote: {
    aggregate: async () => ({ _sum: { amountForeign: null } }),
    create: async (args: { data: Record<string, unknown> }) => { captured.created.push(args.data); return { id: 'cn-1' } },
  },
}
const dbProxy = new Proxy(fakeDb as Record<string, unknown>, {
  get(target, key) {
    if (key in target) return target[key as string]
    if (key === 'then') return undefined
    // Anything else (the activity log) is accepted and ignored.
    return new Proxy(function noop() {}, { get: () => async () => null, apply: async () => null })
  },
})
mock.module('@/lib/db', { namedExports: { db: dbProxy } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    freshAuthFailureResult: () => null,
    requireApiFreshAdmin: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

test('helper: foreign / rate, 4dp half-up; EUR 100 at 1.17 is 85.4701, never 117', () => {
  const base = supplierCreditNoteAmountBase('100', '1.17')
  console.log(`helper PRECONDITION: EUR 100 at rate 1.17 -> base ${base.toString()}`)
  assert.equal(base.toString(), '85.4701')
  assert.equal(supplierCreditNoteAmountBase(50, 0.5).toString(), '100')
  assert.equal(supplierCreditNoteAmountBase('10', '1').toString(), '10')
})

test('helper: a rate that is not above zero is refused, not turned into Infinity or zero', () => {
  for (const rate of [0, -1, '0.00000000']) {
    assert.throws(() => supplierCreditNoteAmountBase(10, rate), /greater than zero/, `rate ${rate}`)
  }
})

test('recordSupplierFreightCreditNote: base amount divides by the BILL rate, and the stored rate is that rate', async () => {
  poFixture = {
    id: 'po-1', reference: 'PO-1', currency: 'EUR', fxRateToBase: '1.25', supplierId: 's1',
    invoices: [{ id: 'inv-1', fxRateToBase: '1.17', totalForeign: '500', lines: [] }],
  }
  captured.created.length = 0
  const { recordSupplierFreightCreditNote } = await import('@/app/actions/purchase-orders')
  const result = await recordSupplierFreightCreditNote({ poId: 'po-1', amountForeign: 100, creditNoteNumber: 'CN-1' })
  console.log(`action PRECONDITION: success=${result.success} creates=${captured.created.length} data=${JSON.stringify(captured.created[0])}`)
  assert.equal(result.success, true, String(result.error))
  assert.equal(captured.created.length, 1, 'exactly one credit note was created')
  assert.equal(Number(captured.created[0]!.fxRateToBase), 1.17, 'the bill rate (not the PO rate 1.25) was used')
  assert.equal(Number(captured.created[0]!.amountForeign), 100)
  assert.equal(Number(captured.created[0]!.amountBase), 85.4701)
})

test('[R3 HIGH] a selected bill whose own rate is unusable REFUSES before any write - the PO rate is never substituted', async () => {
  const { recordSupplierFreightCreditNote } = await import('@/app/actions/purchase-orders')
  for (const billRate of [null, '0', '-1']) {
    poFixture = {
      id: 'po-2', reference: 'PO-2', currency: 'EUR', fxRateToBase: '1.25', supplierId: 's1',
      invoices: [{ id: 'inv-2', fxRateToBase: billRate, totalForeign: '500', lines: [] }],
    }
    captured.created.length = 0
    const result = await recordSupplierFreightCreditNote({ poId: 'po-2', amountForeign: 100 })
    assert.equal(result.success, false, `bill rate ${billRate}`)
    assert.match(String(result.error), /Credit note not recorded: Bill for purchase order PO-2 is in EUR but has no usable stored FX rate to GBP/)
    assert.equal(captured.created.length, 0, 'no credit note row (it would have been booked at the PO rate 1.25 = GBP 80)')
  }
})

test('[q0x56.8] recordSupplierFreightCreditNote: a FOREIGN document with no usable stored rate refuses before any write', async () => {
  const { recordSupplierFreightCreditNote } = await import('@/app/actions/purchase-orders')
  for (const [billRate, poRate] of [['0', '0'], [null, '0'], [null, null], ['-1', '1.25']] as const) {
    poFixture = {
      id: 'po-3', reference: 'PO-3', currency: 'EUR', fxRateToBase: poRate, supplierId: 's1',
      invoices: [{ id: 'inv-3', fxRateToBase: billRate, totalForeign: '500', lines: [] }],
    }
    captured.created.length = 0
    const result = await recordSupplierFreightCreditNote({ poId: 'po-3', amountForeign: 100, purchaseInvoiceId: 'inv-3' })
    assert.equal(result.success, false, `bill ${billRate} / po ${poRate}`)
    assert.match(String(result.error), /Credit note not recorded: .* is in EUR but has no usable stored FX rate to GBP/)
    assert.equal(captured.created.length, 0, 'no credit note row: it would have been converted at 1')
  }
})

test('[q0x56.8] recordSupplierFreightCreditNote: a BASE-currency document is 1 by currency, with no usable stored rate', async () => {
  poFixture = {
    id: 'po-4', reference: 'PO-4', currency: 'GBP', fxRateToBase: '0', supplierId: 's1',
    invoices: [{ id: 'inv-4', fxRateToBase: '0', totalForeign: '500', lines: [] }],
  }
  captured.created.length = 0
  const { recordSupplierFreightCreditNote } = await import('@/app/actions/purchase-orders')
  const result = await recordSupplierFreightCreditNote({ poId: 'po-4', amountForeign: 100 })
  assert.equal(result.success, true, String(result.error))
  assert.equal(Number(captured.created[0]!.fxRateToBase), 1)
  assert.equal(Number(captured.created[0]!.amountBase), 100)
})

test('posting path: the transit base of a credit note is computed with the helper, never foreign x rate', () => {
  const source = readFileSync('app/actions/purchase-orders.ts', 'utf8')
  const multiplying = source.match(/Number\(cn\.amountForeign\)\s*\*\s*Number\(cn\.fxRateToBase\)|mul\(fxRateToBase\)/g) ?? []
  const viaHelper = source.match(/supplierCreditNoteAmountBase\(/g) ?? []
  console.log(`source PRECONDITION: multiplying sites=${multiplying.length}, helper call sites=${viaHelper.length}`)
  assert.equal(viaHelper.length, 4, 'the record action, both posting transit bases (standard and reverse-charge) and a no-bill credit re-valued at its posting date (per-event FX) use the helper')
  assert.equal(multiplying.length, 0)
})
