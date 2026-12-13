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
  permissions: [] as string[],
  releaseOptions: [] as Array<Record<string, unknown>>,
}
let confirmAnswer: Record<string, unknown> = { ok: true, shape: 'ASSERTED_POSTED', alreadyConfirmed: false, type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-1', connector: 'xero', mirror: 'not_applicable' }
let releaseAnswer: { released: Array<Record<string, unknown>>; stillWithheld: Array<Record<string, unknown>>; failed?: Array<Record<string, unknown>> } = { released: [], stillWithheld: [] }
let freshOk = true

class FreshAuthRequired extends Error { readonly code = 'fresh_auth_required'; readonly reason = 'stale' }

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/db', { namedExports: { db: { marker: 'db', shipment: { findMany: async ({ where }: { where: { orderId?: string; allocatedReliefSyncLogId?: string } }) => (where.orderId ? [{ id: 'ship-1', orderId: where.orderId }] : [{ id: 'ship-1', orderId: 'order-1' }, { id: 'ship-2', orderId: 'order-2' }]) } } } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async (permission: string) => { calls.permissions.push(permission); if (!freshOk) throw new FreshAuthRequired('stale'); return { user: { id: 'user-1', name: 'Pat', email: 'p@x' } } },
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
    releaseWithheldFullRefundAllocationReversals: async (_db: unknown, options: { orderIds: readonly string[] }) => { calls.release.push({ orderIds: options.orderIds }); calls.releaseOptions.push(options as never); return releaseAnswer },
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
  calls.confirm.length = 0; calls.release.length = 0; calls.parked.length = 0; calls.activity.length = 0; calls.permissions.length = 0; calls.releaseOptions.length = 0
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

test('Retry release that THROWS: success false, logged at ERROR with the raw error, the operator sees a clean message, the failure is listed once', async () => {
  releaseAnswer = { released: [], stillWithheld: [], failed: [{ refundId: 'r1', orderId: 'order-1', error: 'PrismaClientKnownRequestError: Transaction API error: Unable to start a transaction in the given time (secret-table)' }] }
  const result = await actions!.retryWithheldRefundReleaseAction({ orderId: 'order-1' }) as { success: boolean; error?: string; failed?: unknown[] }
  assert.equal(result.success, false)
  assert.doesNotMatch(String(result.error), /Prisma|secret-table|Transaction API/)
  assert.deepEqual(result.failed, [{ refundId: 'r1', orderId: 'order-1' }], 'listed once, without the raw error')
  assert.equal(calls.activity.length, 1)
  assert.equal(calls.activity[0].level, 'ERROR')
  assert.equal(calls.activity[0].action, 'refund_allocation_release_failed')
  assert.match(String(calls.activity[0].description), /Transaction API error/)
})

test('a confirmation whose release threw shows the operator a clean reason (no raw error) and logs the failure at ERROR', async () => {
  releaseAnswer = { released: [], stillWithheld: [], failed: [{ refundId: 'r1', orderId: 'order-1', error: 'raw db error text' }] }
  const result = await actions!.confirmJournalVerifiedInLedgerAction({ syncLogId: 'a2-1', observed, amount: 20 }) as { success: boolean; stillWithheld: Array<{ reason: string }> }
  assert.equal(result.success, true)
  assert.equal(result.stillWithheld.length, 1)
  assert.doesNotMatch(result.stillWithheld[0].reason, /raw db error/)
  assert.equal(calls.activity.filter((a) => a.level === 'ERROR').length, 1)
})

test('Resolve relief: administrators only (settings.company), a note is required, the decision reaches the release for that order\'s shipments, and an audit row is written', async () => {
  const noNote = await actions!.resolveWithheldReliefAction({ orderId: 'order-1', outcome: 'NOT_POSTED', note: 'short' })
  assert.equal((noNote as { code?: string }).code, 'NOTE_REQUIRED')
  assert.deepEqual(calls.release, [])
  releaseAnswer = { released: [{ refundId: 'r1', orderId: 'order-1', outcome: 'reversed' }], stillWithheld: [] }
  const result = await actions!.resolveWithheldReliefAction({ orderId: 'order-1', outcome: 'NOT_POSTED', note: 'checked the Xero org for the day' })
  assert.equal(result.success, true)
  assert.deepEqual(calls.permissions.at(-1), 'settings.company')
  assert.deepEqual(calls.releaseOptions[0].reliefOverrides, { 'ship-1': 'NOT_POSTED' })
  assert.equal(calls.releaseOptions[0].reliefOverrideNote, 'checked the Xero org for the day')
  const audit = calls.activity.find((a) => a.action === 'refund_relief_resolution')
  assert.equal(audit?.level, 'WARNING')
  freshOk = false
  assert.equal(((await actions!.resolveWithheldReliefAction({ orderId: 'order-1', outcome: 'NOT_POSTED', note: 'checked the Xero org' })) as { code?: string }).code, 'fresh_auth_required')
})
