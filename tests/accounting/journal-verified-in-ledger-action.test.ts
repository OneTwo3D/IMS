import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The action's own wiring (the domain is tested in tests/domain/accounting/journal-verified-in-ledger.test.ts): which releases it triggers and when.
 */
const calls = {
  confirm: [] as Array<Record<string, unknown>>,
  release: [] as Array<{ orderIds: readonly string[] }>,
  parked: [] as string[],
  activity: [] as Array<Record<string, unknown>>,
}
let confirmAnswer: Record<string, unknown> = { ok: true, shape: 'ASSERTED_POSTED', alreadyConfirmed: false, type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-1', connector: 'xero', mirror: 'not_applicable' }
let releaseAnswer = { released: [] as Array<Record<string, unknown>>, stillWithheld: [] as Array<Record<string, unknown>> }
let freshOk = true

class FreshAuthRequired extends Error { readonly code = 'fresh_auth_required'; readonly reason = 'stale' }

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/db', { namedExports: { db: { marker: 'db' } } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async () => { if (!freshOk) throw new FreshAuthRequired('stale'); return { user: { id: 'user-1', name: 'Pat', email: 'p@x' } } },
    freshAuthFailureResult: (error: unknown) => (error instanceof FreshAuthRequired ? { success: false, code: 'fresh_auth_required', reason: 'stale', error: 'stale' } : null),
  },
})
mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async (entry: Record<string, unknown>) => { calls.activity.push(entry) }, logActivityInTransaction: async () => undefined },
})
mock.module('@/lib/accounting', {
  namedExports: {
    getAccountingSettings: async () => ({ connector: 'xero', unearnedRevenueAccount: '2100', salesAccount: '4000' }),
    queueAccountingSyncTxWithOutcome: async () => ({ queued: true }),
  },
})
mock.module('@/lib/domain/accounting/connector-retired', { namedExports: { isAccountingConnectorRetired: async () => false } })
mock.module('@/lib/domain/accounting/journal-verified-in-ledger', {
  namedExports: { confirmJournalVerifiedInLedger: async (input: Record<string, unknown>) => { calls.confirm.push(input); return confirmAnswer } },
})
mock.module('@/lib/domain/sales/refund-allocation-release', {
  namedExports: {
    orderIdsOfConfirmedJournal: async () => ['order-1', 'order-2'],
    releaseWithheldFullRefundAllocationReversals: async (_db: unknown, options: { orderIds: readonly string[] }) => { calls.release.push({ orderIds: options.orderIds }); return releaseAnswer },
  },
})
mock.module('@/lib/domain/sales/refund-unearned-hold', {
  namedExports: {
    confirmAssertedUnearnedReversal: async () => ({ ok: true }),
    orderIdOfSyncRow: async () => 'order-1',
    releaseParkedRefundsForOrder: async (orderId: string) => { calls.parked.push(orderId); return { released: [], stillParked: [] } },
  },
})

type Actions = typeof import('@/app/actions/accounting-journal-confirmation')
let actions: Actions | null = null
test.before(async () => { actions = await import('@/app/actions/accounting-journal-confirmation') })
test.beforeEach(() => {
  calls.confirm.length = 0; calls.release.length = 0; calls.parked.length = 0; calls.activity.length = 0
  freshOk = true
  releaseAnswer = { released: [], stillWithheld: [] }
  confirmAnswer = { ok: true, shape: 'ASSERTED_POSTED', alreadyConfirmed: false, type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-1', connector: 'xero', mirror: 'not_applicable' }
})

const observed = { status: 'SYNCED', attemptRevision: 1, externalTransactionId: 'T', settlementBasis: 'OPERATOR_ASSERTION' }

test('a first confirmation releases the withheld refunds of the orders that journal belongs to, and only those', async () => {
  releaseAnswer = { released: [{ refundId: 'r1', orderId: 'order-1', outcome: 'reversed' }], stillWithheld: [] }
  const result = await actions!.confirmJournalVerifiedInLedgerAction({ syncLogId: 'a2-1', observed, amount: 20 })
  assert.equal(result.success, true)
  assert.deepEqual(calls.release, [{ orderIds: ['order-1', 'order-2'] }])
})

test('a repeat confirmation of an already-confirmed journal releases nothing (the retry is the Retry release action and the scheduled re-check)', async () => {
  confirmAnswer = { ...confirmAnswer, alreadyConfirmed: true, shape: 'ALREADY_CONFIRMED' }
  const result = await actions!.confirmJournalVerifiedInLedgerAction({ syncLogId: 'a2-1', observed, amount: 99999 })
  assert.equal(result.success, true)
  assert.deepEqual(calls.release, [], 'the release is not run on the idempotent path, whatever amount is typed')
})

test('a refused confirmation releases nothing', async () => {
  confirmAnswer = { ok: false, code: 'AMOUNT_MISMATCH', error: 'no' }
  const result = await actions!.confirmJournalVerifiedInLedgerAction({ syncLogId: 'a2-1', observed, amount: 1 })
  assert.equal(result.success, false)
  assert.deepEqual(calls.release, [])
  assert.equal(calls.activity[0].action, 'accounting_journal_verified_in_ledger_mismatch')
})

test('an unearned revenue reversal also retries its parked refunds, on a repeat as well (idempotent)', async () => {
  confirmAnswer = { ...confirmAnswer, type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1', alreadyConfirmed: true }
  await actions!.confirmJournalVerifiedInLedgerAction({ syncLogId: 'u-1', observed, amount: 20 })
  assert.deepEqual(calls.parked, ['order-1'])
  assert.deepEqual(calls.release, [])
})

test('Retry release: needs a fresh sign-in, releases one order through the same gated release, and writes an activity row', async () => {
  freshOk = false
  const stale = await actions!.retryWithheldRefundReleaseAction({ orderId: 'order-1' })
  assert.equal((stale as { code?: string }).code, 'fresh_auth_required')
  assert.deepEqual(calls.release, [])

  freshOk = true
  releaseAnswer = { released: [], stillWithheld: [{ refundId: 'r1', orderId: 'order-1', reason: 'COGS_REVERSAL c1: LIVE_WORK' }] }
  const held = await actions!.retryWithheldRefundReleaseAction({ orderId: 'order-1' })
  assert.equal(held.success, true)
  assert.deepEqual(calls.release, [{ orderIds: ['order-1'] }])
  assert.equal(calls.activity.length, 1)
  assert.equal(calls.activity[0].action, 'refund_allocation_release_retried')
  assert.match(String(calls.activity[0].description), /still withheld \(COGS_REVERSAL c1: LIVE_WORK\)/)

  releaseAnswer = { released: [{ refundId: 'r1', orderId: 'order-1', outcome: 'reversed' }], stillWithheld: [] }
  const done = await actions!.retryWithheldRefundReleaseAction({ orderId: 'order-1' })
  assert.equal(done.success && done.released.length, 1)
  assert.match(String(calls.activity[1].description), /released/)

  const none = await actions!.retryWithheldRefundReleaseAction({ orderId: '' })
  assert.equal(none.success, false)
})
