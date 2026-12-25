import assert from 'node:assert/strict'
import test from 'node:test'

import { recordedAllocatedRelief } from '../../lib/domain/sales/allocation-service'
import { allocationOpenBalanceFromSources } from '../../lib/domain/accounting/allocation-debit-posting-proof'

/**
 * The ONE definition of how an order's open Allocated Inventory balance combines its relief sources. The refund's
 * posting path and the allocation reversal's cap both call it.
 */
const none = { groupBRelief: 0, refundRelief: 0, reversalRelief: 0 }

test('no relief: the whole recorded debit is open', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none }), 100)
})

test('Group B relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, groupBRelief: 30 }), 70)
})

test('prior refund relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, refundRelief: 25.5 }), 74.5)
})

test('earlier reversal relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, reversalRelief: 10 }), 90)
})

test('all three sources combine', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 30, refundRelief: 20, reversalRelief: 10 }), 40)
})

test('exactly relieved is zero, over-relieved clamps at zero (never negative)', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 60, refundRelief: 40, reversalRelief: 0 }), 0)
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 60, refundRelief: 40, reversalRelief: 5 }), 0)
})

test('Decimal-safe: 0.1 + 0.2 pence-level sums do not drift', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: '1.00', groupBRelief: '0.1', refundRelief: '0.2', reversalRelief: '0.3' }), 0.4)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// The trim's recorded-relief loader: what it counts, and what it leaves unreadable. A trim proceeds over an unreadable relief (it
// nets what IS recorded); the whole-open-debit path refuses on `unreadable`. Counting a figure only LOWERS the cap.
// ---------------------------------------------------------------------------------------------------------------------------------

type ShipRow = { id: string; status: string; shipmentJournalDate: Date | null; allocatedReliefAmount: number | null }
type RefundRow = { id: string; allocatedReliefAmount: number | null; accountingRetryRequired: boolean; reversalStagingState: string | null }
const fakeTx = (shipments: ShipRow[], refunds: RefundRow[]) => ({
  shipment: { findMany: async () => shipments },
  salesOrderRefund: { findMany: async () => refunds },
}) as never
const journaled = new Date('2026-01-01')
const capFor = async (shipments: ShipRow[], refunds: RefundRow[], debit = 100, reversal = 0) => {
  const r = await recordedAllocatedRelief(fakeTx(shipments, refunds), 'o1')
  return { r, cap: allocationOpenBalanceFromSources({ recordedDebit: debit, groupBRelief: r.groupB, refundRelief: r.refunds, reversalRelief: reversal }) }
}

test('retry-owing refund with a recorded relief: the figure is COUNTED (cap 100 -> 40), and the whole-open-debit path is still told it is unreadable', async () => {
  const { r, cap } = await capFor([], [{ id: 'r1', allocatedReliefAmount: 60, accountingRetryRequired: true, reversalStagingState: 'NOT_STAGED' }])
  assert.equal(r.refunds.toNumber(), 60)
  assert.equal(cap, 40)
  assert.match(r.unreadable?.reason ?? '', /still owes its accounting/)
})

test('retry-owing refund with NO recorded relief: nothing to count (cap stays 100), unreadable', async () => {
  const { r, cap } = await capFor([], [{ id: 'r1', allocatedReliefAmount: null, accountingRetryRequired: true, reversalStagingState: 'NOT_STAGED' }])
  assert.equal(r.refunds.toNumber(), 0)
  assert.equal(cap, 100)
  assert.ok(r.unreadable)
})

test('the cap is never higher than the PRE-CHANGE rule (skip a retry-owing refund) over mixed refund sets, and strictly lower when a retry-owing figure is recorded', async () => {
  const sets: RefundRow[][] = [
    [{ id: 'a', allocatedReliefAmount: 25, accountingRetryRequired: true, reversalStagingState: null }],
    [{ id: 'a', allocatedReliefAmount: 25, accountingRetryRequired: true, reversalStagingState: null }, { id: 'b', allocatedReliefAmount: 10, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }],
    [{ id: 'a', allocatedReliefAmount: 250, accountingRetryRequired: true, reversalStagingState: null }, { id: 'b', allocatedReliefAmount: 10, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }],
    [{ id: 'a', allocatedReliefAmount: null, accountingRetryRequired: true, reversalStagingState: null }, { id: 'b', allocatedReliefAmount: 10, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }],
    [{ id: 'b', allocatedReliefAmount: 10, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }],
  ]
  for (const refunds of sets) {
    const oldRefundRelief = refunds.filter((x) => !x.accountingRetryRequired).reduce((sum, x) => sum + (x.allocatedReliefAmount ?? 0), 0)
    const before = allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 0, refundRelief: oldRefundRelief, reversalRelief: 0 })
    const { cap } = await capFor([], refunds)
    const owing = refunds.some((x) => x.accountingRetryRequired && (x.allocatedReliefAmount ?? 0) > 0)
    assert.ok(cap <= before, `cap ${cap} must not exceed the pre-change ${before}`)
    if (owing) assert.ok(cap < before || before === 0, 'a recorded retry-owing figure lowers the cap (unless it is already 0)')
  }
})

test('loader over an unreadable relief nets only what IS recorded: dispatched-not-journaled shipment is ignored (bound = debit less recorded sources), flagged wait', async () => {
  const { r, cap } = await capFor(
    [
      { id: 's1', status: 'SHIPPED', shipmentJournalDate: journaled, allocatedReliefAmount: 20 },
      { id: 's2', status: 'SHIPPED', shipmentJournalDate: null, allocatedReliefAmount: null },
    ],
    [{ id: 'r1', allocatedReliefAmount: 5, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }],
    100, 10,
  )
  assert.equal(r.groupB.toNumber(), 20)
  assert.equal(r.refunds.toNumber(), 5)
  assert.equal(r.unreadable?.wait, true)
  assert.equal(cap, 65, 'the unreadable shipment is not netted: the bound is 100 - 20 - 5 - 10, no higher')
})

test('journaled shipment with no recorded relief, and a refund with no figure and a staged state: unreadable, not counted', async () => {
  const a = await capFor([{ id: 's1', status: 'SHIPPED', shipmentJournalDate: journaled, allocatedReliefAmount: null }], [])
  assert.match(a.r.unreadable?.reason ?? '', /records no Allocated Inventory relief/)
  assert.equal(a.cap, 100)
  const b = await capFor([], [{ id: 'r1', allocatedReliefAmount: null, accountingRetryRequired: false, reversalStagingState: 'STAGED' }])
  assert.match(b.r.unreadable?.reason ?? '', /refund r1 records no/)
})

test('a settled refund with no figure and NOT_STAGED is readable (nothing relieved)', async () => {
  const { r } = await capFor([], [{ id: 'r1', allocatedReliefAmount: null, accountingRetryRequired: false, reversalStagingState: 'NOT_STAGED' }])
  assert.equal(r.unreadable, null)
})
