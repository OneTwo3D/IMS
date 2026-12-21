import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'
import { buildAllocationDebitUnstageUpdate } from '@/lib/domain/accounting/allocation-debit-passes'

test('the un-stage update clears the amount, the pass history and the attribution together', () => {
  assert.deepEqual(buildAllocationDebitUnstageUpdate(), {
    allocationBatchAmount: null,
    allocationBatchPasses: Prisma.DbNull,
    allocationBatchSyncLogId: null,
    allocationBatchConnector: null,
    allocationBatchAccountCode: null,
  })
})

// Census: an order-level `allocationBatchAmount: null` write (as opposed to the per-row
// OrderAllocation field of the same name, or a read-side fixture) must come from the shared helper,
// so the amount can never be cleared while the pass history it must sum to is left behind.
const UNSTAGE_WRITERS = [
  'lib/domain/sales/allocation-service.ts',
  'lib/fulfillment/overallocation-rebalancer.ts',
]

test('every order-level A2 un-stage writer goes through the shared helper', () => {
  for (const file of UNSTAGE_WRITERS) {
    const src = readFileSync(file, 'utf8')
    const spreads = src.match(/\.\.\.buildAllocationDebitUnstageUpdate\(\)/g) ?? []
    assert.ok(spreads.length >= 1, `${file} must use buildAllocationDebitUnstageUpdate`)
    // Each remaining literal `allocationBatchAmount: null` must be the per-row clear
    // (`costLayerSnapshot: Prisma.DbNull, allocationBatchAmount: null`) or a read-side stand-in
    // object for proveAllocationDebitPosting (followed by `allocationBatchPasses: null`).
    const lines = src.split('\n')
    lines.forEach((line, i) => {
      if (!/allocationBatchAmount: null/.test(line)) return
      const near = lines.slice(i - 1, i + 3).join('\n')
      const ok = /costLayerSnapshot: Prisma\.DbNull, allocationBatchAmount: null/.test(line)
        || /allocationBatchPasses: null/.test(near)
      assert.ok(ok, `${file}:${i + 1} nulls the order-level allocationBatchAmount without the shared helper`)
    })
  }
})
